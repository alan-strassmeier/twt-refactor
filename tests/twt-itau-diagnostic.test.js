const test = require('node:test');
const assert = require('node:assert/strict');
const { diagnoseTwtItau } = require('../server/faturamento/twt-itau-diagnostic');
const handler = require('../api/faturamento/cobranca');
const { createSessionToken, COOKIE_NAME } = require('../server/faturamento/auth');

const config = { beneficiaryId: '488000985017', wallet: '109', stage: 'validacao',
  apiBaseUrl: 'https://api.gateway.itau.com.br/cash_management/v2',
  clientSecret: 'SEGREDO-DE-TESTE', key: 'CHAVE-DE-TESTE' };
const dependencies = () => ({ env: { BRUDAM_TWT_ITAU_BANK_ACCOUNT_ID: '10' },
  now: new Date('2026-12-02T12:00:00Z'),
  getConfig: (issuer) => { assert.equal(issuer, '09123137000108'); return config; } });

test('autenticação usa perfil TWT e nunca retorna o token ou segredos', async () => {
  let requests = 0;
  const result = await diagnoseTwtItau({}, { ...dependencies(), requestAccessToken: async (selected) => {
    requests += 1;
    assert.equal(selected, config);
    return { token: 'TOKEN-SENSIVEL', expiresIn: 300 };
  } });
  assert.equal(requests, 1);
  assert.equal(result.ok, true);
  assert.equal(result.readOnly, true);
  assert.equal(result.configuration.brudamAccountConfigured, true);
  assert.doesNotMatch(JSON.stringify(result), /TOKEN-SENSIVEL|SEGREDO-DE-TESTE|CHAVE-DE-TESTE|488000985017/);
});

test('listagem realiza somente GET na Cash Management e expõe apenas contagem', async () => {
  const result = await diagnoseTwtItau({ step: 'list' }, { ...dependencies(), request: async (input) => {
    assert.equal(input.method, 'GET');
    assert.equal(input.config, config);
    assert.equal(input.apiBaseUrl, config.apiBaseUrl);
    const query = new URL(input.path, config.apiBaseUrl + '/');
    assert.equal(query.searchParams.get('id_beneficiario'), config.beneficiaryId);
    assert.equal(query.searchParams.get('codigo_carteira'), '109');
    assert.equal(query.searchParams.get('data_inclusao'), '2026-12-02');
    assert.equal(query.searchParams.get('view'), 'basic');
    return { statusCode: 200, body: Buffer.from(JSON.stringify({ data: [{ pagador: 'DADO-SENSIVEL' }] })) };
  } });
  assert.equal(result.records, 1);
  assert.equal(result.ok, true);
  assert.doesNotMatch(JSON.stringify(result), /DADO-SENSIVEL/);
});

test('falhas de configuração e de banco não expõem mensagens brutas', async () => {
  const missing = await diagnoseTwtItau({}, { env: {} });
  assert.equal(missing.reason, 'invalid_configuration');
  for (const status of [401, 403, 429]) {
    const result = await diagnoseTwtItau({ step: 'list' }, { ...dependencies(), request: async () => {
      throw Object.assign(new Error('SEGREDO-DE-TESTE'), { upstreamStatus: status });
    } });
    assert.equal(result.ok, false);
    assert.equal(result.upstreamStatus, status);
    assert.doesNotMatch(JSON.stringify(result), /SEGREDO-DE-TESTE/);
  }
});

test('ausência de amostra TWT não dispara consulta com um boleto da DSL', async () => {
  const result = await diagnoseTwtItau({ step: 'detail' }, { ...dependencies(),
    listBankSlipRecords: async () => [{ state: 'ready', bank: 'itau', issuerCnpj: '97434690000129',
      beneficiaryId: config.beneficiaryId, wallet: '109', ourNumber: '123' }],
    queryItauBankSlipDetail: async () => { throw new Error('Não deveria consultar'); }
  });
  assert.equal(result.reason, 'no_registered_sample');
});

test('detalhe consulta apenas amostra TWT compatível e não retorna dados de pagamento', async () => {
  let queried = false;
  const result = await diagnoseTwtItau({ step: 'detail', invoiceId: '123' }, { ...dependencies(),
    getBankSlipRecord: async (id) => ({ invoiceId: id, issuerCnpj: '09123137000108',
      state: 'ready', bank: 'itau', beneficiaryId: config.beneficiaryId, wallet: '109', ourNumber: '123' }),
    queryItauBankSlipDetail: async (_criteria, options) => {
      queried = true;
      assert.equal(options.config, config);
      return { upstreamStatus: 200, data: [{ dado_boleto: { pagamentos_cobranca: [{ valor: 'SENSIVEL' }] } }] };
    }
  });
  assert.equal(queried, true);
  assert.equal(result.ok, true);
  assert.doesNotMatch(JSON.stringify(result), /SENSIVEL|pagamentos_cobranca|123/);
});

const response = () => ({ headers: {}, setHeader(key, value) { this.headers[key.toLowerCase()] = value; },
  end(body) { this.body = JSON.parse(body); } });

test('rota exige login e rejeita métodos de escrita', async () => {
  const unauthenticated = response();
  const url = '/api/faturamento/cobranca?route=twt-itau-diagnostic';
  await handler({ method: 'GET', url, headers: { host: 'example.test' } }, unauthenticated);
  assert.equal(unauthenticated.statusCode, 401);
  assert.equal(unauthenticated.headers['cache-control'], 'no-store, max-age=0');
  const oldSecret = process.env.FATURAMENTO_SESSION_SECRET;
  const oldPassword = process.env.FATURAMENTO_ADMIN_PASSWORD;
  try {
    process.env.FATURAMENTO_SESSION_SECRET = 's'.repeat(32);
    process.env.FATURAMENTO_ADMIN_PASSWORD = 'password-for-testing';
    const headers = { host: 'example.test', cookie: `${COOKIE_NAME}=${createSessionToken()}` };
    const write = response();
    await handler({ method: 'POST', url, headers }, write);
    assert.equal(write.statusCode, 405);
    const invalid = response();
    await handler({ method: 'GET', url: url + '&step=emitir', headers }, invalid);
    assert.equal(invalid.statusCode, 422);
  } finally {
    if (oldSecret === undefined) delete process.env.FATURAMENTO_SESSION_SECRET;
    else process.env.FATURAMENTO_SESSION_SECRET = oldSecret;
    if (oldPassword === undefined) delete process.env.FATURAMENTO_ADMIN_PASSWORD;
    else process.env.FATURAMENTO_ADMIN_PASSWORD = oldPassword;
  }
});
