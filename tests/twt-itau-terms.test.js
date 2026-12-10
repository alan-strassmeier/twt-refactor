const test = require('node:test');
const assert = require('node:assert/strict');
const { generateInvoiceBankSlip, itauBankSlipPayload } = require('../server/faturamento/boleto');
const { itauBankSlipInstructions } = require('../server/faturamento/itau-boleto-instructions');
const { TWT_ITAU_LATE_PAYMENT_TERMS, twtItauLatePaymentPayload } = require('../server/faturamento/twt-itau-terms');

test('TWT envia juros diários de 0,15% e multa de 3% a partir do dia seguinte', () => {
  assert.deepEqual(twtItauLatePaymentPayload('09123137000108'), {
    juros: { codigo_tipo_juros: '91', quantidade_dias_juros: 1, percentual_juros: '000000015000' },
    multa: { codigo_tipo_multa: '02', quantidade_dias_multa: 1, percentual_multa: '000000300000' }
  });
  assert.deepEqual(twtItauLatePaymentPayload('97434690000129'), {});
});

const config = { stage: 'efetivacao', skipPrecheck: true, beneficiaryId: '488000985017',
  beneficiaryName: 'TWT', beneficiaryTaxId: '09123137000108', wallet: '109', species: '01', acceptance: 'N' };
const billing = { invoiceId: '12105', issuerCnpj: '09123137000108', amount: 100,
  issuedAt: '2026-12-10', dueAt: '2026-12-24', payer: { name: 'Pagador teste', tax_id: '28759933000186',
    address: { street: 'Rua teste', number: '1', district: 'Centro', city: 'Porto Alegre', state: 'RS', zip_code: '91000000' } } };
const bankResponse = { id: 'sample', registered: true, amount: 100, dueDate: '2026-12-24',
  wallet: '109', ourNumber: '00012105', yourNumber: 'FAT12105',
  digitableLine: '1'.repeat(47), barCode: '1'.repeat(44) };
const deps = () => ({
  now: new Date('2026-12-10T12:00:00Z'), env: { ITAU_TWT_ENABLED: 'true' },
  requestExactInvoice: async () => ({ invoice: { fatura: '12105', cnpj_cliente: '28759933000186',
    status: '0', valor: '100.00', emissao: '2026-12-10', data_vencimento: '2026-12-24' } }),
  findDoccobForInvoice: async () => ({ invoice: { issuerCnpj: billing.issuerCnpj } }),
  fetchCompany: async () => ({ cnpj: billing.payer.tax_id, razao: billing.payer.name,
    endereco: 'Rua teste', numero: '1', bairro: 'Centro', cidade: 'Porto Alegre', uf: 'RS', cep: '91000000' }),
  getBillingCategory: async () => null, itauBoletoConfig: () => config,
  releaseBankSlipClaim: async () => {}
});

test('emissão não configura protesto automático nem restringe aceite a cinco dias', () => {
  const payload = itauBankSlipPayload(billing, config);
  assert.equal(payload.dado_boleto.juros.codigo_tipo_juros, '91');
  assert.equal(payload.dado_boleto.multa.codigo_tipo_multa, '02');
  assert.equal(payload.dado_boleto.protesto, undefined);
  assert.equal(payload.dado_boleto.instrucao_cobranca, undefined);
  assert.equal(payload.dado_boleto.dados_individuais_boleto[0].data_limite_pagamento, undefined);
  const dsl = itauBankSlipPayload({ ...billing, issuerCnpj: '97434690000129' }, config);
  assert.equal(dsl.dado_boleto.juros, undefined);
  assert.equal(dsl.dado_boleto.multa, undefined);
});

test('nova emissão aceita guarda encargos e imprime os três avisos solicitados', async () => {
  let saved = null;
  let calls = 0;
  const dependencies = { ...deps(),
    getBankSlipRecord: async () => saved,
    claimBankSlip: async (_id, processing) => { saved = processing; return true; },
    saveBankSlipRecord: async (_id, record) => { saved = record; },
    createItauBankSlip: async payload => {
      calls += 1;
      assert.deepEqual(payload.dado_boleto.juros, twtItauLatePaymentPayload(billing.issuerCnpj).juros);
      return bankResponse;
    }
  };
  await generateInvoiceBankSlip('12105', dependencies);
  assert.deepEqual(saved.latePaymentTerms, TWT_ITAU_LATE_PAYMENT_TERMS);
  const printed = itauBankSlipInstructions(saved);
  assert.match(printed, /MULTA 3% E JUROS 0,15% AO DIA/);
  assert.match(printed, /NAO SAO ACEITOS PAGAMENTOS VIA DEPOSITO,TED OU PIX/);
  assert.match(printed, /SUJEITO A PROTESTO 5 DIAS APOS VENCIMENTO/);
  assert.doesNotMatch(printed, /Não aceitar pagamento/);
  await generateInvoiceBankSlip('12105', dependencies);
  assert.equal(calls, 1);
});

test('boleto legado pronto não é reemitido nem recebe condições retroativas', async () => {
  const existing = { state: 'ready', invoiceId: '12105', bank: 'itau', bankSlipId: 'existing',
    issuerCnpj: billing.issuerCnpj, instructions: 'Não aceitar pagamento após o vencimento.' };
  const before = JSON.stringify(existing);
  await generateInvoiceBankSlip('12105', { ...deps(), getBankSlipRecord: async () => existing,
    createItauBankSlip: async () => { throw new Error('Não deve registrar novamente'); },
    saveBankSlipRecord: async () => { throw new Error('Não deve atualizar registro'); } });
  assert.equal(JSON.stringify(existing), before);
  assert.doesNotMatch(itauBankSlipInstructions(existing), /MULTA 3%|JUROS 0,15%|Não aceitar/);
});

test('título recuperado por consulta não ganha encargos que não foram enviados', async () => {
  let saved = null;
  await generateInvoiceBankSlip('12105', { ...deps(),
    itauBoletoConfig: () => ({ ...config, skipPrecheck: false }),
    getBankSlipRecord: async () => null,
    queryItauBankSlips: async () => [{ ...bankResponse, beneficiaryId: config.beneficiaryId,
      payerTaxId: billing.payer.tax_id }],
    saveBankSlipRecord: async (_id, record) => { saved = record; },
    createItauBankSlip: async () => { throw new Error('Não deve reemitir'); }
  });
  assert.equal(saved.latePaymentTerms, undefined);
  assert.doesNotMatch(saved.instructions, /MULTA 3%|JUROS 0,15%/);
});
