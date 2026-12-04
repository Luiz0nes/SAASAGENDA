import { useEffect, useState } from 'react';
import { MessageCircle, Star } from 'lucide-react';
import { Button, Field, Modal } from '../../components/ui';
import { formatPhone, whatsappLink } from '../../lib/format';
import type { AppointmentWithRelations } from '../../types/database';

export function reviewMessage(appointment: AppointmentWithRelations, establishmentName: string, reviewUrl: string): string {
  const first = (appointment.customer?.name ?? '').trim().split(/\s+/)[0];
  const who = appointment.professional?.name ? ` com ${appointment.professional.name}` : '';
  return (
    `Olá${first ? `, ${first}` : ''}! Obrigado pela visita na ${establishmentName} 💈\n\n` +
    `Se curtiu o atendimento${who}, deixa sua avaliação no Google? Leva 1 minuto e ajuda muito a gente:\n${reviewUrl}`
  );
}

interface Props {
  appointment: AppointmentWithRelations | null;
  establishmentName: string;
  reviewUrl: string;
  /** true logo depois de concluir; false quando aberto pelo botão "Pedir avaliação" */
  justCompleted?: boolean;
  onClose: () => void;
}

/** Envia o link de avaliação do Google pelo WhatsApp do cliente. */
export function ReviewRequestModal({ appointment, establishmentName, reviewUrl, justCompleted = false, onClose }: Props) {
  const [text, setText] = useState('');

  useEffect(() => {
    if (appointment) setText(reviewMessage(appointment, establishmentName, reviewUrl));
  }, [appointment, establishmentName, reviewUrl]);

  const phone = appointment?.customer?.phone ?? '';
  const name = appointment?.customer?.name ?? 'cliente';

  return (
    <Modal
      open={appointment !== null}
      title={justCompleted ? 'Atendimento concluído ✓' : 'Pedir avaliação'}
      onClose={onClose}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            {justCompleted ? 'Agora não' : 'Fechar'}
          </Button>
          <a
            href={phone ? whatsappLink(phone, text) : undefined}
            target="_blank"
            rel="noreferrer"
            onClick={() => window.setTimeout(onClose, 300)}
            className="keep-light inline-flex items-center justify-center gap-2 rounded-lg bg-[#25D366] px-4 py-2 text-sm font-semibold text-white hover:bg-[#1ebe5b]"
          >
            <MessageCircle className="h-4 w-4" />
            Enviar pelo WhatsApp
          </a>
        </>
      }
    >
      <div className="space-y-4">
        <div className="flex items-start gap-3 rounded-lg bg-amber-50 p-3">
          <Star className="mt-0.5 h-5 w-5 shrink-0 text-amber-700" />
          <p className="text-sm text-amber-900">
            Peça para <strong>{name}</strong> avaliar a barbearia no Google. A mensagem abre pronta no WhatsApp
            {phone ? `, no número ${formatPhone(phone)}` : ''}. É só tocar em enviar.
          </p>
        </div>
        <Field label="Mensagem" hint="Pode editar antes de enviar.">
          <textarea className="input min-h-36" value={text} onChange={(e) => setText(e.target.value)} />
        </Field>
      </div>
    </Modal>
  );
}
