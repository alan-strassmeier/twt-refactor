'use strict';

const { isDryRun, redactedPhone } = require('./runtime');

const missingForStage = (stage) => ({
  menu: 'escolher a opção “Dar baixa na entrega”',
  awaiting_delivery_confirmation: 'informar se a entrega foi realizada naquele momento',
  awaiting_delivery_time: 'informar uma data e um horário válidos para a entrega',
  awaiting_photo: 'enviar uma foto legível do comprovante com o código de barras do CT-e',
  awaiting_receiver: 'concluir o formulário com nome, documento e grau/relação do recebedor',
  awaiting_registration: 'obter a confirmação da Brudam para o registro da entrega'
}[stage] || 'concluir as informações necessárias e confirmar o registro na Brudam');

const displayTime = (value) => new Intl.DateTimeFormat('pt-BR', {
  timeZone: process.env.APP_TIMEZONE || 'America/Sao_Paulo',
  dateStyle: 'short', timeStyle: 'medium'
}).format(new Date(value));

const timeoutMessage = (snapshot) => [
  'Sua tentativa de baixa expirou após 15 minutos sem continuidade.',
  `Faltou: ${missingForStage(snapshot.stage)}.`,
  'A baixa não foi confirmada nesta conversa.',
  'Basta enviar uma nova mensagem para iniciar outra tentativa.'
].join('\n\n');

const alertParameters = (snapshot) => [snapshot.driver_name, `+${snapshot.phone}`,
  displayTime(snapshot.started_at), displayTime(snapshot.expires_at || snapshot.closed_at), missingForStage(snapshot.stage)];

const alertMessage = (snapshot) => {
  const [name, phone, started, expired, missing] = alertParameters(snapshot);
  return ['Alerta — conversa de baixa expirada sem confirmação', `Usuário: ${name}`,
    `Número: ${phone}`, `Início: ${started}`, `Timeout: ${expired}`,
    `Etapa pendente: ${missing}.`].join('\n');
};

const createTimeoutMonitor = ({ store, sendText, sendTemplate, env = process.env }) => async () => {
  if (isDryRun() || String(env.WHATSAPP_SEND_REPLIES || 'true').toLowerCase() !== 'true') return;
  const alertPhone = String(env.WHATSAPP_TIMEOUT_ALERT_PHONE || '5551993162358').replace(/\D/g, '');
  if (!/^\d{10,15}$/.test(alertPhone)) throw new Error('Número de alerta de timeout inválido.');
  await store.expireAttempts(alertPhone);
  for (let count = 0; count < 20; count += 1) {
    const item = await store.claimNotification();
    if (!item) break;
    try {
      const result = item.kind === 'alert' && env.WHATSAPP_TIMEOUT_ALERT_TEMPLATE
        ? await sendTemplate(item.recipient, {
          name: env.WHATSAPP_TIMEOUT_ALERT_TEMPLATE,
          language: env.WHATSAPP_TIMEOUT_ALERT_TEMPLATE_LANGUAGE || 'pt_BR',
          parameters: alertParameters(item.snapshot)
        })
        : await sendText(item.recipient, item.kind === 'user'
          ? timeoutMessage(item.snapshot) : alertMessage(item.snapshot));
      if (result?.simulated || result?.skipped) {
        await store.settleNotification(item.id, 'pending', 'Envio desabilitado ou simulado.');
      } else {
        await store.settleNotification(item.id, 'sent');
      }
    } catch (error) {
      // Falha com resposta de rejeição pode tentar de novo; timeout de transporte
      // é incerto e não deve reenviar automaticamente uma mensagem possivelmente aceita.
      const retry = error.deliveryAccepted === false &&
        (error.statusCode === 429 || error.statusCode >= 500) && item.attempts < 8;
      const status = retry ? 'pending' : error.deliveryAccepted === false ? 'failed' : 'uncertain';
      await store.settleNotification(item.id, status, 'Falha ao enviar aviso de timeout.');
      console.error('[whatsapp:timeout-notification]', { id: item.id, kind: item.kind,
        recipient: redactedPhone(item.recipient), status });
    }
  }
};

module.exports = { missingForStage, timeoutMessage, alertMessage, alertParameters, createTimeoutMonitor };
