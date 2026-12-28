const test = require('node:test');
const assert = require('node:assert/strict');
const { billingSubject, billingText, billingHtml, jointBillingSubjectFor,
  jointBillingText, jointBillingHtml, sendBillingEmail, EVENT_TYPES } = require('../server/faturamento/cobranca-email');
const { savePreparedPackage, loadPreparedPackage } = require('../server/faturamento/cobranca-conjunta-cache');
const data = { invoice: { id: '99991', dueAt: '2026-12-01', total: 231 },
  client: { name: 'SPS White Martins', document: '12345678000190' },
  shipments: [{ cte: '0014418-0' }, { cte: '14419-0' }, { cte: '14418' }, { cte: '-', minute: '998' }] };
const contact = { firstName: 'Ana', email: 'ana@example.com' };

test('White Martins usa todos os CT-es únicos em assunto, texto e HTML nos três eventos', () => {
  for (const event of [EVENT_TYPES.initial, EVENT_TYPES.reminder, EVENT_TYPES.overdue]) {
    for (const content of [billingSubject(event, data), billingText(event, data, contact), billingHtml(event, data, contact)]) {
      assert.match(content, /14418, 14419/);
      assert.doesNotMatch(content, /99991|998/);
    }
  }
});

test('outras empresas continuam identificadas pela fatura, inclusive BL e Verallia', () => {
  for (const name of ['Empresa comum', 'BL', 'Verallia']) {
    const other = { ...data, client: { ...data.client, name } };
    assert.match(billingSubject(EVENT_TYPES.initial, other), /Fatura : 99991/);
    assert.match(billingText(EVENT_TYPES.overdue, other, contact), /fatura 99991/);
  }
});

test('marca cadastral White Martins também seleciona CT-e sem depender do nome fantasia', () => {
  assert.match(billingSubject(EVENT_TYPES.initial, { ...data, billingWhiteMartins: true,
    client: { name: 'Unidade de teste' } }), /CT-es 14418, 14419/);
});

test('lote usa apenas CT-es das selecionadas e mantém atraso e valor total', () => {
  const content = { companyName: 'Ana', targetCompanyName: 'SPS WHITE MARTINS',
    invoices: [{ id: '99991', cteNumbers: ['14418', '14419'], overdueDays: 3 },
      { id: '99992', cteNumbers: ['15000'], overdueDays: 2 }], paymentMethod: 'TED/DOC', totalBalance: 231 };
  for (const rendered of [jointBillingSubjectFor(content), jointBillingText(content), jointBillingHtml(content)]) {
    assert.match(rendered, /14418, 14419/);
    assert.match(rendered, /15000/);
    assert.doesNotMatch(rendered, /99991|99992/);
  }
  assert.match(jointBillingText(content), /vencida há 3 dias/);
  assert.match(jointBillingText(content), /231,00/);
});

test('sem CT-e confirmado não envia mensagem substituindo-o por minuta ou fatura', async () => {
  let sent = 0;
  await assert.rejects(sendBillingEmail({ event: EVENT_TYPES.initial,
    data: { ...data, shipments: [{ minute: '998', cte: '-' }] }, contact,
    config: {}, transport: { sendMail: async () => { sent++; } } }), /CT-e não identificado/);
  assert.equal(sent, 0);
});

test('cache mantém CT-es junto aos anexos, com leitura padrão retrocompatível', async () => {
  const values = new Map();
  const options = { secret: 'test-only-secret-at-least-32-characters', command: async (cmd, ...args) => {
    if (cmd === 'SET') { values.set(args[0], args[1]); return 'OK'; }
    if (cmd === 'MGET') return args.map(key => values.get(key));
  } };
  const input = { cnpj: '12345678000190', invoiceId: '123', proof: 'test-proof',
    cteNumbers: ['14418', '14419'], attachments: [{ filename: 'fatura-123.pdf',
      contentType: 'application/pdf', content: Buffer.from('PDF') }] };
  const saved = await savePreparedPackage(input, options);
  const lookup = { ...input, token: saved.token };
  const loaded = await loadPreparedPackage(lookup, { ...options, includeMetadata: true });
  assert.deepEqual(loaded.cteNumbers, input.cteNumbers);
  assert.deepEqual(loaded.attachments, input.attachments);
  assert.deepEqual(await loadPreparedPackage(lookup, options), input.attachments);
});
