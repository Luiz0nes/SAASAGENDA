-- =====================================================================
-- Pedido de avaliação no Google depois do atendimento
--
-- * establishments.google_review_url: link de avaliação do Google
--   (Configurações). Vazio = não envia.
-- * Quando o agendamento vira "concluído", review_due_at recebe
--   max(agora, fim do horário) + 20 min. O agendador (o mesmo dos
--   lembretes, a cada 5 min) envia a notificação para os aparelhos que o
--   cliente inscreveu no agendamento; tocar nela abre o link do Google.
-- * Só envia entre 8h e 21h59 no fuso do estabelecimento (concluído à
--   noite = sai na manhã seguinte) e desiste depois de 2 dias.
-- =====================================================================

alter table public.establishments
  add column if not exists google_review_url text
  check (google_review_url is null or (google_review_url ~ '^https://' and char_length(google_review_url) <= 500));

alter table public.appointments
  add column if not exists review_due_at timestamptz,
  add column if not exists review_sent_at timestamptz;

create index if not exists appointments_review_due_idx
  on public.appointments (review_due_at)
  where review_sent_at is null and review_due_at is not null;

create or replace function private.schedule_review_request()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.status = 'completed' and old.status is distinct from 'completed' and new.review_sent_at is null then
    new.review_due_at := greatest(now(), new.ends_at) + interval '20 minutes';
  elsif new.status <> 'completed' and new.review_sent_at is null then
    new.review_due_at := null;
  end if;
  return new;
end;
$$;

drop trigger if exists appointments_schedule_review on public.appointments;
create trigger appointments_schedule_review
  before update of status on public.appointments
  for each row execute function private.schedule_review_request();

-- Servidor: separa os pedidos vencidos e marca como enviados
create or replace function public.claim_due_review_requests()
returns table (
  appointment_id uuid,
  customer_name text,
  professional_name text,
  service_name text,
  establishment_name text,
  review_url text
)
language sql
security definer
set search_path = ''
as $$
  with due as (
    select a.id
    from public.appointments a
    join public.establishments e on e.id = a.establishment_id
    where a.review_sent_at is null
      and a.review_due_at is not null
      and a.review_due_at <= now()
      and a.review_due_at > now() - interval '2 days'
      and a.status = 'completed'
      and e.google_review_url is not null
      and extract(hour from now() at time zone e.timezone) between 8 and 21
      and exists (select 1 from public.customer_push_subscriptions s where s.appointment_id = a.id)
    for update of a skip locked
  ),
  marked as (
    update public.appointments a set review_sent_at = now()
    from due where a.id = due.id
    returning a.id, a.customer_id, a.professional_id, a.service_id, a.establishment_id
  )
  select m.id, c.name, p.name, s.name, e.name, e.google_review_url
  from marked m
  join public.customers c on c.id = m.customer_id
  join public.professionals p on p.id = m.professional_id
  join public.services s on s.id = m.service_id
  join public.establishments e on e.id = m.establishment_id;
$$;

revoke all on function public.claim_due_review_requests() from public, anon, authenticated;
grant execute on function public.claim_due_review_requests() to service_role;

-- A página do agendamento mostra "Avaliar no Google" depois de concluído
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
      'max_advance_days', e.max_advance_days, 'reminder_minutes', e.reminder_minutes,
      'google_review_url', e.google_review_url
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

-- O cliente pode pedir notificações mesmo se o lembrete estiver
-- desligado, desde que a barbearia peça avaliação.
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
  v_review text;
begin
  select a.* into v_appt from public.appointments a
  where a.public_token = p_token and char_length(p_token) >= 32;
  if not found then
    raise exception 'Agendamento não encontrado.' using errcode = 'P0001';
  end if;
  if v_appt.status not in ('pending', 'confirmed') or v_appt.starts_at <= now() then
    raise exception 'Este agendamento não recebe mais lembretes.' using errcode = 'P0001';
  end if;
  select e.reminder_minutes, e.google_review_url into v_minutes, v_review
  from public.establishments e where e.id = v_appt.establishment_id;
  if coalesce(v_minutes, 0) = 0 and v_review is null then
    raise exception 'Este estabelecimento não envia notificações.' using errcode = 'P0001';
  end if;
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
