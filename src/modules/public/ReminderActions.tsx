import { useEffect, useState } from 'react';
import { Bell, BellRing, CalendarPlus } from 'lucide-react';
import { useToast } from '../../components/Toast';
import { existingDeviceEndpoint, isIos, isStandalone, subscribeDevice, supported } from '../../lib/push';
import { errorMessage, functionUrl, supabase } from '../../lib/supabase';
import type { PublicAppointment } from '../../types/database';

export function reminderLabel(minutes: number): string {
  if (minutes >= 1440) return '1 dia';
  if (minutes >= 60) return minutes === 60 ? '1 hora' : `${minutes / 60} horas`;
  return `${minutes} min`;
}

function isAndroid(): boolean {
  return /Android/i.test(navigator.userAgent);
}

function stamp(iso: string): string {
  return new Date(iso).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
}

function googleCalendarUrl(a: PublicAppointment): string {
  const est = a.establishment;
  const params = new URLSearchParams({
    action: 'TEMPLATE',
    text: `${a.service.name} · ${est.name}`,
    dates: `${stamp(a.starts_at)}/${stamp(a.ends_at)}`,
    details: `${a.service.name} com ${a.professional.name}.\nVer, cancelar ou reagendar: ${window.location.origin}/agendamento/${a.public_token}`,
    location: [est.address, est.city, est.state].filter(Boolean).join(', '),
  });
  return `https://calendar.google.com/calendar/render?${params.toString()}`;
}

interface Props {
  appointment: PublicAppointment;
  /** classes dos botões: página com o tema do estabelecimento ou visual neutro */
  tone?: 'public' | 'neutral';
}

/** "Me avise antes do horário" (Web Push) + "Adicionar ao calendário". */
export function ReminderActions({ appointment, tone = 'public' }: Props) {
  const toast = useToast();
  const [active, setActive] = useState<boolean | null>(null);
  const [working, setWorking] = useState(false);

  const minutes = appointment.establishment.reminder_minutes ?? 60;
  const open = (appointment.status === 'pending' || appointment.status === 'confirmed') && new Date(appointment.starts_at).getTime() > Date.now();
  // iPhone só recebe notificação de site adicionado à Tela de Início
  const hasReview = Boolean(appointment.establishment.google_review_url);
  const canPush = (minutes > 0 || hasReview) && supported() && !(isIos() && !isStandalone());
  const token = appointment.public_token;

  useEffect(() => {
    if (!open || !canPush) return;
    let alive = true;
    void (async () => {
      const endpoint = await existingDeviceEndpoint();
      if (!endpoint) return alive && setActive(false);
      const { data } = await supabase.rpc('appointment_reminder_status', { p_token: token, p_endpoint: endpoint });
      if (alive) setActive(data === true);
    })();
    return () => {
      alive = false;
    };
  }, [open, canPush, token]);

  if (!open) return null;

  async function enable() {
    setWorking(true);
    try {
      const sub = await subscribeDevice();
      const { error } = await supabase.rpc('subscribe_appointment_reminder', {
        p_token: token,
        p_endpoint: sub.endpoint,
        p_p256dh: sub.p256dh,
        p_auth: sub.auth,
      });
      if (error) throw error;
      setActive(true);
      toast.success(minutes > 0 ? `Pronto! Vamos te avisar ${reminderLabel(minutes)} antes.` : 'Pronto! Avisos ativados.');
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setWorking(false);
    }
  }

  async function disable() {
    setWorking(true);
    try {
      const endpoint = await existingDeviceEndpoint();
      if (endpoint) await supabase.rpc('unsubscribe_appointment_reminder', { p_token: token, p_endpoint: endpoint });
      setActive(false);
    } finally {
      setWorking(false);
    }
  }

  const primary =
    tone === 'public'
      ? 'pub-btn w-full'
      : 'flex w-full items-center justify-center gap-2 rounded-lg bg-slate-900 px-4 py-2.5 text-sm font-semibold text-white hover:bg-slate-800 disabled:opacity-60';
  const secondary =
    tone === 'public'
      ? 'pub-btn-ghost pub-line w-full border'
      : 'flex w-full items-center justify-center gap-2 rounded-lg border border-slate-300 px-4 py-2.5 text-sm font-semibold text-slate-800 hover:bg-slate-50';
  const muted = tone === 'public' ? 'pub-muted' : 'text-slate-500';

  const android = isAndroid();
  const icsUrl = `${functionUrl('appointment-calendar')}?token=${token}`;
  const calendarUrl = android ? googleCalendarUrl(appointment) : icsUrl;
  const alarm = reminderLabel(minutes > 0 ? minutes : 60);
  const note = canPush
    ? android
      ? 'O lembrete chega neste aparelho.'
      : `O lembrete chega neste aparelho. No calendário, o alarme toca ${alarm} antes.`
    : `No calendário do celular, o alarme toca ${alarm} antes do horário.`;

  return (
    <div className="space-y-2">
      {canPush && active !== null && (
        active ? (
          <div className={`flex items-center justify-between gap-3 rounded-lg px-3 py-2.5 text-sm ${tone === 'public' ? 'pub-soft' : 'bg-emerald-50 text-emerald-800'}`}>
            <span className="flex items-center gap-2 font-medium">
              <BellRing className="h-4 w-4 shrink-0" />
              {minutes > 0 ? `Vamos te avisar ${reminderLabel(minutes)} antes` : 'Avisos deste agendamento ativados'}
            </span>
            <button type="button" onClick={() => void disable()} disabled={working} className={`text-xs underline ${muted}`}>
              Desativar
            </button>
          </div>
        ) : (
          <button type="button" onClick={() => void enable()} disabled={working} className={primary}>
            <Bell className="h-4 w-4" />
            {working ? 'Ativando…' : minutes > 0 ? `Me avise ${reminderLabel(minutes)} antes` : 'Receber avisos deste agendamento'}
          </button>
        )
      )}
      <a href={calendarUrl} target={android ? '_blank' : undefined} rel="noreferrer" className={secondary}>
        <CalendarPlus className="h-4 w-4" />
        {android ? 'Adicionar ao Google Agenda' : 'Adicionar ao calendário'}
      </a>
      <p className={`text-center text-xs ${muted}`}>
        {note}
        {android && (
          <>
            {' '}
            <a href={icsUrl} className="underline">
              Usar outro calendário
            </a>
          </>
        )}
      </p>
    </div>
  );
}
