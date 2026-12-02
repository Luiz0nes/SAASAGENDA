import { useMemo, useState, type FormEvent } from 'react';
import { KeyRound, Pencil, Plus, ShieldCheck, UserCheck, UserPlus, UserX } from 'lucide-react';
import { Badge, Button, Card, EmptyState, ErrorBox, Field, Modal, PageHeader, Spinner, Toggle } from '../../components/ui';
import { useToast } from '../../components/Toast';
import { ROLE_LABEL } from '../../lib/format';
import { errorMessage, invokeFunction, supabase, unwrap } from '../../lib/supabase';
import { useLoad } from '../../lib/useLoad';
import type { MemberRole, Permission, Professional } from '../../types/database';
import { useAuth } from '../auth/AuthContext';
import { useEstablishment } from './EstablishmentContext';

interface Member {
  id: string;
  user_id: string;
  role: MemberRole;
  permissions: Partial<Record<Permission, boolean>>;
  professional_id: string | null;
  is_active: boolean;
  created_at: string;
  profile: { full_name: string; email: string | null } | null;
}

type StaffRole = Exclude<MemberRole, 'owner'>;

/** O que cada permissão libera, em linguagem do dia a dia. */
const PERMISSION_INFO: { key: Permission; label: string; hint: string }[] = [
  { key: 'manage_appointments', label: 'Ver e gerenciar a agenda de todos', hint: 'Vê os agendamentos de todos os profissionais, recebe a notificação de todos e cria agendamentos.' },
  { key: 'manage_customers', label: 'Clientes', hint: 'Lista e cadastro de clientes.' },
  { key: 'manage_services', label: 'Serviços, preços e planos', hint: '' },
  { key: 'manage_professionals', label: 'Profissionais', hint: '' },
  { key: 'manage_schedules', label: 'Horários e bloqueios', hint: '' },
  { key: 'manage_theme', label: 'Personalização da página', hint: '' },
  { key: 'manage_settings', label: 'Configurações', hint: '' },
  { key: 'manage_users', label: 'Usuários da equipe', hint: 'Criar e bloquear contas da equipe.' },
];

const ROLE_HELP: Record<StaffRole, string> = {
  professional: 'Vê a própria agenda e recebe a notificação dos próprios agendamentos.',
  receptionist: 'Atende a agenda da casa conforme as permissões marcadas.',
  admin: 'Acesso a tudo, igual ao proprietário (menos criar outros administradores).',
};

const DEFAULT_PERMISSIONS: Record<StaffRole, Partial<Record<Permission, boolean>>> = {
  professional: {},
  receptionist: { manage_appointments: true, manage_customers: true },
  admin: {},
};

interface FormState {
  memberId: string | null;
  userId: string | null;
  fullName: string;
  email: string;
  password: string;
  role: StaffRole;
  professionalId: string;
  permissions: Partial<Record<Permission, boolean>>;
}

const EMPTY: FormState = {
  memberId: null, userId: null, fullName: '', email: '', password: '', role: 'professional', professionalId: '', permissions: {},
};

function summary(m: Member): string {
  if (m.role === 'owner' || m.role === 'admin') return 'Acesso total';
  const items = PERMISSION_INFO.filter((p) => m.permissions[p.key]).map((p) =>
    p.key === 'manage_appointments' ? 'Agenda de todos' : p.label,
  );
  if (items.length === 0) return m.role === 'professional' ? 'Só a própria agenda' : 'Sem permissões';
  const own = m.role === 'professional' && !m.permissions.manage_appointments ? ['Própria agenda'] : [];
  return [...own, ...items].join(' · ');
}

