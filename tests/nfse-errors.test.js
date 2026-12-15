const test = require('node:test');
const assert = require('node:assert/strict');
const forge = require('node-forge');
const { responseMessages, postDps } = require('../server/faturamento/nfse-client');
const { issueInvoiceNfse, getInvoiceNfseStatus, previewInvoiceNfse } = require('../server/faturamento/nfse');

test('lê Código/Descrição/Complemento com maiúsculas, minúsculas e objeto único', () => {
  for (const payload of [
    { Erros: [{ Codigo: 'E1234', Descricao: 'Campo inválido', Complemento: 'cTribNac\nsem permissão' }] },
    { erros: [{ codigo: 'E1234', descricao: 'Campo inválido', complemento: 'cTribNac\nsem permissão' }] },
    { ERRORS: { CODE: 'E1234', MESSAGE: 'Campo inválido', COMPLEMENT: 'cTribNac\nsem permissão' } }
  ]) assert.deepEqual(responseMessages(payload), ['E1234: Campo inválido — cTribNac sem permissão']);
  assert.deepEqual(responseMessages({ erros: [{ Codigo: 'E1234' }] }), ['E1234']);
  assert.deepEqual(responseMessages({ mensagem: 'Repetido', erros: ['Repetido'] }), ['Repetido']);
  assert.deepEqual(responseMessages({ erros: [{ token: 'NAO-RETORNAR' }], xml: 'NAO-RETORNAR' }), []);
});

test('rejeição mostra a causa técnica em vez da mensagem genérica', async () => {
  await assert.rejects(postDps('<DPS/>', {
    config: { baseUrl: 'https://example.test' },
    request: async () => ({ statusCode: 400, body: Buffer.from(JSON.stringify({
      Erros: [{ Codigo: 'E1234', Descricao: 'Dado recusado', Complemento: 'Detalhe específico' }]
    })) })
  }), error => {
    assert.equal(error.message, 'E1234: Dado recusado — Detalhe específico');
    assert.equal(error.upstreamStatus, 400);
    assert.equal(error.statusCode, 422);
    assert.equal(error.receivedResponse, true);
    assert.notEqual(error.ambiguousNfseState, true);
    return true;
  });
});

test('retorno sem descrição inclui HTTP e retorno incerto nunca libera reemissão', async () => {
  for (const [statusCode, body, ambiguous] of [
    [400, '{}', false], [500, '{}', true], [201, 'invalid-json', true], [503, 'invalid-json', true]
  ]) await assert.rejects(postDps('<DPS/>', {
    config: { baseUrl: 'https://example.test' }, request: async () => ({ statusCode, body: Buffer.from(body) })
  }), error => {
    assert.equal(error.ambiguousNfseState === true, ambiguous);
    assert.equal(error.upstreamStatus, statusCode);
    if (body === '{}') assert.match(error.message, new RegExp(`HTTP ${statusCode}`));
    return true;
  });
});

let certificate;
const material = () => {
  if (certificate) return certificate;
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = '01';
  cert.validity.notBefore = new Date('2026-01-01T00:00:00Z');
  cert.validity.notAfter = new Date('2027-01-01T00:00:00Z');
  cert.setSubject([{ name: 'commonName', value: 'Teste' }]);
  cert.setIssuer([{ name: 'commonName', value: 'Teste' }]);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  certificate = { privateKeyPem: forge.pki.privateKeyToPem(keys.privateKey), certificatePem: forge.pki.certificateToPem(cert) };
  return certificate;
};

const dependencies = () => ({
  getSefinClock: async () => new Date('2026-12-10T12:00:00Z'),
  config: { environment: 'production', environmentType: '1', certificateMode: 'a1',
    series: '81001', initialNumber: 0, applicationVersion: 'TWT_TEST', ...material() },
  requestExactInvoice: async () => ({ invoice: { fatura: 12104, cnpj_cliente: '07843144000159',
    status: '0', valor: '726.15', emissao: '2026-12-10' } }),
  findDoccobForInvoice: async () => ({ invoice: { issuerCnpj: '09123137000108' } }),
  fetchCompany: async () => ({ cnpj: '07843144000159', razao: 'Pagador teste', codigo_ibge: '4115200',
    cep: '87065590', endereco: 'Rua teste', numero: '1', bairro: 'Centro' }),
  reserveDpsNumber: async () => 400, now: new Date('2026-12-10T12:00:00Z')
});

