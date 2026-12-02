// GET /functions/v1/appointment-calendar?token=<código do agendamento>
//
// Devolve o agendamento como evento de calendário (.ics) com alarme antes
// do horário. No iPhone o Safari abre direto "Adicionar ao Calendário";
// também funciona no Outlook, Samsung Calendar e no Mac.
//
// verify_jwt = false: é aberto por um link; o código secreto do agendamento
// é a autorização (o mesmo que dá acesso à página do agendamento).
import { createClient } from 'npm:@supabase/supabase-js@2';

const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
  auth: { persistSession: false, autoRefreshToken: false },
});

interface Appointment {
  id: string;
  public_token: string;
  status: string;
  starts_at: string;
  ends_at: string;
  service: { name: string };
  professional: { name: string };
  establishment: { name: string; address: string | null; city: string | null; state: string | null; reminder_minutes?: number };
}

function text(message: string, status: number): Response {
  return new Response(message, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
}

function stamp(iso: string): string {
  return new Date(iso).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
}

function escape(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
}

// linhas de .ics com no máximo 75 bytes (as seguintes começam com espaço)
function fold(line: string): string {
  const bytes = new TextEncoder().encode(line);
  if (bytes.length <= 75) return line;
  const parts: string[] = [];
  let current = '';
  for (const char of line) {
    if (new TextEncoder().encode(current + char).length > (parts.length ? 74 : 75)) {
      parts.push(current);
      current = char;
    } else current += char;
  }
  parts.push(current);
  return parts.join('\r\n ');
}

let siteUrl: string | null = null;
async function getSiteUrl(): Promise<string> {
  if (siteUrl) return siteUrl;
  const { data } = await admin.rpc('push_config');
  const subject = (data as { vapid_subject?: string } | null)?.vapid_subject ?? '';
  siteUrl = subject.startsWith('https://') ? subject.replace(/\/$/, '') : '';
  return siteUrl;
}

Deno.serve(async (req) => {
  if (req.method !== 'GET') return text('Método não permitido.', 405);
  const token = new URL(req.url).searchParams.get('token') ?? '';
  if (!/^[a-f0-9]{32}$/i.test(token)) return text('Link inválido.', 400);

  const { data, error } = await admin.rpc('get_public_appointment', { p_token: token });
  if (error) return text('Não foi possível carregar o agendamento.', 500);
  const appt = data as Appointment | null;
  if (!appt) return text('Agendamento não encontrado.', 404);

  const est = appt.establishment;
  const minutes = est.reminder_minutes && est.reminder_minutes > 0 ? est.reminder_minutes : 60;
  const location = [est.address, est.city, est.state].filter(Boolean).join(', ');
  const site = await getSiteUrl();
  const link = site ? `${site}/agendamento/${appt.public_token}` : '';
  const cancelled = appt.status === 'cancelled';

  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Agenda//Agendamento//PT-BR',
    'CALSCALE:GREGORIAN',
    `METHOD:${cancelled ? 'CANCEL' : 'PUBLISH'}`,
    'BEGIN:VEVENT',
    `UID:${appt.id}@agenda`,
    `DTSTAMP:${stamp(new Date().toISOString())}`,
    `DTSTART:${stamp(appt.starts_at)}`,
    `DTEND:${stamp(appt.ends_at)}`,
    `SUMMARY:${escape(`${appt.service.name} · ${est.name}`)}`,
    `DESCRIPTION:${escape(`${appt.service.name} com ${appt.professional.name}.${link ? `\nVer, cancelar ou reagendar: ${link}` : ''}`)}`,
    ...(location ? [`LOCATION:${escape(location)}`] : []),
    ...(link ? [`URL:${link}`] : []),
    `STATUS:${cancelled ? 'CANCELLED' : 'CONFIRMED'}`,
    'BEGIN:VALARM',
    'ACTION:DISPLAY',
    `DESCRIPTION:${escape(`${appt.service.name} · ${est.name}`)}`,
    `TRIGGER:-PT${minutes}M`,
    'END:VALARM',
    'END:VEVENT',
    'END:VCALENDAR',
  ];

  return new Response(lines.map(fold).join('\r\n') + '\r\n', {
    headers: {
      'Content-Type': 'text/calendar; charset=utf-8',
      'Content-Disposition': 'inline; filename="agendamento.ics"',
      'Cache-Control': 'no-store',
    },
  });
});