export function UsersPage() {
  const { establishment, membership } = useEstablishment();
  const { profile } = useAuth();
  const user = profile;
  const toast = useToast();
  const isOwner = membership.role === 'owner';

  const { data, loading, error, reload } = useLoad(async () => {
    const [members, professionals] = await Promise.all([
      supabase
        .from('establishment_users')
        .select('id, user_id, role, permissions, professional_id, is_active, created_at, profile:profiles(full_name, email)')
        .eq('establishment_id', establishment.id)
        .order('created_at'),
      supabase.from('professionals').select('*').eq('establishment_id', establishment.id).order('name'),
    ]);
    return { members: unwrap<Member[]>(members), professionals: unwrap<Professional[]>(professionals) };
  }, [establishment.id]);

  const [form, setForm] = useState<FormState | null>(null);
  const [saving, setSaving] = useState(false);
  const [passwordFor, setPasswordFor] = useState<Member | null>(null);
  const [newPassword, setNewPassword] = useState('');
  const [toggling, setToggling] = useState<string | null>(null);

  const professionalName = useMemo(() => {
    const map = new Map((data?.professionals ?? []).map((p) => [p.id, p.name]));
    return (id: string | null) => (id ? (map.get(id) ?? '—') : null);
  }, [data]);

  // profissional já ligado a outra conta não aparece de novo na lista
  const takenProfessionals = new Set((data?.members ?? []).filter((m) => m.professional_id && m.id !== form?.memberId).map((m) => m.professional_id));

  function canEdit(m: Member): boolean {
    if (m.role === 'owner' || m.user_id === user?.id) return false;
    return m.role !== 'admin' || isOwner;
  }

  function openNew() {
    setForm({ ...EMPTY, permissions: { ...DEFAULT_PERMISSIONS.professional } });
  }

  function openEdit(m: Member) {
    setForm({
      memberId: m.id,
      userId: m.user_id,
      fullName: m.profile?.full_name ?? '',
      email: m.profile?.email ?? '',
      password: '',
      role: m.role as StaffRole,
      professionalId: m.professional_id ?? '',
      permissions: { ...m.permissions },
    });
  }

  function setRole(role: StaffRole) {
    setForm((f) => f && { ...f, role, permissions: f.memberId ? f.permissions : { ...DEFAULT_PERMISSIONS[role] } });
  }

  function togglePermission(key: Permission, value: boolean) {
    setForm((f) => f && { ...f, permissions: { ...f.permissions, [key]: value } });
  }

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!form) return;
    if (form.role === 'professional' && !form.professionalId) {
      toast.error('Escolha qual profissional da agenda é esta pessoa.');
      return;
    }
    const permissions = form.role === 'admin' ? {} : Object.fromEntries(Object.entries(form.permissions).filter(([, v]) => v));
    setSaving(true);
    try {
      if (form.memberId) {
        const { error: updateError } = await supabase
          .from('establishment_users')
          .update({ role: form.role, permissions, professional_id: form.professionalId || null })
          .eq('id', form.memberId);
        if (updateError) throw updateError;
        toast.success('Acesso atualizado. Vale no próximo acesso da pessoa (ou ao recarregar a página).');
      } else {
        await invokeFunction('create-staff-user', {
          establishment_id: establishment.id,
          full_name: form.fullName.trim(),
          email: form.email.trim(),
          password: form.password,
          role: form.role,
          permissions,
          professional_id: form.professionalId || null,
        });
        toast.success('Usuário criado. Passe o e-mail e a senha para a pessoa entrar.');
      }
      setForm(null);
      await reload(true);
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  async function setActive(m: Member, active: boolean) {
    setToggling(m.id);
    try {
      const { error: updateError } = await supabase.from('establishment_users').update({ is_active: active }).eq('id', m.id);
      if (updateError) throw updateError;
      // também bloqueia/libera o login da conta
      await invokeFunction('admin-manage-user', { action: 'set_access', user_id: m.user_id, enabled: active }).catch(() => undefined);
      toast.success(active ? 'Acesso liberado.' : 'Acesso bloqueado. A pessoa não entra mais no painel.');
      await reload(true);
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setToggling(null);
    }
  }

  async function changePassword(e: FormEvent) {
    e.preventDefault();
    if (!passwordFor) return;
    setSaving(true);
    try {
      await invokeFunction('admin-manage-user', { action: 'reset_password', user_id: passwordFor.user_id, new_password: newPassword });
      toast.success('Senha alterada. Passe a nova senha para a pessoa.');
      setPasswordFor(null);
      setNewPassword('');
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  if (loading) return <Spinner />;
  if (error || !data) return <ErrorBox message={error ?? 'Erro ao carregar.'} onRetry={() => void reload()} />;

  const members = data.members;
  const availableProfessionals = data.professionals.filter((p) => !takenProfessionals.has(p.id));
  const roleOptions: StaffRole[] = isOwner ? ['professional', 'receptionist', 'admin'] : ['professional', 'receptionist'];

  return (
    <div>
      <PageHeader
        title="Usuários e permissões"
        description="Cada pessoa da equipe com o próprio login. Você escolhe o que cada uma vê e pode fazer."
        actions={
          <Button icon={<UserPlus className="h-4 w-4" />} onClick={openNew}>
            Novo usuário
          </Button>
        }
      />

      {members.length <= 1 && (
        <Card className="mb-4 p-4 text-sm text-slate-600">
          <p className="font-medium text-slate-900">Como funciona</p>
          <ol className="mt-2 list-decimal space-y-1 pl-5">
            <li>Cadastre cada barbeiro em <strong>Profissionais</strong> (serviços e horários).</li>
            <li>Aqui, crie um login para cada um e ligue ao profissional da agenda.</li>
            <li>Cada um entra no próprio celular e ativa as notificações.</li>
          </ol>
        </Card>
      )}

      <div className="space-y-3">
        {members.map((m) => (
          <Card key={m.id} className={`p-4 ${m.is_active ? '' : 'opacity-60'}`}>
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="font-semibold text-slate-900">{m.profile?.full_name || 'Sem nome'}</p>
                  <Badge tone={m.role === 'owner' ? 'blue' : m.role === 'admin' ? 'yellow' : 'gray'}>{ROLE_LABEL[m.role]}</Badge>
                  {m.user_id === user?.id && <Badge tone="green">Você</Badge>}
                  {!m.is_active && <Badge tone="red">Bloqueado</Badge>}
                </div>
                <p className="mt-0.5 truncate text-sm text-slate-500">{m.profile?.email}</p>
                <p className="mt-1 text-xs text-slate-600">
                  {professionalName(m.professional_id) && (
                    <>
                      Agenda de <strong>{professionalName(m.professional_id)}</strong> ·{' '}
                    </>
                  )}
                  {summary(m)}
                </p>
              </div>
              {canEdit(m) && (
                <div className="flex shrink-0 flex-wrap gap-2">
                  <Button size="sm" variant="secondary" icon={<Pencil className="h-4 w-4" />} onClick={() => openEdit(m)}>
                    Editar
                  </Button>
                  <Button size="sm" variant="ghost" icon={<KeyRound className="h-4 w-4" />} onClick={() => setPasswordFor(m)}>
                    Senha
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    loading={toggling === m.id}
                    icon={m.is_active ? <UserX className="h-4 w-4" /> : <UserCheck className="h-4 w-4" />}
                    onClick={() => void setActive(m, !m.is_active)}
                  >
                    {m.is_active ? 'Bloquear' : 'Liberar'}
                  </Button>
                </div>
              )}
            </div>
          </Card>
        ))}
        {members.length === 0 && <EmptyState title="Nenhum usuário" />}
      </div>

      <Modal
        open={form !== null}
        title={form?.memberId ? 'Editar acesso' : 'Novo usuário'}
        onClose={() => setForm(null)}
        footer={
          <>
            <Button variant="secondary" onClick={() => setForm(null)}>
              Cancelar
            </Button>
            <Button type="submit" form="user-form" loading={saving} icon={form?.memberId ? <ShieldCheck className="h-4 w-4" /> : <Plus className="h-4 w-4" />}>
              {form?.memberId ? 'Salvar' : 'Criar usuário'}
            </Button>
          </>
        }
      >
        {form && (
          <form id="user-form" onSubmit={save} className="space-y-4">
            {form.memberId ? (
              <div className="rounded-lg bg-slate-50 p-3 text-sm">
                <p className="font-medium text-slate-900">{form.fullName}</p>
                <p className="text-slate-500">{form.email}</p>
              </div>
            ) : (
              <>
                <Field label="Nome">
                  <input className="input" required minLength={2} value={form.fullName} onChange={(e) => setForm({ ...form, fullName: e.target.value })} />
                </Field>
                <Field label="E-mail (login)">
                  <input className="input" type="email" required autoComplete="off" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} />
                </Field>
                <Field label="Senha" hint="Mínimo de 8 caracteres. Você passa para a pessoa; dá para trocar depois no botão “Senha”.">
                  <input
                    className="input"
                    type="text"
                    required
                    minLength={8}
                    maxLength={72}
                    autoComplete="new-password"
                    value={form.password}
                    onChange={(e) => setForm({ ...form, password: e.target.value })}
                  />
                </Field>
              </>
            )}

            <Field label="Tipo de acesso">
              <div className="grid gap-2 sm:grid-cols-3">
                {roleOptions.map((role) => (
                  <button
                    key={role}
                    type="button"
                    onClick={() => setRole(role)}
                    className={`rounded-lg border px-3 py-2 text-left text-sm ${form.role === role ? 'border-slate-900 bg-slate-900 text-white' : 'border-slate-300 text-slate-800 hover:bg-slate-50'}`}
                  >
                    <span className="font-semibold">{role === 'professional' ? 'Barbeiro / Profissional' : ROLE_LABEL[role]}</span>
                  </button>
                ))}
              </div>
              <p className="mt-1.5 text-xs text-slate-500">{ROLE_HELP[form.role]}</p>
            </Field>

            {form.role !== 'admin' && (
              <Field
                label={form.role === 'professional' ? 'Qual profissional da agenda é esta pessoa?' : 'Também atende como profissional? (opcional)'}
                hint={availableProfessionals.length === 0 ? 'Cadastre o profissional em “Profissionais” antes.' : undefined}
              >
                <select className="input" value={form.professionalId} onChange={(e) => setForm({ ...form, professionalId: e.target.value })}>
                  <option value="">{form.role === 'professional' ? 'Escolha…' : 'Não'}</option>
                  {availableProfessionals.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </Field>
            )}

            {form.role !== 'admin' && (
              <div>
                <p className="text-sm font-medium text-slate-700">O que mais pode fazer</p>
                <div className="mt-2 space-y-2.5 rounded-lg border border-slate-200 p-3">
                  {PERMISSION_INFO.filter((p) => p.key !== 'manage_users' || isOwner).map((p) => (
                    <div key={p.key}>
                      <Toggle checked={form.permissions[p.key] === true} onChange={(v) => togglePermission(p.key, v)} label={p.label} />
                      {p.hint && <p className="ml-12 text-xs text-slate-500">{p.hint}</p>}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </form>
        )}
      </Modal>

      <Modal
        open={passwordFor !== null}
        title={`Nova senha · ${passwordFor?.profile?.full_name ?? ''}`}
        onClose={() => setPasswordFor(null)}
        footer={
          <>
            <Button variant="secondary" onClick={() => setPasswordFor(null)}>
              Cancelar
            </Button>
            <Button type="submit" form="password-form" loading={saving}>
              Trocar senha
            </Button>
          </>
        }
      >
        <form id="password-form" onSubmit={changePassword}>
          <Field label="Nova senha" hint="Mínimo de 8 caracteres.">
            <input className="input" type="text" required minLength={8} maxLength={72} autoComplete="new-password" value={newPassword} onChange={(e) => setNewPassword(e.target.value)} />
          </Field>
        </form>
      </Modal>
    </div>
  );
}