test('A1 preserva rejeição e permite consultar detalhes sem novo POST fiscal', async () => {
  let record = null;
  let posts = 0;
  const deps = { ...dependencies(), getNfseRecord: async () => record,
    claimNfse: async (_id, value) => { record = value; return true; },
    saveNfseRecord: async (_id, value) => { record = value; },
    releaseNfseClaim: async () => assert.fail('Não deve apagar os detalhes da rejeição'),
    postDps: async () => {
      posts += 1;
      throw Object.assign(new Error('E1234: Dado recusado'), { statusCode: 422,
        upstreamStatus: 400, upstreamMessages: ['E1234: Dado recusado'], receivedResponse: true });
    }
  };
  await assert.rejects(issueInvoiceNfse('12104', deps), /E1234/);
  assert.equal(record.state, 'failed');
  assert.match(record.dpsId, /^DPS/);
  assert.equal(record.dpsNumber, 400);
  for (const result of [await getInvoiceNfseStatus('12104', deps), await previewInvoiceNfse('12104', deps)]) {
    assert.equal(result.status, 'failed');
    assert.equal(result.message, 'E1234: Dado recusado');
    assert.deepEqual(result.details, ['E1234: Dado recusado']);
    assert.equal(result.upstreamStatus, 400);
    assert.doesNotMatch(JSON.stringify(result), /BEGIN PRIVATE|<DPS|Base64/);
  }
  assert.equal(posts, 1);
});

test('A1 mantém transmissão incerta em revisão em vez de rejeição definitiva', async () => {
  let record = null;
  await assert.rejects(issueInvoiceNfse('12104', { ...dependencies(), getNfseRecord: async () => record,
    claimNfse: async (_id, value) => { record = value; return true; },
    saveNfseRecord: async (_id, value) => { record = value; },
    releaseNfseClaim: async () => assert.fail('Não deve liberar transmissão incerta'),
    postDps: async () => { throw Object.assign(new Error('Timeout'), { ambiguousNfseState: true }); }
  }), /Timeout/);
  assert.equal(record.state, 'review');
});

test('comparação real do E0008 fica disponível no status autenticado sem reenviar DPS', async () => {
  let record = null;
  let posts = 0;
  const deps = { ...dependencies(), getNfseRecord: async () => record,
    claimNfse: async (_id, value) => { record = value; return true; },
    saveNfseRecord: async (_id, value) => { record = value; },
    postDps: async xml => postDps(xml, { config: { baseUrl: 'https://example.test' }, request: async () => {
      posts += 1;
      return { statusCode: 400, headers: { date: 'Thu, 10 Dec 2026 12:00:01 GMT' },
        body: Buffer.from(JSON.stringify({ dataHoraProcessamento: '2026-12-10T08:57:00-03:00',
          erros: [{ codigo: 'E0008', descricao: 'Emissão posterior' }] })) };
    } })
  };
  await assert.rejects(issueInvoiceNfse('12104', deps), /E0008/);
  assert.equal(record.state, 'failed');
  assert.equal(record.competence, '2026-12-10');
  const result = await getInvoiceNfseStatus('12104', deps);
  assert.equal(result.timing.dpsIssuedAt, '2026-12-10T08:58:00-03:00');
  assert.equal(result.timing.processingAt, '2026-12-10T08:57:00-03:00');
  assert.equal(result.timing.emissionAheadOfProcessingMs, 60000);
  assert.equal(posts, 1);
});

test('falha na leitura do relógio não reserva, não envia e preserva rejeição anterior', async () => {
  const previous = { state: 'failed', lastError: 'E0008' };
  const deps = { ...dependencies(), getNfseRecord: async () => previous,
    getSefinClock: async () => { throw Object.assign(new Error('Relógio indisponível'), { statusCode: 503 }); },
    releaseNfseClaim: async () => assert.fail('Não apagar rejeição'),
    claimNfse: async () => assert.fail('Não adquirir novo lock'),
    reserveDpsNumber: async () => assert.fail('Não reservar número'),
    postDps: async () => assert.fail('Não transmitir')
  };
  await assert.rejects(issueInvoiceNfse('12104', deps), /Relógio indisponível/);
  assert.equal(previous.lastError, 'E0008');
});

test('relógio não participa da reutilização de nota emitida ou liberação de resultado incerto', async () => {
  for (const state of ['issued', 'processing', 'review']) {
    const deps = { ...dependencies(), getNfseRecord: async () => ({ state, invoiceId: '12104',
      dpsId: 'DPS_EXISTENTE', competence: '2026-12-10' }),
      getSefinClock: async () => assert.fail('Não consultar relógio para nova emissão'),
      getDps: async () => null,
      releaseNfseClaim: async () => assert.fail('Não liberar nota existente'),
      claimNfse: async () => assert.fail('Não criar DPS'),
      postDps: async () => assert.fail('Não transmitir') };
    if (state === 'issued') assert.equal((await issueInvoiceNfse('12104', deps)).created, false);
    else await assert.rejects(issueInvoiceNfse('12104', deps), error => error.statusCode === 409);
  }
});
