const { isTwtIssuer } = require('./billing-rules');

const itauBankSlipInstructions = (record = {}) => {
  const instructions = String(record.instructions || '').trim();
  if (!isTwtIssuer(record.issuerCnpj || record.beneficiaryTaxId)) {
    return instructions || 'Referente à fatura indicada. Não aceitar pagamento após a data limite.';
  }
  const terms = record.latePaymentTerms;
  if (terms?.version === 1) {
    const percent = value => Number(value).toLocaleString('pt-BR', { maximumFractionDigits: 5 });
    return [
      `Referente à fatura ${record.invoiceId || 'indicada'}.`,
      `APOS VENCIMENTO MULTA ${percent(terms.penaltyPercent)}% E JUROS ${percent(terms.dailyInterestPercent)}% AO DIA`,
      'NAO SAO ACEITOS PAGAMENTOS VIA DEPOSITO,TED OU PIX',
      `SUJEITO A PROTESTO ${terms.protestNoticeDays} DIAS APOS VENCIMENTO.`
    ].join('\n');
  }
  const restriction = /N[aã]o aceitar pagamento ap[oó]s (?:o vencimento|a data limite)\.?/gi;
  if (instructions && !restriction.test(instructions)) return instructions;
  restriction.lastIndex = 0;
  const reference = instructions.replace(restriction, '').trim() ||
    `Referente à fatura ${record.invoiceId || 'indicada'}.`;
  // O PDF não configura juros ou prorroga o prazo de um título já registrado.
  return `${reference} Após o vencimento, consulte o valor atualizado no banco, conforme as condições registradas para o título.`;
};

module.exports = { itauBankSlipInstructions };
