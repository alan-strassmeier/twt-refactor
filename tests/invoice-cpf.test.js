const test = require('node:test');
const assert = require('node:assert/strict');
const { buildInvoiceQuery } = require('../server/faturamento/brudam');
const { companyFromPayload } = require('../server/faturamento/invoice-pdf');
const { resolveInvoiceNfseData, FISCAL_STANDARD } = require('../server/faturamento/nfse');
const { buildDpsXml } = require('../server/faturamento/nfse-xml');
const { resolveInvoiceBillingData } = require('../server/faturamento/boleto');

const CPF = '52998224725';
const invoice = { fatura: 123, cnpj_cliente: CPF, status: '0', valor: '231.00',
  emissao: '2026-08-03', data_vencimento: '2026-08-14' };
const company = { cpf: CPF, razao: 'Cliente de teste', codigo_ibge: '4314902',
  cep: '91000000', endereco: 'Rua de teste', numero: '10', bairro: 'Centro',
  cidade: 'Porto Alegre', uf: 'RS' };
const dependencies = {
  requestExactInvoice: async () => ({ invoice }),
  findDoccobForInvoice: async () => ({ invoice: { issuerCnpj: '09123137000108' } }),
  fetchCompany: async document => { assert.equal(document, CPF); return company; },
  getBillingCategory: async () => null,
  isBankSlipCreationEligible: () => true,
  now: new Date('2026-08-08T12:00:00Z')
};

test('consulta Brudam aceita CPF com máscara e preserva CNPJ e rejeição de tamanhos inválidos', () => {
  const cpf = buildInvoiceQuery({ cnpj: '529.982.247-25' });
  assert.equal(cpf.exactCnpj, CPF);
  assert.equal(new URLSearchParams(cpf.query).get('cnpj'), CPF);
  assert.equal(buildInvoiceQuery({ cnpj: '09.123.137/0001-08' }).exactCnpj, '09123137000108');
  assert.throws(() => buildInvoiceQuery({ cnpj: '12345' }), /CPF ou CNPJ inválido/);
});

test('cadastro de CPF precisa corresponder exatamente ao documento procurado', () => {
  const payload = { status: 1, data: [company] };
  assert.equal(companyFromPayload(payload, CPF), company);
  assert.equal(companyFromPayload(payload, '11144477735'), null);
});

test('prévia fiscal aceita CPF e DPS usa CPF apenas no tomador, mantendo competência e emitente', async () => {
  const data = await resolveInvoiceNfseData('123', dependencies);
  assert.equal(data.client.document, CPF);
  assert.equal(data.invoice.competence, '2026-08-03');
  const { xml } = buildDpsXml({ ...data, fiscal: { ...FISCAL_STANDARD,
    environmentType: '2', series: '81001', applicationVersion: 'TWT_1.0.0' },
    dpsNumber: 1, issuedAt: new Date('2026-08-08T12:00:00Z') });
  assert.match(xml, /<prest><CNPJ>09123137000108<\/CNPJ>/);
  assert.match(xml, new RegExp(`<toma><CPF>${CPF}</CPF>`));
  assert.doesNotMatch(xml, new RegExp(`<CNPJ>${CPF}</CNPJ>`));
  assert.match(xml, /<dCompet>2026-08-03<\/dCompet>/);
  await assert.rejects(resolveInvoiceNfseData('123', { ...dependencies,
    fetchCompany: async () => ({ ...company, cpf: '11144477735' }) }), /não corresponde/);
});

test('preparo de boleto aceita CPF sem registrar título ou enviar email', async () => {
  const data = await resolveInvoiceBillingData('123', dependencies);
  assert.equal(data.payer.tax_id, CPF);
  await assert.rejects(resolveInvoiceBillingData('123', { ...dependencies,
    fetchCompany: async () => ({ ...company, cpf: '11144477735' }) }), /não corresponde/);
});
