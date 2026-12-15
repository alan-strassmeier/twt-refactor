const test = require('node:test');
const assert = require('node:assert/strict');
const { postDps, getSefinClock } = require('../server/faturamento/nfse-client');
const { cleanTiming } = require('../server/faturamento/nfse-timing');
const { safeDpsIssuedAt } = require('../server/faturamento/nfse-issued-at');
const config = { baseUrl: 'https://example.test' };
const xml = '<DPS><dhEmi>2026-12-15T18:00:00-03:00</dhEmi><token>secret</token></DPS>';

test('E0008 registra o dhEmi realmente transmitido e compara instantes com fusos diferentes', async () => {
  let posts = 0;
  await assert.rejects(postDps(xml, { config, request: async ({ body, method }) => {
    posts += 1;
    assert.equal(method, 'POST');
    assert.ok(JSON.parse(body).dpsXmlGZipB64);
    return { statusCode: 400, headers: { date: 'Tue, 15 Dec 2026 21:00:03 GMT' },
      body: Buffer.from(JSON.stringify({ DataHoraProcessamento: '2026-12-15T17:59:59-03:00',
        Erros: [{ Codigo: 'E0008', Descricao: 'Emissão posterior' }], token: 'secret' })) };
  } }), error => {
    assert.equal(error.timing.dpsIssuedAt, '2026-12-15T18:00:00-03:00');
    assert.equal(error.timing.processingAt, '2026-12-15T17:59:59-03:00');
    assert.equal(error.timing.sefinHttpDate, '2026-12-15T21:00:03.000Z');
    assert.equal(error.timing.emissionAheadOfProcessingMs, 1000);
    assert.equal(error.receivedResponse, true);
    assert.notEqual(error.ambiguousNfseState, true);
    assert.doesNotMatch(JSON.stringify(error.timing), /secret|<DPS/);
    return true;
  });
  assert.equal(posts, 1); // No automatic fiscal retry, even for E0008.
});

test('não confunde Date HTTP com horário de processamento ausente', async () => {
  await assert.rejects(postDps(xml, { config, request: async () => ({ statusCode: 400,
    headers: { date: 'Tue, 15 Dec 2026 21:00:03 GMT' }, body: Buffer.from('{}') }) }), error => {
    assert.equal(error.timing.processingAt, undefined);
    assert.equal(error.timing.emissionAheadOfProcessingMs, undefined);
    assert.ok(error.timing.sefinHttpDate);
    return true;
  });
});

test('timeout conserva dhEmi e continua incerto, sem nova transmissão', async () => {
  await assert.rejects(postDps(xml, { config, request: async () => {
    throw Object.assign(new Error('timeout'), { ambiguousNfseState: true });
  } }), error => {
    assert.equal(error.ambiguousNfseState, true);
    assert.equal(error.timing.dpsIssuedAt, '2026-12-15T18:00:00-03:00');
    assert.equal(error.timing.processingAt, undefined);
    return true;
  });
});

test('consulta de relógio usa somente HEAD sem corpo fiscal, mesmo quando recebe 405', async () => {
  const reference = await getSefinClock({ config, request: async input => {
    assert.equal(input.url, 'https://example.test/nfse');
    assert.equal(input.method, 'HEAD');
    assert.equal(input.body, undefined);
    assert.equal(input.config.requestTimeoutMs, 5000);
    return { statusCode: 405, headers: { date: 'Tue, 15 Dec 2026 21:00:00 GMT' } };
  } });
  assert.equal(reference.toISOString(), '2026-12-15T21:00:00.000Z');
  assert.equal(safeDpsIssuedAt('2026-12-15', new Date('2026-12-15T22:00:00Z'), reference).toISOString(),
    '2026-12-15T20:58:00.000Z');
  // Remote clock ahead cannot advance dhEmi.
  assert.equal(safeDpsIssuedAt('2026-12-15', new Date('2026-12-15T20:00:00Z'), reference).toISOString(),
    '2026-12-15T19:58:00.000Z');
});

test('referência indisponível, cacheada ou resposta de falha bloqueia nova emissão', async () => {
  for (const response of [
    { statusCode: 200, headers: {} },
    { statusCode: 200, headers: { date: 'invalid' } },
    { statusCode: 200, headers: { date: 'Tue, 15 Dec 2026 21:00:00 GMT', age: '100' } },
    { statusCode: 503, headers: { date: 'Tue, 15 Dec 2026 21:00:00 GMT' } }
  ]) await assert.rejects(getSefinClock({ config, request: async () => response }),
    error => error.statusCode === 503 && /Nenhuma DPS/.test(error.message));
  await assert.rejects(getSefinClock({ config, request: async () => { throw new Error('network'); } }),
    error => error.statusCode === 503 && /Nenhuma DPS/.test(error.message));
});

test('metadados temporais não aceitam corpos, segredos ou horários sem fuso', () => {
  assert.deepEqual(cleanTiming({ xml, certificate: 'private', processingAt: '2026-12-15T18:00:00',
    dpsIssuedAt: 'secret', emissionAheadOfProcessingMs: 100 }), {});
  assert.equal(cleanTiming({ dpsIssuedAt: '2026-12-15T18:00:00-03:00',
    processingAt: '2026-12-15T21:00:00Z' }).emissionAheadOfProcessingMs, 0);
});
