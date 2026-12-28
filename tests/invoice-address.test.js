const test = require('node:test');
const assert = require('node:assert/strict');
const { fetchCompany, companyFromPayload, normalizedCompany } = require('../server/faturamento/invoice-pdf');
const { resolveInvoiceNfseData, issueInvoiceNfse, FISCAL_STANDARD } = require('../server/faturamento/nfse');
const { buildDpsXml } = require('../server/faturamento/nfse-xml');
const { resolveInvoiceBillingData } = require('../server/faturamento/boleto');
const { isValidPostalCode } = require('../server/faturamento/postal-code');

// Dados sintéticos: não gravar documentos ou payloads reais de clientes nos testes.
const document = '52998224725';
const correct = { id: 42, cpf: document, razao: 'Pessoa teste', fantasia: 'Cliente teste',
  cep: '14091-230', codigo_ibge: '3543402', endereco: 'Avenida de teste',
  numero: '28', bairro: 'Bairro de teste', cidade: 'Ribeirao Preto', uf: 'SP' };
const obsolete = { ...correct, id: 99, cep: '00000000', endereco: 'Endereco antigo', bairro: 'Centro' };
const invoice = { fatura: 123, id_cliente: 42, cpf_cliente: document, status: '0',
  valor: '231.00', emissao: '2026-08-03', vencimento: '2026-08-14' };
const response = (data) => ({ response: { ok: true, status: 200 }, payload: { status: 1, data } });
const dependencies = (company = correct) => ({
  requestExactInvoice: async () => ({ invoice }),
  findDoccobForInvoice: async () => ({ invoice: { issuerCnpj: '09123137000108' } }),
  fetchCompany: async (cpf, options) => {
    assert.equal(cpf, document);
    assert.equal(options.clientId, 42);
    return fetchCompany(cpf, { ...options, get: async path => {
      assert.equal(path, '/cadastro/empresas?id=42');
      return response([obsolete, company]);
    } });
  },
  getBillingCategory: async () => null,
  isBankSlipCreationEligible: () => true,
  now: new Date('2026-08-08T12:00:00Z')
});

test('consulta o ID vinculado e não escolhe o primeiro cadastro do mesmo CPF', async () => {
  const selected = await fetchCompany(document, { clientId: 42, get: async path => {
    assert.equal(path, '/cadastro/empresas?id=42');
    return response([obsolete, correct]);
  } });
  assert.equal(selected, correct);
  const pdf = normalizedCompany(selected);
  assert.equal(pdf.cep, '14091-230');
  assert.equal(pdf.address, 'Avenida de teste, 28');
  assert.equal(pdf.district, 'Bairro de teste');
  assert.equal(companyFromPayload(response([obsolete, correct]).payload, document), null);
});

test('sem ID mantém a consulta por documento, sem aceitar homônimos ou CPF diferente', async () => {
  assert.equal(await fetchCompany(document, { get: async path => {
    assert.equal(path, `/cadastro/empresas?cnpj=${document}`);
    return response([correct]);
  } }), correct);
  assert.equal(companyFromPayload(response([correct]).payload, '11144477735'), null);
  assert.equal(companyFromPayload(response({ empresa: correct }).payload, document), correct);
});

test('ID ausente no retorno, documento divergente ou vínculos ambíguos não permitem fallback', async () => {
  for (const data of [[obsolete], [{ ...correct, cpf: '11144477735' }],
    [{ ...correct, id: undefined }], [correct, { ...correct, cep: '91040621' }]]) {
    let calls = 0;
    await assert.rejects(fetchCompany(document, { clientId: 42, get: async path => {
      calls += 1;
      assert.equal(path, '/cadastro/empresas?id=42');
      return response(data);
    } }), error => error.statusCode === 422 && /cadastro único/.test(error.message));
    assert.equal(calls, 1);
  }
  await assert.rejects(fetchCompany(document, { clientId: '42?outro=1',
    get: async () => assert.fail('ID inválido não pode consultar API') }), { statusCode: 422 });
});

