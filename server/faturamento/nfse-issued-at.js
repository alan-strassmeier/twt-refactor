const { dateTimeInZone } = require('./nfse-xml');

const DPS_CLOCK_MARGIN_MS = 2 * 60 * 1000;

// Only for a NEW DPS. Never rewrite the timestamp/identity of a pending DPS.
const safeDpsIssuedAt = (competence, now = new Date(), sefinTime) => {
  const instant = new Date(now);
  if (!Number.isFinite(instant.getTime())) throw new Error('Horário de emissão da DPS inválido.');
  const remote = sefinTime === undefined ? instant : new Date(sefinTime);
  if (!Number.isFinite(remote.getTime())) throw new Error('Referência de horário da SEFIN inválida.');
  // Never move emission forward when the upstream clock is ahead of ours.
  const issuedAt = new Date(Math.min(instant.getTime(), remote.getTime()) - DPS_CLOCK_MARGIN_MS);
  if (dateTimeInZone(issuedAt).slice(0, 10) < competence) {
    throw Object.assign(new Error(
      'Aguarde uma janela segura para emitir a DPS sem alterar a competência. Tente novamente em alguns minutos.'
    ), { statusCode: 503, expose: true });
  }
  return issuedAt;
};

module.exports = { DPS_CLOCK_MARGIN_MS, safeDpsIssuedAt };
