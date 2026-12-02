-- =====================================================================
-- Lembrete para o cliente antes do horário (Web Push)
--
-- * establishments.reminder_minutes: antecedência do lembrete
--   (0 = desligado; padrão 60 min). Também vira o alarme do arquivo de
--   calendário (.ics).
-- * customer_push_subscriptions: aparelhos que pediram o lembrete de um
--   agendamento (o cliente não tem login: a inscrição vale só para aquele
--   agendamento e é feita pelo código secreto dele).
-- * appointments.reminder_sent_at: evita lembrete repetido; volta a nulo
--   quando o horário muda (reagendamento).
-- * pg_cron chama a Edge Function push-notify a cada 5 minutos
--   ({"action":"reminders"}), que pega os lembretes vencidos com
--   claim_due_reminders() e envia.
-- =====================================================================

create extension if not exists pg_cron;

alter table public.establishments
  add column if not exists reminder_minutes integer not null default 60
  check (reminder_minutes in (0, 30, 60, 120, 180, 1440));

alter table public.appointments
  add column if not exists reminder_sent_at timestamptz;

create table if not exists public.customer_push_subscriptions (
  id uuid primary key default gen_random_uuid(),
  appointment_id uuid not null references public.appointments (id) on delete cascade,
  endpoint text not null check (endpoint like 'https://%' and char_length(endpoint) <= 1000),
  p256dh text not null check (char_length(p256dh) between 20 and 200),
  auth text not null check (char_length(auth) between 8 and 100),
  created_at timestamptz not null default now(),
  unique (appointment_id, endpoint)
);

create index if not exists customer_push_subscriptions_appointment_idx
  on public.customer_push_subscriptions (appointment_id);

-- só acessada por funções SECURITY DEFINER e pelo servidor
alter table public.customer_push_subscriptions enable row level security;
revoke all on public.customer_push_subscriptions from anon, authenticated;

-- lembretes ainda não enviados, para o agendador achar rápido
create index if not exists appointments_reminder_due_idx
  on public.appointments (starts_at)
  where reminder_sent_at is null and status in ('pending', 'confirmed');

-- reagendou: o lembrete vale de novo para o horário novo
create or replace function private.reset_reminder_on_reschedule()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.starts_at is distinct from old.starts_at then
    new.reminder_sent_at := null;
  end if;
  return new;
end;
$$;

drop trigger if exists appointments_reset_reminder on public.appointments;
create trigger appointments_reset_reminder
  before update of starts_at on public.appointments
  for each row execute function private.reset_reminder_on_reschedule();

