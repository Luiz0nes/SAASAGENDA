-- =====================================================================
-- Pedido de avaliação passa a ser pelo WhatsApp (decisão de 04/12)
--
-- Ao clicar em "Concluir" na Agenda, o painel abre uma tela que envia o
-- link de avaliação (establishments.google_review_url) pelo WhatsApp do
-- cliente. Sai o envio automático por notificação da migration 0015.
-- =====================================================================

drop trigger if exists appointments_schedule_review on public.appointments;
drop function if exists private.schedule_review_request();
drop function if exists public.claim_due_review_requests();
drop index if exists public.appointments_review_due_idx;
alter table public.appointments
  drop column if exists review_due_at,
  drop column if exists review_sent_at;

-- notificação do cliente volta a ser só o lembrete antes do horário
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
