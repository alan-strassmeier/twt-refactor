'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { timeoutMessage, alertMessage, alertParameters, missingForStage,
  createTimeoutMonitor } = require('../server/whatsapp/conversation-timeout');
const { saveAttempt, finishAttempt, expireAttempts } = require('../services/whatsapp-baixa/conversation-timeout-store');
const { createWorker } = require('../services/whatsapp-baixa/worker');
const meta = require('../server/whatsapp/meta');

const snapshot = { attempt_id: 'attempt-test', phone: '5551999990000', driver_name: 'Motorista Teste',
  stage: 'awaiting_receiver', started_at: '2026-12-29T13:00:00Z',
  closed_at: '2026-12-29T13:15:00Z' };

const withDryRun = async (value, action) => {
  const old = process.env.WHATSAPP_DRY_RUN;
  process.env.WHATSAPP_DRY_RUN = value;
  try { await action(); } finally {
    if (old === undefined) delete process.env.WHATSAPP_DRY_RUN;
    else process.env.WHATSAPP_DRY_RUN = old;
  }
};

const fixture = () => {
  const items = ['user', 'alert'].map((kind, i) => ({ id: i + 1, attempts: 1, kind,
    recipient: kind === 'user' ? snapshot.phone : '5551993162358', snapshot, status: 'pending' }));
  const events = [];
  return {
    items, events,
    store: {
      expireAttempts: async phone => events.push(['expire', phone]),
      claimNotification: async () => {
        const item = items.find(item => item.status === 'pending');
        if (!item) return null;
        item.status = 'sending';
        return item;
      },
      settleNotification: async (id, status) => {
        const item = items.find(item => item.id === id);
        // Uma retentativa só ficará disponível no próximo ciclo.
        item.status = status === 'pending' ? 'retry' : status;
        events.push(['settled', id, status]);
      }
    }
  };
};

test('timeout explica a etapa que faltou e orienta reiniciar por mensagem', () => {
  for (const stage of ['menu', 'awaiting_delivery_confirmation', 'awaiting_delivery_time',
    'awaiting_photo', 'awaiting_receiver', 'awaiting_registration']) {
    const text = timeoutMessage({ ...snapshot, stage });
    assert.ok(text.includes(missingForStage(stage)));
    assert.match(text, /15 minutos/);
    assert.match(text, /nova mensagem/);
    assert.match(text, /não foi confirmada/);
  }
  assert.match(missingForStage('awaiting_registration'), /confirmação da Brudam/);
  assert.doesNotMatch(missingForStage('awaiting_registration'), /formulário/);
});

test('alerta contém nome, telefone, início e horário de timeout', () => {
  const message = alertMessage(snapshot);
  assert.match(message, /Motorista Teste/);
  assert.match(message, /\+5551999990000/);
  assert.match(message, /Início:/);
  assert.match(message, /Timeout:/);
  assert.equal(alertParameters(snapshot).length, 5);
});

test('avisa usuário e contato interno uma só vez sem chamar baixa', async () => withDryRun('false', async () => {
  const f = fixture();
  const sent = [];
  const monitor = createTimeoutMonitor({ store: f.store,
    sendText: async (phone, message) => { sent.push({ phone, message }); return { accepted: true }; },
    env: { WHATSAPP_SEND_REPLIES: 'true' } });
  await monitor();
  await monitor();
  assert.equal(sent.length, 2);
  assert.equal(sent[0].phone, snapshot.phone);
  assert.equal(sent[1].phone, '5551993162358');
  assert.equal(f.items.every(item => item.status === 'sent'), true);
}));

test('erro em um destinatário não repete aviso aceito pelo outro', async () => withDryRun('false', async () => {
  const f = fixture();
  const calls = [];
  const monitor = createTimeoutMonitor({ store: f.store, env: {}, sendText: async phone => {
    calls.push(phone);
    if (phone === '5551993162358') throw Object.assign(new Error('limite'),
      { statusCode: 429, deliveryAccepted: false });
    return { accepted: true };
  } });
  await monitor();
  assert.equal(f.items[0].status, 'sent');
  assert.equal(f.items[1].status, 'retry');
  f.items[1].status = 'pending';
  f.items[1].attempts = 2;
  await monitor();
  assert.equal(calls.filter(phone => phone === snapshot.phone).length, 1);
}));

test('resultado incerto não reenvia automaticamente e rejeição definitiva fica registrada', async () => withDryRun('false', async () => {
  for (const error of [new Error('timeout'), Object.assign(new Error('rejeitado'),
    { statusCode: 400, deliveryAccepted: false })]) {
    const f = fixture();
    const monitor = createTimeoutMonitor({ store: f.store, env: {}, sendText: async () => { throw error; } });
    await monitor();
    assert.ok(f.items.every(item => item.status === (error.deliveryAccepted === false ? 'failed' : 'uncertain')));
    await monitor();
    assert.equal(f.events.filter(event => event[0] === 'settled').length, 2);
  }
}));

test('alerta suporta template com cinco parâmetros sem alterar aviso do usuário', async () => withDryRun('false', async () => {
  const f = fixture();
  const sent = [];
  await createTimeoutMonitor({ store: f.store,
    env: { WHATSAPP_TIMEOUT_ALERT_TEMPLATE: 'alerta_teste' },
    sendText: async phone => { sent.push(['text', phone]); return { accepted: true }; },
    sendTemplate: async (phone, template) => { sent.push(['template', phone, template]); return { accepted: true }; }
  })();
  assert.equal(sent[0][0], 'text');
  assert.equal(sent[1][0], 'template');
  assert.equal(sent[1][2].name, 'alerta_teste');
  assert.equal(sent[1][2].parameters.length, 5);
}));

