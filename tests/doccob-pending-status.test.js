const test = require('node:test');
const assert = require('node:assert/strict');
const { resolveDoccobPendingStatus, withLocatedDoccob } = require('../server/faturamento/doccob-pending-status');
const { invoiceControl, buildUnifiedIssues, enrichInvoicesWithControl } = require('../server/faturamento/invoice-control');

const pending = { invoiceId: '123', clientCnpj: '12345678901', reason: 'doccob',
  message: 'Aguardando DOCCOB', attempts: 4, firstSeenAt: '2026-12-11T12:00:00Z' };
const doccob = { invoice: { id: '123', clientCnpj: '12345678901' } };

test('DOCCOB exato elimina apenas o alerta atual, sem alterar fila persistida nem estado de envio', async () => {
  const [current] = await resolveDoccobPendingStatus([pending], { findDoccob: async () => doccob });
  assert.equal(current.reason, 'queued');
  assert.equal(current.attempts, 4);
  assert.equal(current.firstSeenAt, pending.firstSeenAt);
  assert.equal(pending.reason, 'doccob');
  assert.deepEqual(buildUnifiedIssues({ pending: [current] }), []);
  const control = invoiceControl({ id: '123' }, { pending: current });
  assert.equal(control.documents.code, 'doccob_located');
  assert.equal(control.collection.code, 'not_sent');
});

test('documento ausente, erro, fatura ou documento divergente mantêm pendência', async () => {
  for (const value of [null, { invoice: { id: '999', clientCnpj: pending.clientCnpj } },
    { invoice: { id: '123', clientCnpj: '99999999999' } }]) {
    const [current] = await resolveDoccobPendingStatus([pending], { findDoccob: async () => value });
    assert.equal(current, pending);
  }
  const [failed] = await resolveDoccobPendingStatus([pending], {
    findDoccob: async () => { throw new Error('R2 indisponível'); } });
  assert.equal(failed, pending);
});

test('não esconde falhas de DACTE, contatos ou envio ao localizar DOCCOB', () => {
  for (const reason of ['processing_error', 'contacts', 'queued']) {
    const record = { ...pending, reason };
    assert.equal(withLocatedDoccob(record, doccob), record);
  }
});

test('lista usa confirmação do DOCCOB e consulta apenas pendências das faturas exibidas', async () => {
  const lookups = [];
  const [invoice] = await enrichInvoicesWithControl([{ id: '123', clientDocument: pending.clientCnpj }], {
    listPending: async () => [pending, { ...pending, invoiceId: '999' }],
    listLogs: async () => [], getBankSlipRecords: async () => new Map(), listCategories: async () => [],
    findDoccobForInvoice: async input => { lookups.push(input.invoiceId); return doccob; }
  });
  assert.deepEqual(lookups, ['123']);
  assert.equal(invoice.control.documents.code, 'doccob_located');
  assert.equal(invoice.control.collection.code, 'not_sent');
});
