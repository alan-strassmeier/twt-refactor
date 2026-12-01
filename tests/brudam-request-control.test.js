const test = require('node:test');
const assert = require('node:assert/strict');
const { createRequestPacer, singleFlight } = require('../server/faturamento/brudam-request-control');
const { execFileSync } = require('node:child_process');
const path = require('node:path');

test('espaça chamadas concorrentes sem ultrapassar três inícios por segundo', async () => {
  const delays = [];
  const pace = createRequestPacer({ now: () => 1000, wait: async (ms) => { delays.push(ms); } });
  await Promise.all(Array.from({ length: 4 }, () => pace()));
  assert.deepEqual(delays, [400, 800, 1200]);
});

test('login simultâneo compartilha uma promessa e libera nova tentativa após falha', async () => {
  let calls = 0;
  const login = singleFlight(async () => { calls += 1; return 'token'; });
  assert.deepEqual(await Promise.all([login(), login(), login()]), ['token', 'token', 'token']);
  assert.equal(calls, 1);
  const failing = singleFlight(async () => { calls += 1; throw new Error('limite'); });
  await Promise.allSettled([failing(), failing()]);
  assert.equal(calls, 2);
  await assert.rejects(failing(), /limite/);
  assert.equal(calls, 3);
});

test('integração Brudam faz um login para três consultas simultâneas e preserva HTTP 429', () => {
  execFileSync(process.execPath, ['-e', `
    const assert = require('node:assert/strict');
    process.env.BRUDAM_API_USER = 'a'.repeat(32);
    process.env.BRUDAM_API_PASSWORD = 'b'.repeat(64);
    let logins = 0;
    global.fetch = async (url) => {
      const auth = url.endsWith('/acesso/auth/login');
      if (auth) logins += 1;
      return { ok: true, status: 200, headers: { get: () => 'application/json' },
        json: async () => auth ? { data: { access_key: 'token' } } : { status: 1, data: [] } };
    };
    const api = require('./server/faturamento/brudam');
    (async () => {
      await Promise.all([api.authenticatedGet('/a'), api.authenticatedGet('/b'), api.authenticatedGet('/c')]);
      assert.equal(logins, 1);
      global.fetch = async (url) => ({ ok: false, status: url.endsWith('/acesso/auth/login') ? 429 : 401,
        headers: { get: () => 'application/json' },
        json: async () => ({ message: 'Limite de requisições excedido.' }) });
      await assert.rejects(api.authenticatedGet('/d'), (error) => error.statusCode === 429);
    })().catch((error) => { console.error(error); process.exitCode = 1; });
  `], { cwd: path.resolve(__dirname, '..'), timeout: 10000 });
});
