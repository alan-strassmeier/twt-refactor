const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { createSessionToken, COOKIE_NAME } = require('../server/faturamento/auth');
const banking = require('../server/faturamento/boleto');

const response = () => ({ headers: {}, setHeader(key, value) { this.headers[key.toLowerCase()] = value; },
  end(body) { this.body = JSON.parse(body); } });

test('ação de validação exige login e origem e não cai na geração comum', async () => {
  const apiPath = require.resolve('../api/faturamento/boleto');
  const cached = require.cache[apiPath];
  const previousValidate = banking.validateTwtItauInvoice;
  const previousGenerate = banking.generateInvoiceBankSlip;
  const previousSecret = process.env.FATURAMENTO_SESSION_SECRET;
  const previousPassword = process.env.FATURAMENTO_ADMIN_PASSWORD;
  const calls = [];
  try {
    process.env.FATURAMENTO_SESSION_SECRET = 's'.repeat(32);
    process.env.FATURAMENTO_ADMIN_PASSWORD = 'password-for-testing';
    banking.validateTwtItauInvoice = async (id) => {
      calls.push(['validate', id]);
      return { invoiceId: id, status: 'validated', created: false, registered: false };
    };
    banking.generateInvoiceBankSlip = async (id) => {
      calls.push(['generate', id]);
      return { invoiceId: id, status: 'ready', created: false };
    };
    delete require.cache[apiPath];
    const handler = require(apiPath);
    const headers = { host: 'example.test', origin: 'https://example.test',
      cookie: `${COOKIE_NAME}=${createSessionToken()}` };
    const body = { id: '12078', action: 'validate-twt-itau' };
    for (const [req, expected] of [
      [{ method: 'GET', headers }, 405],
      [{ method: 'POST', headers: { host: headers.host }, body }, 401],
      [{ method: 'POST', headers: { ...headers, origin: 'https://other.test' }, body }, 403],
      ...['validate', '', false, null].map((action) => [{ method: 'POST', headers,
        body: { ...body, action } }, 422])
    ]) {
      const res = response();
      await handler(req, res);
      assert.equal(res.statusCode, expected);
      assert.equal(calls.length, 0);
    }
    const validated = response();
    await handler({ method: 'POST', headers, body }, validated);
    assert.deepEqual(calls, [['validate', '12078']]);
    assert.equal(validated.statusCode, 200);
    assert.equal(validated.body.registered, false);
    assert.equal(validated.body.pdfUrl, undefined);
    const existingFlow = response();
    await handler({ method: 'POST', headers, body: { id: '12078' } }, existingFlow);
    assert.deepEqual(calls[1], ['generate', '12078']);
    assert.match(existingFlow.body.pdfUrl, /boleto-pdf/);
  } finally {
    banking.validateTwtItauInvoice = previousValidate;
    banking.generateInvoiceBankSlip = previousGenerate;
    if (cached) require.cache[apiPath] = cached;
    else delete require.cache[apiPath];
    if (previousSecret === undefined) delete process.env.FATURAMENTO_SESSION_SECRET;
    else process.env.FATURAMENTO_SESSION_SECRET = previousSecret;
    if (previousPassword === undefined) delete process.env.FATURAMENTO_ADMIN_PASSWORD;
    else process.env.FATURAMENTO_ADMIN_PASSWORD = previousPassword;
  }
});

test('modal distingue a simulação TWT da geração comum de boleto', () => {
  const html = readFileSync(require.resolve('../faturamento/index.html'), 'utf8');
  const app = readFileSync(require.resolve('../faturamento/app.js'), 'utf8');
  assert.match(html, /id="twtItauValidationChoice"[^>]*hidden/);
  assert.match(app, /action: 'validate-twt-itau'/);
  assert.match(app, /twtItauValidationChoice\.hidden = !options\.twtItauValidationEligible/);
});
