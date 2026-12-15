const test = require('node:test');
const assert = require('node:assert/strict');
const { collectionState, invoiceControl, buildInvoiceTimeline, enrichInvoicesWithControl } =
  require('../server/faturamento/invoice-control');

const log = (status, email, minute, extra = {}) => ({ status, email,
  createdAt: `2026-12-15T22:${String(minute).padStart(2, '0')}:00Z`, ...extra });

test('falhas fiscais antigas não prevalecem sobre entregas posteriores aos destinatários', () => {
  const logs = [log('error', undefined, 0, { message: 'E0008' }),
    log('submitted', 'a@example.com', 1), log('delivered', 'a@example.com', 2),
    log('submitted', 'b@example.com', 1), log('delivered', 'b@example.com', 3)];
  for (const order of [logs, [...logs].reverse()]) {
    assert.equal(collectionState(order).code, 'delivered');
    assert.equal(invoiceControl({ id: '12122' }, { logs: order }).collection.label, 'Entregue');
  }
  assert.equal(logs.length, 5);
  assert.equal(logs[0].status, 'error');
  assert.equal(buildInvoiceTimeline({ invoice: { id: '12122' }, logs })
    .filter(item => item.title === 'Cobrança: Falha no envio').length, 1);
});

test('reenvio entregue supera falha antiga do mesmo e-mail e normaliza destinatário', () => {
  assert.equal(collectionState([log('hard_bounce', ' A@Example.com ', 0),
    log('submitted', 'a@example.com', 1), log('delivered', 'a@example.com', 2)]).code, 'delivered');
});

test('SMTP aceito ainda não significa entregue, mesmo após falha antiga', () => {
  assert.equal(collectionState([log('error', undefined, 0),
    log('accepted', 'a@example.com', 1)]).code, 'sent');
});

test('falha posterior à entrega continua visível', () => {
  assert.equal(collectionState([log('delivered', 'a@example.com', 1),
    log('hard_bounce', 'a@example.com', 2)]).code, 'failed');
  assert.equal(collectionState([log('delivered', 'a@example.com', 1),
    log('error', undefined, 2)]).code, 'partial');
});

test('não esconde falha ou envio pendente de outro destinatário', () => {
  for (const status of ['hard_bounce', 'soft_bounce', 'review', 'submitted']) {
    assert.equal(collectionState([log(status, 'b@example.com', 1),
      log('delivered', 'a@example.com', 2)]).code, 'partial');
  }
});

test('encerrar ocorrência não confirma entrega', () => {
  assert.equal(collectionState([log('error', 'a@example.com', 1),
    log('resolved', 'a@example.com', 2)]).code, 'resolved');
  assert.equal(collectionState([log('resolved', undefined, 2)]).code, 'resolved');
});

test('mantém casos sem envio, sem contatos e referências sem e-mail', () => {
  assert.equal(collectionState([]).code, 'not_sent');
  assert.equal(collectionState([log('waiting_contacts', undefined, 1)]).code, 'no_contacts');
  assert.equal(collectionState([log('submitted', undefined, 1, { clientReference: 'ref' }),
    log('delivered', undefined, 2, { clientReference: 'ref' })]).code, 'delivered');
});

test('empate temporal não oculta falha e entrada não é reordenada', () => {
  const logs = [log('delivered', 'a@example.com', 1), log('error', 'a@example.com', 1)];
  assert.equal(collectionState(logs).code, 'failed');
  assert.equal(collectionState([...logs].reverse()).code, 'failed');
  assert.equal(logs[0].status, 'delivered');
});

test('listagem enriquecida e visão detalhada usam o mesmo resumo corrigido', async () => {
  const invoice = { id: '12123' };
  const logs = [log('error', undefined, 1, { invoiceId: '12123' }),
    log('delivered', 'a@example.com', 2, { invoiceId: '12123' })];
  const [enriched] = await enrichInvoicesWithControl([invoice], {
    listPending: async () => [], listLogs: async () => logs,
    getBankSlipRecords: async () => new Map(), listCategories: async () => []
  });
  assert.equal(enriched.control.collection.code, 'delivered');
  assert.deepEqual(enriched.control.collection, invoiceControl(invoice, { logs }).collection);
});
