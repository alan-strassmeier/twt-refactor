const { dateTimeInZone } = require('./nfse-xml');

const DPS_CLOCK_MARGIN_MS = 2 * 60 * 1000;

// Only for a NEW DPS. Never rewrite the timestamp/identity of a pending DPS.
const safeDpsIssuedAt = (competence, now = new Date()) => {
  const instant = new Date(now);
  if (!Number.isFinite(instant.getTime())) throw new Error('Horário de emissão da DPS inválido.');
  const issuedAt = new Date(instant.getTime() - DPS_CLOCK_MARGIN_MS);
  if (dateTimeInZone(issuedAt).slice(0, 10) < competence) {
    throw Object.assign(new Error(
      'Aguarde uma janela segura para emitir a DPS sem alterar a competência. Tente novamente em alguns minutos.'
    ), { statusCode: 503, expose: true });
  }
  return issuedAt;
};

module.exports = { DPS_CLOCK_MARGIN_MS, safeDpsIssuedAt };