-- ---------------------------------------------------------------------
-- Cliente pede o lembrete (página pública, sem login)
-- ---------------------------------------------------------------------
create or replace function public.subscribe_appointment_reminder(
  p_token text,
  p_endpoint text,
  p_p256dh text,
  p_auth text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_appt public.appointments;
  v_minutes integer;
begin
  select a.* into v_appt from public.appointments a
  where a.public_token = p_token and char_length(p_token) >= 32;
  if not found then
    raise exception 'Agendamento não encontrado.' using errcode = 'P0001';
  end if;
  if v_appt.status not in ('pending', 'confirmed') or v_appt.starts_at <= now() then
    raise exception 'Este agendamento não recebe mais lembretes.' using errcode = 'P0001';
  end if;
  select e.reminder_minutes into v_minutes from public.establishments e where e.id = v_appt.establishment_id;
  if coalesce(v_minutes, 0) = 0 then
    raise exception 'Este estabelecimento não envia lembretes.' using errcode = 'P0001';
  end if;
  -- limite de aparelhos por agendamento
  if (select count(*) from public.customer_push_subscriptions s where s.appointment_id = v_appt.id) >= 5 then
    delete from public.customer_push_subscriptions s
    where s.id = (select s2.id from public.customer_push_subscriptions s2
                  where s2.appointment_id = v_appt.id order by s2.created_at limit 1);
  end if;

  insert into public.customer_push_subscriptions (appointment_id, endpoint, p256dh, auth)
  values (v_appt.id, p_endpoint, p_p256dh, p_auth)
  on conflict (appointment_id, endpoint) do update set p256dh = excluded.p256dh, auth = excluded.auth;

  return jsonb_build_object('reminder_minutes', v_minutes);
end;
$$;

create or replace function public.unsubscribe_appointment_reminder(p_token text, p_endpoint text)
returns void
language sql
security definer
set search_path = ''
as $$
  delete from public.customer_push_subscriptions s
  using public.appointments a
  where a.id = s.appointment_id
    and a.public_token = p_token and char_length(p_token) >= 32
    and s.endpoint = p_endpoint;
$$;

create or replace function public.appointment_reminder_status(p_token text, p_endpoint text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.customer_push_subscriptions s
    join public.appointments a on a.id = s.appointment_id
    where a.public_token = p_token and char_length(p_token) >= 32 and s.endpoint = p_endpoint
  );
$$;

revoke all on function public.subscribe_appointment_reminder(text, text, text, text) from public;
revoke all on function public.unsubscribe_appointment_reminder(text, text) from public;
revoke all on function public.appointment_reminder_status(text, text) from public;
grant execute on function public.subscribe_appointment_reminder(text, text, text, text) to anon, authenticated;
grant execute on function public.unsubscribe_appointment_reminder(text, text) to anon, authenticated;
grant execute on function public.appointment_reminder_status(text, text) to anon, authenticated;

-- ---------------------------------------------------------------------
-- Servidor: separa os lembretes vencidos e marca como enviados
-- (marca antes de enviar: nunca manda duas vezes, mesmo com
-- execuções sobrepostas).
-- ---------------------------------------------------------------------
create or replace function public.claim_due_reminders()
returns table (
  appointment_id uuid,
  public_token text,
  starts_at timestamptz,
  customer_name text,
  service_name text,
  professional_name text,
  establishment_name text,
  timezone text,
  address text
)
language sql
security definer
set search_path = ''
as $$
  with due as (
    select a.id
    from public.appointments a
    join public.establishments e on e.id = a.establishment_id
    where a.reminder_sent_at is null
      and a.status in ('pending', 'confirmed')
      and a.archived_at is null
      and e.reminder_minutes > 0
      and a.starts_at > now()
      and a.starts_at <= now() + make_interval(mins => e.reminder_minutes)
      -- agendado já dentro da janela: o cliente acabou de marcar, sem lembrete
      and a.created_at < a.starts_at - make_interval(mins => e.reminder_minutes)
      and exists (select 1 from public.customer_push_subscriptions s where s.appointment_id = a.id)
    for update of a skip locked
  ),
  marked as (
    update public.appointments a set reminder_sent_at = now()
    from due where a.id = due.id
    returning a.id, a.public_token, a.starts_at, a.customer_id, a.service_id, a.professional_id, a.establishment_id
  )
  select m.id, m.public_token, m.starts_at, c.name, s.name, p.name, e.name, e.timezone,
         nullif(concat_ws(', ', e.address, e.city), '')
  from marked m
  join public.customers c on c.id = m.customer_id
  join public.services s on s.id = m.service_id
  join public.professionals p on p.id = m.professional_id
  join public.establishments e on e.id = m.establishment_id;
$$;

revoke all on function public.claim_due_reminders() from public, anon, authenticated;
grant execute on function public.claim_due_reminders() to service_role;

-- ---------------------------------------------------------------------
-- A página do agendamento mostra a antecedência do lembrete
-- ---------------------------------------------------------------------
create or replace function public.get_public_appointment(p_token text)
returns jsonb
language sql stable security definer set search_path = ''
as $$
  select jsonb_build_object(
    'id', a.id,
    'public_token', a.public_token,
    'status', a.status,
    'starts_at', a.starts_at,
    'ends_at', a.ends_at,
    'price_cents', a.price_cents,
    'customer_name', c.name,
    'service', jsonb_build_object('id', s.id, 'name', s.name, 'duration_minutes', s.duration_minutes),
    'professional', jsonb_build_object('id', p.id, 'name', p.name),
    'establishment', jsonb_build_object(
      'name', e.name, 'slug', e.slug, 'whatsapp', e.whatsapp, 'phone', e.phone,
      'address', e.address, 'city', e.city, 'state', e.state, 'timezone', e.timezone,
      'max_advance_days', e.max_advance_days, 'reminder_minutes', e.reminder_minutes
    ),
    'can_change',
      a.status in ('pending', 'confirmed')
      and e.status = 'active'
      and now() <= a.starts_at - make_interval(mins => e.cancellation_min_minutes)
  )
  from public.appointments a
  join public.establishments e on e.id = a.establishment_id
  join public.services s on s.id = a.service_id
  join public.professionals p on p.id = a.professional_id
  join public.customers c on c.id = a.customer_id
  where a.public_token = p_token and char_length(p_token) >= 32;
$$;

-- ---------------------------------------------------------------------
-- Agendador: a cada 5 minutos chama a função de envio
-- (URL e senha vêm do Vault: push_function_url e push_notify_secret)
-- ---------------------------------------------------------------------
create or replace function private.run_reminders()
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_url text;
  v_secret text;
begin
  select decrypted_secret into v_url from vault.decrypted_secrets where name = 'push_function_url';
  select decrypted_secret into v_secret from vault.decrypted_secrets where name = 'push_notify_secret';
  if v_url is null or v_secret is null then
    return;
  end if;
  perform net.http_post(
    url := v_url,
    body := jsonb_build_object('action', 'reminders'),
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-notify-secret', v_secret),
    timeout_milliseconds := 20000
  );
end;
$$;

revoke all on function private.run_reminders() from public;

select cron.unschedule(jobid) from cron.job where jobname = 'customer-reminders';
select cron.schedule('customer-reminders', '*/5 * * * *', $$select private.run_reminders()$$);