test('falha HTTP não libera consulta por CPF e preserva limitação 429', async () => {
  for (const status of [429, 503]) {
    let calls = 0;
    await assert.rejects(fetchCompany(document, { clientId: 42, get: async () => {
      calls += 1;
      return { response: { ok: false, status }, payload: {} };
    } }), error => error.statusCode === status && error.upstreamStatus === status);
    assert.equal(calls, 1);
  }
});

test('prévia usa endereço completo do vínculo e DPS preserva CEP, município e competência', async () => {
  const data = await resolveInvoiceNfseData('123', dependencies());
  assert.equal(data.client.zipCode, '14091230');
  assert.equal(data.client.street, correct.endereco);
  assert.equal(data.client.district, correct.bairro);
  const { xml } = buildDpsXml({ ...data, fiscal: { ...FISCAL_STANDARD,
    environmentType: '2', series: '81001', applicationVersion: 'TWT_1.0.0' },
    dpsNumber: 1, issuedAt: new Date('2026-08-08T12:00:00Z') });
  assert.match(xml, /<cMun>3543402<\/cMun><CEP>14091230<\/CEP>/);
  assert.match(xml, /<xLgr>Avenida de teste<\/xLgr><nro>28<\/nro>/);
  assert.match(xml, /<xBairro>Bairro de teste<\/xBairro>/);
  assert.match(xml, /<dCompet>2026-08-03<\/dCompet>/);
  assert.doesNotMatch(xml, /<CEP>00000000<\/CEP>|Endereco antigo/);
});

test('CEP zerado bloqueia prévia e emissão antes de claim, numeração e transmissão', async () => {
  const deps = dependencies({ ...correct, cep: '00000-000' });
  await assert.rejects(resolveInvoiceNfseData('123', deps), /CEP.*inválido ou zerado/);
  await assert.rejects(issueInvoiceNfse('123', { ...deps,
    config: { certificateMode: 'a1', environment: 'homologation' },
    getNfseRecord: async () => assert.fail('Não deve ler lock após endereço inválido'),
    claimNfse: async () => assert.fail('Não deve reservar lock'),
    reserveDpsNumber: async () => assert.fail('Não deve reservar número'),
    getSefinClock: async () => assert.fail('Não deve consultar SEFIN'),
    postDps: async () => assert.fail('Não deve transmitir DPS')
  }), /CEP.*inválido ou zerado/);
  assert.throws(() => buildDpsXml({ fiscal: { ...FISCAL_STANDARD,
    environmentType: '2', series: '81001', applicationVersion: 'TWT_1.0.0' },
    client: { document, name: 'Teste', municipalityCode: '3543402', zipCode: '00000000',
      street: 'Rua teste', number: '28', district: 'Teste' },
    invoice: { id: '123', competence: '2026-08-03', amount: 231 }, dpsNumber: 1,
    issuedAt: new Date('2026-08-08T12:00:00Z') }), /Município IBGE e CEP/);
});

test('boleto usa mesmo vínculo e não aceita CEP zerado; PDF não imprime CEP zerado', async () => {
  const data = await resolveInvoiceBillingData('123', dependencies());
  assert.equal(data.payer.address.zip_code, '14091230');
  assert.equal(data.payer.address.street, correct.endereco);
  await assert.rejects(resolveInvoiceBillingData('123', dependencies({ ...correct, cep: '00000000' })),
    /CEP válidos/);
  assert.equal(normalizedCompany(obsolete).cep, '');
});

test('validação de CEP mantém zeros iniciais válidos e rejeita vazio, curto e zerado', () => {
  for (const value of ['00000000', '00000-000', '', null, '12345', 0]) {
    assert.equal(isValidPostalCode(value), false);
  }
  for (const value of ['14091-230', '06278010', '01001-000']) {
    assert.equal(isValidPostalCode(value), true);
  }
});
