import { useCallback, useEffect, useState } from 'react';
import { Archive, ArchiveRestore, Eraser, MessageCircle, Plus, Star, StickyNote } from 'lucide-react';
import { Badge, Button, Card, ConfirmModal, EmptyState, ErrorBox, PageHeader, Spinner, Toggle } from '../../components/ui';
import { useToast } from '../../components/Toast';
import { addDays, dateInZone, formatDateLong, formatMoney, formatPhone, formatTime, STATUS_LABEL, todayInZone, whatsappLink, zonedToIso } from '../../lib/format';
import { errorMessage, supabase, unwrap } from '../../lib/supabase';
import { useLoad } from '../../lib/useLoad';
import type { AppointmentStatus, AppointmentWithRelations, Professional, Service } from '../../types/database';
import { NewAppointmentModal, NotesModal, RescheduleModal, type AgendaCatalog } from './AppointmentModals';
import { useAgendaRefresh, type AgendaChangedDetail } from './agendaRealtime';
import { DayStrip, type DayCount } from './DayStrip';
import { ReviewRequestModal } from './ReviewRequestModal';
import { useEstablishment } from './EstablishmentContext';

export const STATUS_TONE: Record<AppointmentStatus, 'yellow' | 'blue' | 'green' | 'red' | 'gray'> = {
  pending: 'yellow',
  confirmed: 'blue',
  completed: 'green',
  cancelled: 'red',
  no_show: 'gray',
};

interface PendingAction {
  appointment: AppointmentWithRelations;
  status: AppointmentStatus;
  title: string;
  message: string;
  danger: boolean;
}

