const { isTwtIssuer } = require('./billing-rules');

const TWT_ITAU_LATE_PAYMENT_TERMS = Object.freeze({
  version: 1,
  dailyInterestPercent: 0.15,
  penaltyPercent: 3,
  interestStartDays: 1,
  penaltyStartDays: 1,
  protestNoticeDays: 5,
  automaticProtest: false
});

// Contrato da API Itaú: 7 dígitos inteiros e 5 decimais, sem separador.
const percentageForItau = (percent) => Math.round(percent * 100000).toString().padStart(12, '0');

const twtItauLatePaymentPayload = (issuerCnpj) => {
  if (!isTwtIssuer(issuerCnpj)) return {};
  const terms = TWT_ITAU_LATE_PAYMENT_TERMS;
  return {
    juros: {
      codigo_tipo_juros: '91', // percentual diário, não mensal
      quantidade_dias_juros: terms.interestStartDays,
      percentual_juros: percentageForItau(terms.dailyInterestPercent)
    },
    multa: {
      codigo_tipo_multa: '02', // percentual sobre o valor do título
      quantidade_dias_multa: terms.penaltyStartDays,
      percentual_multa: percentageForItau(terms.penaltyPercent)
    }
  };
};

module.exports = { TWT_ITAU_LATE_PAYMENT_TERMS, twtItauLatePaymentPayload };