test('simulação e respostas desabilitadas não expiram nem disparam mensagens', async () => {
  const store = { expireAttempts: async () => assert.fail('Não pode expirar em simulação') };
  await withDryRun('true', async () => createTimeoutMonitor({ store, env: {},
    sendText: async () => assert.fail('Sem envio') })());
  await withDryRun('false', async () => createTimeoutMonitor({ store,
    env: { WHATSAPP_SEND_REPLIES: 'false' }, sendText: async () => assert.fail('Sem envio') })());
});

test('Meta monta template aprovado e distingue resposta recusada de envio aceito, sem rede real', async () => {
  const oldFetch = global.fetch;
  const names = ['WHATSAPP_DRY_RUN', 'WHATSAPP_SEND_REPLIES', 'WHATSAPP_ACCESS_TOKEN', 'WHATSAPP_PHONE_NUMBER_ID'];
  const old = names.map(name => process.env[name]);
  const requests = [];
  Object.assign(process.env, { WHATSAPP_DRY_RUN: 'false', WHATSAPP_SEND_REPLIES: 'true',
    WHATSAPP_ACCESS_TOKEN: 'token-sintetico', WHATSAPP_PHONE_NUMBER_ID: '123' });
  try {
    global.fetch = async (url, options) => {
      requests.push(JSON.parse(options.body));
      return { ok: true };
    };
    assert.deepEqual(await meta.sendTemplate(snapshot.phone, { name: 'alerta_teste',
      parameters: alertParameters(snapshot) }), { accepted: true });
    assert.equal(requests[0].type, 'template');
    assert.equal(requests[0].template.components[0].parameters.length, 5);
    global.fetch = async () => ({ ok: false, status: 429, text: async () => 'limite sintético' });
    await assert.rejects(meta.sendText(snapshot.phone, 'teste'), error =>
      error.statusCode === 429 && error.deliveryAccepted === false);
  } finally {
    global.fetch = oldFetch;
    names.forEach((name, i) => {
      if (old[i] === undefined) delete process.env[name]; else process.env[name] = old[i];
    });
  }
});

test('worker verifica timeout mesmo sem webhook, com intervalo e prioridade para mensagem recebida', async () => {
  let time = 100;
  const events = [];
  const queue = { claimNext: async () => { events.push('queue'); return null; } };
  const worker = createWorker({ queue, processWebhook: async () => {}, now: () => time,
    processTimeouts: async () => events.push('timeouts') });
  await worker.runOnce();
  await worker.runOnce();
  assert.deepEqual(events, ['queue', 'timeouts', 'queue']);
  time += 30000;
  await worker.runOnce();
  assert.equal(events.filter(event => event === 'timeouts').length, 2);
});

test('erro no monitor não impede processamento da fila', async () => {
  const worker = createWorker({ queue: { claimNext: async () => null },
    processWebhook: async () => {}, processTimeouts: async () => { throw new Error('falha sintética'); } });
  assert.equal(await worker.runOnce(), false);
});

test('store preserva início em atividade, fecha tentativa e expira com outbox atômico', async () => {
  const queries = [];
  const client = { query: async (sql, args) => { queries.push({ sql, args }); return { rows: [] }; } };
  await saveAttempt(client, snapshot.phone, 'awaiting_photo', { driverName: 'Motorista Teste' });
  assert.match(queries[0].sql, /conversation_attempts\.started_at ELSE EXCLUDED\.started_at/);
  assert.equal(queries[0].args[2], 'Motorista Teste');
  await finishAttempt(client, snapshot.phone);
  assert.match(queries[1].sql, /closed_at = now\(\)/);
  await expireAttempts('5551993162358', client);
  const sql = queries[2].sql;
  assert.match(sql, /closed_at IS NULL AND a\.expires_at <= now\(\)/);
  assert.match(sql, /FOR UPDATE SKIP LOCKED/);
  assert.match(sql, /status IN \('pending', 'processing'\)/);
  assert.match(sql, /INSERT INTO whatsapp_baixa\.timeout_notifications/);
  assert.match(sql, /ON CONFLICT \(attempt_id, kind\) DO NOTHING/);
  assert.match(sql, /whatsapp:delivered:minuta:/);
  assert.deepEqual(queries[2].args, ['5551993162358', null]);
});

test('migração e serviço mantêm acompanhamento durável independente do TTL da conversa', () => {
  const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
  const migration = read('services/whatsapp-baixa/migrations/003_conversation_timeouts.sql');
  assert.match(migration, /UNIQUE \(attempt_id, kind\)/);
  assert.match(migration, /CREATE TABLE whatsapp_baixa\.conversation_attempts/);
  const state = read('services/whatsapp-baixa/postgres-state-store.js');
  assert.match(state, /timeoutStore\.finishAttempt\(client, phone\)/);
  assert.match(state, /timeoutStore\.saveAttempt/);
  const index = read('services/whatsapp-baixa/index.js');
  assert.match(index, /processTimeouts: createTimeoutMonitor/);
});