export function AppointmentsPage() {
  const { establishment, can } = useEstablishment();
  const toast = useToast();
  const tz = establishment.timezone;
  const STRIP_DAYS = 14;
  // ?data=AAAA-MM-DD (vem da notificação de novo agendamento)
  const [initial] = useState(() => {
    const today = todayInZone(tz);
    const asked = new URLSearchParams(window.location.search).get('data');
    if (!asked || !/^\d{4}-\d{2}-\d{2}$/.test(asked)) return { date: today, start: today };
    const inStrip = asked >= today && asked < addDays(today, STRIP_DAYS);
    return { date: asked, start: inStrip ? today : asked };
  });
  const [date, setDate] = useState(initial.date);
  // primeiro dia da faixa de 14 dias exibida em botões
  const [stripStart, setStripStart] = useState(initial.start);
  const [professionalFilter, setProfessionalFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  // pedido de avaliação no Google pelo WhatsApp (abre ao concluir)
  const [review, setReview] = useState<{ appointment: AppointmentWithRelations; justCompleted: boolean } | null>(null);
  const reviewUrl = establishment.google_review_url ?? '';
  const [creating, setCreating] = useState(false);
  const [rescheduling, setRescheduling] = useState<AppointmentWithRelations | null>(null);
  const [notesFor, setNotesFor] = useState<AppointmentWithRelations | null>(null);
  const [action, setAction] = useState<PendingAction | null>(null);
  const [working, setWorking] = useState(false);
  const [showArchived, setShowArchived] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [clearing, setClearing] = useState(false);

  const catalog = useLoad<AgendaCatalog>(async () => {
    const [services, professionals, links] = await Promise.all([
      supabase.from('services').select('*').eq('establishment_id', establishment.id).order('name'),
      supabase.from('professionals').select('*').eq('establishment_id', establishment.id).order('name'),
      supabase.from('professional_services').select('professional_id, service_id').eq('establishment_id', establishment.id),
    ]);
    return {
      services: unwrap<Service[]>(services),
      professionals: unwrap<Professional[]>(professionals),
      links: unwrap<AgendaCatalog['links']>(links),
    };
  }, [establishment.id]);

  const list = useLoad(async () => {
    let query = supabase
      .from('appointments')
      .select('*, customer:customers(id, name, phone), service:services(id, name, duration_minutes), professional:professionals(id, name)')
      .eq('establishment_id', establishment.id)
      .gte('starts_at', zonedToIso(date, '00:00', tz))
      .lt('starts_at', zonedToIso(addDays(date, 1), '00:00', tz))
      .order('starts_at');
    if (professionalFilter) query = query.eq('professional_id', professionalFilter);
    if (statusFilter) query = query.eq('status', statusFilter);
    if (!showArchived) query = query.is('archived_at', null);
    return unwrap<AppointmentWithRelations[]>(await query);
  }, [establishment.id, date, professionalFilter, statusFilter, showArchived, tz]);

  // concluídos ainda na agenda (para o botão "Limpar concluídos")
  const completedCount = useLoad(async () => {
    let query = supabase
      .from('appointments')
      .select('id', { count: 'exact', head: true })
      .eq('establishment_id', establishment.id)
      .eq('status', 'completed')
      .is('archived_at', null);
    if (professionalFilter) query = query.eq('professional_id', professionalFilter);
    const result = await query;
    if (result.error) throw result.error;
    return result.count ?? 0;
  }, [establishment.id, professionalFilter]);

  // quantidade de agendamentos por dia, para as notificações nos botões
  const counts = useLoad<Record<string, DayCount>>(async () => {
    let query = supabase
      .from('appointments')
      .select('starts_at, status')
      .eq('establishment_id', establishment.id)
      .in('status', ['pending', 'confirmed', 'completed'])
      .is('archived_at', null)
      .gte('starts_at', zonedToIso(stripStart, '00:00', tz))
      .lt('starts_at', zonedToIso(addDays(stripStart, STRIP_DAYS), '00:00', tz));
    if (professionalFilter) query = query.eq('professional_id', professionalFilter);
    const rows = unwrap<{ starts_at: string; status: AppointmentStatus }[]>(await query);
    const result: Record<string, DayCount> = {};
    for (const row of rows) {
      const day = dateInZone(new Date(row.starts_at), tz);
      const entry = (result[day] ??= { total: 0, pending: 0 });
      entry.total += 1;
      if (row.status === 'pending') entry.pending += 1;
    }
    return result;
  }, [establishment.id, stripStart, professionalFilter, tz]);

  function selectDate(next: string) {
    setDate(next);
    // se a data escolhida estiver fora da faixa, a faixa passa a começar nela
    if (next < stripStart || next >= addDays(stripStart, STRIP_DAYS)) setStripStart(next);
  }

  function refreshAll() {
    void list.reload(true);
    void counts.reload(true);
    void completedCount.reload(true);
  }

  // ---- limpar (arquivar) concluídos ----
  async function clearCompleted() {
    setClearing(true);
    try {
      let query = supabase
        .from('appointments')
        .update({ archived_at: new Date().toISOString() })
        .eq('establishment_id', establishment.id)
        .eq('status', 'completed')
        .is('archived_at', null);
      if (professionalFilter) query = query.eq('professional_id', professionalFilter);
      const archived = unwrap<{ id: string }[]>(await query.select('id'));
      toast.success(
        archived.length === 0
          ? 'Não havia agendamentos concluídos para limpar.'
          : `${archived.length} agendamento${archived.length > 1 ? 's concluídos foram limpos' : ' concluído foi limpo'} da agenda.`,
      );
      setConfirmClear(false);
      refreshAll();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setClearing(false);
    }
  }

  async function restore(appointment: AppointmentWithRelations) {
    try {
      unwrap(await supabase.from('appointments').update({ archived_at: null }).eq('id', appointment.id));
      toast.success('Agendamento restaurado na agenda.');
      refreshAll();
    } catch (err) {
      toast.error(errorMessage(err));
    }
  }

  // agendamentos que acabaram de chegar ficam destacados por alguns segundos
  const [fresh, setFresh] = useState<string[]>([]);
  const reloadList = list.reload;
  const reloadCounts = counts.reload;
  const reloadCompleted = completedCount.reload;
  const onAgendaChanged = useCallback(
    (detail: AgendaChangedDetail) => {
      void reloadList(true);
      void reloadCounts(true);
      void reloadCompleted(true);
      const id = detail.newAppointmentId;
      if (id) setFresh((current) => [...current, id]);
    },
    [reloadList, reloadCounts, reloadCompleted],
  );
  useAgendaRefresh(onAgendaChanged);
  useEffect(() => {
    if (fresh.length === 0) return;
    const timer = window.setTimeout(() => setFresh([]), 10_000);
    return () => window.clearTimeout(timer);
  }, [fresh]);

  function ask(appointment: AppointmentWithRelations, status: AppointmentStatus) {
    const who = appointment.customer?.name ?? 'cliente';
    const when = formatTime(appointment.starts_at, tz);
    const texts: Record<AppointmentStatus, [string, string]> = {
      confirmed: ['Confirmar agendamento', `Confirmar o horário das ${when} de ${who}?`],
      completed: ['Concluir atendimento', `Marcar o atendimento das ${when} de ${who} como concluído?`],
      cancelled: ['Cancelar agendamento', `Cancelar o horário das ${when} de ${who}? O horário volta a ficar disponível.`],
      no_show: ['Registrar falta', `Registrar que ${who} não compareceu às ${when}? O horário volta a ficar disponível.`],
      pending: ['Voltar para pendente', `Voltar o agendamento de ${who} para pendente?`],
    };
    setAction({ appointment, status, title: texts[status][0], message: texts[status][1], danger: status === 'cancelled' || status === 'no_show' });
  }

  async function runAction() {
    if (!action) return;
    setWorking(true);
    try {
      const patch: Record<string, unknown> = { status: action.status };
      if (action.status === 'cancelled') patch.cancellation_reason = 'Cancelado pelo estabelecimento';
      unwrap(await supabase.from('appointments').update(patch).eq('id', action.appointment.id));
      if (action.status === 'completed' && reviewUrl && action.appointment.customer?.phone) {
        setReview({ appointment: action.appointment, justCompleted: true });
      } else {
        toast.success('Agendamento atualizado.');
      }
      setAction(null);
      refreshAll();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setWorking(false);
    }
  }

  const today = todayInZone(tz);

  return (
    <>
      <PageHeader
        title="Agenda"
        description="Agendamentos do dia, por profissional e status."
        actions={
          <>
            <Button
              variant="secondary"
              icon={<Eraser className="h-4 w-4" />}
              disabled={!completedCount.data}
              onClick={() => setConfirmClear(true)}
            >
              Limpar concluídos{completedCount.data ? ` (${completedCount.data})` : ''}
            </Button>
            {can('manage_appointments') && catalog.data && (
              <Button icon={<Plus className="h-4 w-4" />} onClick={() => setCreating(true)}>
                Novo agendamento
              </Button>
            )}
          </>
        }
      />

      <Card className="mb-4 p-3 sm:p-4">
        <DayStrip
          start={stripStart}
          days={STRIP_DAYS}
          today={today}
          selected={date}
          counts={counts.data ?? {}}
          loading={counts.loading}
          onSelect={selectDate}
          onShift={(n) => setStripStart(addDays(stripStart, n))}
        />

        <div className="mt-4 flex flex-col gap-3 border-t border-slate-100 pt-3 lg:flex-row lg:items-center lg:justify-between">
          <div className="flex flex-wrap items-center gap-2">
            <p className="text-sm font-semibold text-slate-900">{formatDateLong(date).charAt(0).toUpperCase() + formatDateLong(date).slice(1)}</p>
            {date !== today && (
              <Button variant="ghost" size="sm" onClick={() => selectDate(today)}>
                Voltar para hoje
              </Button>
            )}
          </div>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3 lg:flex">
            <input
              type="date"
              className="input lg:w-40"
              value={date}
              onChange={(e) => e.target.value && selectDate(e.target.value)}
              aria-label="Ir para uma data"
              title="Ir para uma data"
            />
            {can('manage_appointments') && (
            <select className="input lg:w-48" value={professionalFilter} onChange={(e) => setProfessionalFilter(e.target.value)} aria-label="Filtrar por profissional">
              <option value="">Todos os profissionais</option>
              {catalog.data?.professionals.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
            )}
            <select className="input lg:w-44" value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)} aria-label="Filtrar por status">
              <option value="">Todos os status</option>
              {(Object.keys(STATUS_LABEL) as AppointmentStatus[]).map((s) => (
                <option key={s} value={s}>
                  {STATUS_LABEL[s]}
                </option>
              ))}
            </select>
          </div>
        </div>
        <div className="mt-3">
          <Toggle checked={showArchived} onChange={setShowArchived} label="Mostrar também os concluídos já limpos" />
        </div>
      </Card>

      {list.loading && <Spinner />}
      {list.error && <ErrorBox message={list.error} onRetry={() => void list.reload()} />}
      {!list.loading && !list.error && list.data && list.data.length === 0 && (
        <EmptyState title="Nenhum agendamento nesta data" description="Os horários reservados pela página pública ou criados pela equipe aparecem aqui." />
      )}
      {!list.loading && !list.error && list.data && list.data.length > 0 && (
        <div className="space-y-3">
          {list.data.map((a) => {
            const open = a.status === 'pending' || a.status === 'confirmed';
            return (
              <Card key={a.id} className={`p-4 transition-shadow ${fresh.includes(a.id) ? 'ring-2 ring-emerald-400 ring-offset-2' : ''}`}>
                <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                  <div className="flex gap-4">
                    <div className="w-14 shrink-0 text-center">
                      <p className="text-lg font-semibold tabular-nums text-slate-900">{formatTime(a.starts_at, tz)}</p>
                      <p className="text-xs tabular-nums text-slate-500">{formatTime(a.ends_at, tz)}</p>
                    </div>
                    <div className="min-w-0">
                      <p className="font-medium text-slate-900">{a.customer?.name ?? 'Cliente'}</p>
                      <p className="text-sm text-slate-600">
                        {a.service?.name} · {a.professional?.name} · {formatMoney(a.price_cents)}
                      </p>
                      {a.customer?.phone && (
                        <a
                          href={whatsappLink(a.customer.phone)}
                          target="_blank"
                          rel="noreferrer"
                          className="mt-1 inline-flex items-center gap-1 text-sm text-emerald-700 hover:underline"
                        >
                          <MessageCircle className="h-4 w-4" />
                          {formatPhone(a.customer.phone)}
                        </a>
                      )}
                      {a.admin_notes && <p className="mt-1 text-xs text-slate-500">Obs.: {a.admin_notes}</p>}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    {fresh.includes(a.id) && <Badge tone="green">Novo</Badge>}
                    {a.archived_at && <Badge>Limpo</Badge>}
                    {a.source === 'public' && <Badge>Online</Badge>}
                    <Badge tone={STATUS_TONE[a.status]}>{STATUS_LABEL[a.status]}</Badge>
                  </div>
                </div>
                <div className="mt-3 flex flex-wrap gap-2 border-t border-slate-100 pt-3">
                  {a.status === 'pending' && (
                    <Button size="sm" onClick={() => ask(a, 'confirmed')}>
                      Confirmar
                    </Button>
                  )}
                  {a.status === 'confirmed' && (
                    <>
                      <Button size="sm" onClick={() => ask(a, 'completed')}>
                        Concluir
                      </Button>
                      <Button size="sm" variant="secondary" onClick={() => ask(a, 'no_show')}>
                        Não compareceu
                      </Button>
                    </>
                  )}
                  {open && (
                    <>
                      <Button size="sm" variant="secondary" onClick={() => setRescheduling(a)} disabled={!catalog.data}>
                        Reagendar
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => ask(a, 'cancelled')}>
                        Cancelar
                      </Button>
                    </>
                  )}
                  {a.status === 'completed' && reviewUrl && a.customer?.phone && (
                    <Button size="sm" variant="secondary" icon={<Star className="h-4 w-4" />} onClick={() => setReview({ appointment: a, justCompleted: false })}>
                      Pedir avaliação
                    </Button>
                  )}
                  {a.archived_at && (
                    <Button size="sm" variant="secondary" icon={<ArchiveRestore className="h-4 w-4" />} onClick={() => void restore(a)}>
                      Restaurar na agenda
                    </Button>
                  )}
                  <Button size="sm" variant="ghost" icon={<StickyNote className="h-4 w-4" />} onClick={() => setNotesFor(a)}>
                    Observações
                  </Button>
                </div>
              </Card>
            );
          })}
        </div>
      )}

      {creating && catalog.data && (
        <NewAppointmentModal
          establishment={establishment}
          catalog={catalog.data}
          onClose={() => setCreating(false)}
          onSaved={() => {
            setCreating(false);
            refreshAll();
          }}
        />
      )}
      {rescheduling && catalog.data && (
        <RescheduleModal
          establishment={establishment}
          catalog={catalog.data}
          appointment={rescheduling}
          onClose={() => setRescheduling(null)}
          onSaved={() => {
            setRescheduling(null);
            refreshAll();
          }}
        />
      )}
      {notesFor && (
        <NotesModal
          appointment={notesFor}
          onClose={() => setNotesFor(null)}
          onSaved={() => {
            setNotesFor(null);
            void list.reload();
          }}
        />
      )}
      <ConfirmModal
        open={confirmClear}
        title="Limpar agendamentos concluídos"
        message={
          <div className="space-y-2">
            <p>
              {completedCount.data === 1 ? 'O agendamento concluído' : `Os ${completedCount.data ?? 0} agendamentos concluídos`}
              {professionalFilter ? ' do profissional filtrado' : ''} vão sair da agenda.
            </p>
            <p className="flex items-start gap-2 text-slate-500">
              <Archive className="mt-0.5 h-4 w-4 shrink-0" />
              Nada é apagado: eles continuam no faturamento e no histórico, e você pode vê-los ou restaurá-los em “Mostrar também os concluídos já limpos”.
              Pendentes, confirmados, cancelados e faltas não são mexidos.
            </p>
          </div>
        }
        confirmLabel="Limpar concluídos"
        loading={clearing}
        onConfirm={() => void clearCompleted()}
        onClose={() => setConfirmClear(false)}
      />
      <ReviewRequestModal
        appointment={review?.appointment ?? null}
        justCompleted={review?.justCompleted}
        establishmentName={establishment.name}
        reviewUrl={reviewUrl}
        onClose={() => setReview(null)}
      />

      <ConfirmModal
        open={action !== null}
        title={action?.title ?? ''}
        message={action?.message ?? ''}
        danger={action?.danger}
        loading={working}
        onConfirm={() => void runAction()}
        onClose={() => setAction(null)}
      />
    </>
  );
}
