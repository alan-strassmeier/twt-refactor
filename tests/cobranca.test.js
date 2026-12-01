const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHmac } = require('node:crypto');
const {
  namesFromEmail,
  categoriesFromValue,
  categoriesFromLdif
} = require('../server/faturamento/cobranca-contact-import');
const seed = require('../server/faturamento/cobranca-contacts-seed.json');
const {
  KEYS,
  normalizedContact,
  normalizedCategory,
  historicalCategorySettings,
  ensureCategorySchema,
  createCategory,
  mergeContacts,
  setContactEnabled,
  deliveryField,
  releaseDeliveryClaim,
  saoPauloDate: logDate,
  listLogs,
  resolveLog,
  getInvoiceBlock,
  setInvoiceBlocked,
  listBlockedInvoiceIds,
  listIgnoredBankReconciliationIds,
  listBankReconciliationIssues,
  updateBankReconciliationFailures,
  ignoreBankReconciliationIssue,
  resumeBankReconciliationIssue,
  removePending,
  listDismissedIssues,
  dismissIssue,
  savePendingBatch,
  removePendingBatch,
  completedEventField,
  getCompletedBillingEvents,
  markBillingEventCompleted,
  getBillingQueueCursor,
  saveBillingQueueCursor,
  getRecentIssuedCursor,
  saveRecentIssuedCursor,
  getOpenInvoiceCursor,
  saveOpenInvoiceCursor,
  getAutomaticBankScanCursor,
  saveAutomaticBankScanCursor,
  claimProcessingRun,
  releaseProcessingRun
} = require('../server/faturamento/cobranca-store');
const {
  companyFromPayload,
  contactsFromCompany,
  registerCompany,
  removeCompanyContact,
  deleteContact: deleteBrudamContact
} = require('../server/faturamento/cobranca-brudam-contacts');
const {
  DEFAULT_ALERT_EMAIL,
  EVENT_TYPES,
  billingSubject,
  billingText,
  billingAttachments,
  billingEmailPreview,
  sendBillingEmail,
  zohoConfig
} = require('../server/faturamento/cobranca-email');
const {
  deliveryReference,
  webhookTokenAuthorized,
  validateWebhook,
  extractWebhookEvents,
  statusMessage,
  processWebhookPayload
} = require('../server/faturamento/cobranca-webhook');
const {
  addDays,
  billingEventForInvoice,
  automaticBillingEventForInvoice,
  shouldDeferHistoricalInvoice,
  buildBillingQueue,
  rotateBillingQueue,
  isTransientNetworkError,
  enrichLegacyReviewLogs,
  retryTransientNetworkRequest,
  scanInvoices,
  pendingRecord,
  queuedRecord,
  isTerminalBillingFailure,
  processInvoiceEvent,
  resendBillingInvoice,
  refreshBillingPending,
  runBillingCollection
} = require('../server/faturamento/cobranca-processor');
const {
  constantTimeEqual,
  hasCronAuthorization,
  runCronBankReconciliationBatch
} = require('../api/faturamento/cobranca');
const {
  invoiceControl,
  buildUnifiedIssues,
  buildInvoiceTimeline,
  billingWhatsappText
} = require('../server/faturamento/invoice-control');
const {
  BANK_SLIP_CREATION_START_DATE,
  BANK_SLIP_CREATION_BLOCKED_CODE,
  isBankSlipCreationEligible
} = require('../server/faturamento/billing-rules');

const invoiceData = (payment = null) => ({
  invoice: {
    id: '11756',
    dueAt: '2026-11-06',
    total: 2193.61,
    paid: 0,
    balance: 2193.61,
    status: 0,
    statusLabel: 'Em aberto',
    payment
  },
  client: {
    tradeName: 'CLIENTE TESTE',
    name: 'CLIENTE TESTE LTDA',
    document: '11280282000144'
  }
});

test('infere nome e sobrenome do local-part do e-mail', () => {
  assert.deepEqual(namesFromEmail('jon.doe@email.com'), { firstName: 'Jon', lastName: 'Doe' });
  assert.deepEqual(namesFromEmail('jon-doe@email.com'), { firstName: 'Jon', lastName: 'Doe' });
  assert.deepEqual(namesFromEmail('jon_doe@email.com'), { firstName: 'Jon', lastName: 'Doe' });
  assert.deepEqual(namesFromEmail('financeiro@email.com'), { firstName: 'Financeiro', lastName: '' });
  assert.deepEqual(
    normalizedContact('11280282000144', { email: 'maria-silva@example.com' }),
    {
      id: normalizedContact('11280282000144', { email: 'maria-silva@example.com' }).id,
      firstName: 'Maria',
      lastName: 'Silva',
      email: 'maria-silva@example.com',
      enabled: true
    }
  );
});

test('interpreta os contatos de xGrupo retornados pela Brudam', () => {
  const payload = {
    status: 1,
    data: [{
      cnpj: '11.280.282/0001-44',
      fantasia: 'BHZ',
      xGrupo: [
        { xNome: 'MARIA SILVA', email: 'Maria@Example.com', telefone: '51999999999' },
        { xNome: 'Sem e-mail', email: '' }
      ]
    }]
  };
  const company = companyFromPayload(payload, '11280282000144');
  assert.equal(company.fantasia, 'BHZ');
  assert.deepEqual(contactsFromCompany(company), [{
    firstName: 'MARIA SILVA',
    lastName: '',
    email: 'maria@example.com',
    enabled: false
  }]);
});

test('normaliza somente a forma de cobrança e a marca explicitamente salvas', () => {
  const unmarked = normalizedCategory({
    cnpj: '35.820.448/0095-16',
    name: 'BAU WHITE MARTINS GASES',
    contacts: []
  });
  assert.equal(unmarked.billingMethod, 'bank_slip');
  assert.equal(unmarked.whiteMartins, false);

  const edited = normalizedCategory({
    ...unmarked,
    name: 'BAU EDITADA',
    billingMethod: 'ted_doc',
    whiteMartins: true
  });
  assert.equal(edited.name, 'BAU EDITADA');
  assert.equal(edited.billingMethod, 'ted_doc');
  assert.equal(edited.whiteMartins, true);
});

test('migração histórica grava as marcações antigas uma única vez no Redis', async () => {
  const categories = new Map([
    ['35820448009516', JSON.stringify({
      cnpj: '35820448009516', name: 'Bau White Martins', contacts: []
    })],
    ['41870054000276', JSON.stringify({
      cnpj: '41870054000276', name: 'Jimi Itajai', contacts: []
    })]
  ]);
  let schema = '';
  const command = async (name, ...args) => {
    if (name === 'GET') return args[0] === KEYS.categorySchema ? schema : null;
    if (name === 'HGETALL') return [...categories.entries()].flat();
    if (name === 'EVAL' && args[3] === KEYS.categorySchema) {
      const version = args[4];
      for (let index = 5; index < args.length; index += 3) {
        const [cnpj, expected, replacement] = args.slice(index, index + 3);
        if (categories.get(cnpj) === expected) categories.set(cnpj, replacement);
      }
      schema = version;
      return 2;
    }
    if (name === 'EVAL') return 0;
    throw new Error(`Comando inesperado: ${name}`);
  };
  assert.equal(await ensureCategorySchema(command), 2);
  assert.deepEqual(historicalCategorySettings(JSON.parse(categories.get('35820448009516'))), {
    billingMethod: 'ted_doc',
    whiteMartins: true
  });
  assert.equal(JSON.parse(categories.get('35820448009516')).billingMethod, 'ted_doc');
  assert.equal(JSON.parse(categories.get('35820448009516')).whiteMartins, true);
  assert.equal(JSON.parse(categories.get('41870054000276')).billingMethod, 'bank_slip');
  assert.equal(JSON.parse(categories.get('41870054000276')).whiteMartins, false);
  assert.equal(await ensureCategorySchema(command), 0);
});

test('ao cadastrar empresa importa os contatos da Brudam pelo CNPJ', async () => {
  const saved = [];
  const merged = [];
  const storage = {
    getCategory: async () => null,
    createCategory: async (category) => {
      saved.push(category);
      return { ...category, cnpj: '11280282000144', contacts: [] };
    },
    mergeContacts: async (cnpj, contacts) => {
      merged.push({ cnpj, contacts });
      return {
        category: { cnpj, name: 'BHZ', contacts },
        added: contacts
      };
    }
  };
  const result = await registerCompany({
    cnpj: '11.280.282/0001-44',
    name: '',
    billingMethod: 'bank_slip',
    whiteMartins: false
  }, {
    store: storage,
    get: async (url) => {
      assert.equal(url, '/cadastro/empresas?cnpj=11280282000144');
      return {
        response: { ok: true, status: 200 },
        payload: {
          status: 1,
          data: [{
            cnpj: '11280282000144',
            fantasia: 'BHZ',
            xGrupo: [{ xNome: 'Maria Silva', email: 'maria@example.com' }]
          }]
        }
      };
    }
  });
  assert.deepEqual(saved, [{
    cnpj: '11.280.282/0001-44',
    name: 'BHZ',
    billingMethod: 'bank_slip',
    whiteMartins: false
  }]);
  assert.equal(merged[0].cnpj, '11280282000144');
  assert.equal(result.imported, 1);
});

test('bloqueia CNPJ já cadastrado antes de consultar a Brudam', async () => {
  let consulted = false;
  await assert.rejects(registerCompany({ cnpj: '11.280.282/0001-44' }, {
    store: { getCategory: async () => ({ cnpj: '11280282000144', name: 'Existente' }) },
    get: async () => { consulted = true; }
  }), (error) => error.statusCode === 409 && /já está cadastrado/.test(error.message));
  assert.equal(consulted, false);
});

test('criação atômica não substitui empresa ou contatos existentes', async () => {
  const records = new Map();
  const command = async (name, ...args) => {
    if (name === 'EVAL') return 0;
    if (name === 'GET') return '2';
    if (name === 'HSETNX') {
      const [, cnpj, value] = args;
      if (records.has(cnpj)) return 0;
      records.set(cnpj, value);
      return 1;
    }
    throw new Error(`Comando inesperado: ${name}`);
  };
  const input = { cnpj: '11.280.282/0001-44', name: 'Original' };
  await createCategory(input, command);
  records.set('11280282000144', JSON.stringify({
    cnpj: '11280282000144', name: 'Original', contacts: [{ email: 'a@example.com' }]
  }));
  await assert.rejects(createCategory({ ...input, name: 'Nova' }, command),
    (error) => error.statusCode === 409 && /já está cadastrado/.test(error.message));
  assert.equal(JSON.parse(records.get('11280282000144')).name, 'Original');
  assert.equal(JSON.parse(records.get('11280282000144')).contacts[0].email, 'a@example.com');
});

test('remove da Brudam somente o contato escolhido e confirma por novo GET', async () => {
  const original = {
    status: 1,
    data: [{
      cnpj: '11280282000144',
      fantasia: 'BHZ',
      xGrupo: [
        { xNome: 'Maria', email: 'maria@example.com', telefone: '1111', alertaOcorrencias: 'S' },
        { xNome: 'João', email: 'joao@example.com', telefone: '2222', preAlertaWhatsApp: 'N' }
      ]
    }]
  };
  const verified = {
    status: 1,
    data: [{
      cnpj: '11280282000144',
      fantasia: 'BHZ',
      xGrupo: [{ xNome: 'João', email: 'joao@example.com', telefone: '2222', preAlertaWhatsApp: 'N' }]
    }]
  };
  let getCalls = 0;
  let patchBody;
  const result = await removeCompanyContact('11280282000144', 'maria@example.com', {
    get: async () => ({ response: { ok: true, status: 200 }, payload: getCalls++ ? verified : original }),
    patch: async (url, body) => {
      assert.equal(url, '/cadastro/empresas');
      patchBody = body;
      return { response: { ok: true, status: 200 }, payload: { status: 1, message: 'OK' } };
    }
  });
  assert.equal(result.removed, true);
  assert.deepEqual(patchBody, {
    nCNPJ: '11280282000144',
    xGrupo: [{
      xNome: 'João',
      email: 'joao@example.com',
      telefone: '2222',
      preAlertaWhatsApp: 'N'
    }]
  });
  assert.equal(getCalls, 2);
});

test('preserva o contato local quando a Brudam não confirma a exclusão', async () => {
  const category = {
    cnpj: '11280282000144',
    name: 'BHZ',
    contacts: [{ id: 'contato-1', email: 'maria@example.com' }]
  };
  let localDeletes = 0;
  const remotePayload = {
    status: 1,
    data: [{ cnpj: category.cnpj, fantasia: category.name, xGrupo: [{ xNome: 'Maria', email: 'maria@example.com' }] }]
  };
  await assert.rejects(deleteBrudamContact(category.cnpj, 'contato-1', {
    store: {
      getCategory: async () => category,
      deleteContact: async () => { localDeletes += 1; return true; }
    },
    get: async () => ({ response: { ok: true, status: 200 }, payload: remotePayload }),
    patch: async () => ({ response: { ok: true, status: 200 }, payload: { status: 1 } })
  }), /não confirmou/);
  assert.equal(localDeletes, 0);
});

test('Redis preserva contatos existentes e altera somente a opção de envio', async () => {
  let value = JSON.stringify({
    cnpj: '11280282000144',
    name: 'BHZ',
    contacts: [{
      id: 'contato-1',
      firstName: 'Maria',
      lastName: '',
      email: 'maria@example.com'
    }]
  });
  const command = async (name, ...args) => {
    if (name === 'EVAL') return 0;
    if (name === 'GET' && args[0] === KEYS.categorySchema) return '2';
    if (name === 'HGET') return value;
    if (name === 'HSET') {
      value = args[2];
      return 1;
    }
    throw new Error(`Comando inesperado: ${name}`);
  };
  const merged = await mergeContacts('11280282000144', [
    { firstName: 'Maria duplicada', email: 'MARIA@example.com' },
    { firstName: 'João', email: 'joao@example.com' }
  ], command);
  assert.equal(merged.added.length, 1);
  assert.equal(merged.category.contacts.length, 2);

  const toggled = await setContactEnabled('11280282000144', 'contato-1', false, command);
  assert.equal(toggled.contact.enabled, false);
  assert.equal(JSON.parse(value).contacts.find((contact) => contact.id === 'contato-1').enabled, false);
});

test('expande categorias múltiplas e ignora contato sem categoria', () => {
  assert.deepEqual(categoriesFromValue(
    '41870054000276 - Jimi Itajai,41870054000195 - Jimi Iot SP'
  ), [
    { cnpj: '41870054000276', name: 'Jimi Itajai' },
    { cnpj: '41870054000195', name: 'Jimi Iot SP' }
  ]);
  const categories = categoriesFromLdif([
    'dn: cn=Jon Doe,mail=jon.doe@example.com',
    'givenname: Jon',
    'sn: Doe',
    'categories: 11280282000144 - BHZ Target',
    'mail: jon.doe@example.com',
    '',
    'dn: cn=Sem Categoria,mail=ignorar@example.com',
    'mail: ignorar@example.com'
  ].join('\n'));
  assert.equal(categories.length, 1);
  assert.equal(categories[0].contacts.length, 1);
  assert.equal(categories[0].contacts[0].email, 'jon.doe@example.com');
});

test('semente contém apenas associações categorizadas importadas do Zoho', () => {
  assert.equal(seed.length, 39);
  assert.equal(seed.reduce((total, category) => total + category.contacts.length, 0), 115);
  assert.ok(seed.every((category) => /^\d{14}$/.test(category.cnpj)));
  assert.ok(seed.every((category) => category.contacts.length > 0));
  assert.ok(seed.every((category) => ['bank_slip', 'ted_doc'].includes(category.billingMethod)));
  assert.ok(seed.every((category) => typeof category.whiteMartins === 'boolean'));
  assert.equal(seed.filter((category) => category.billingMethod === 'ted_doc').length, 21);
  assert.equal(seed.filter((category) => category.billingMethod === 'bank_slip').length, 18);
  assert.equal(seed.filter((category) => category.whiteMartins).length, 18);
  assert.equal(seed.find((category) => category.name === 'BL Ind Otica Ltda').billingMethod, 'ted_doc');
  assert.equal(seed.find((category) => category.name === 'Jimi Itajai').billingMethod, 'bank_slip');
});

test('monta assuntos e textos dos três tipos de cobrança', () => {
  const contact = { firstName: 'Maria', lastName: 'Silva', email: 'maria@example.com' };
  assert.equal(
    billingSubject(EVENT_TYPES.initial, invoiceData()),
    'Fatura : 11756 Vecto: 06/11/2026 - TWT LOG'
  );
  assert.match(billingText(EVENT_TYPES.reminder, invoiceData(), contact), /Perto do vencimento/);
  assert.match(billingText(EVENT_TYPES.overdue, invoiceData(), contact), /encontra-se vencida/);
  assert.equal(
    billingSubject(EVENT_TYPES.overdue, invoiceData()),
    'Aviso de Fatura Vencida - TWT LOG'
  );
});

test('anexa boleto somente quando o PDF bancário existe', () => {
  assert.equal(billingAttachments({ invoiceId: 1, invoicePdf: Buffer.from('f') }).length, 1);
  assert.equal(billingAttachments({
    invoiceId: 1,
    invoicePdf: Buffer.from('f'),
    bankSlipPdf: Buffer.from('b')
  }).length, 2);
});

test('anexa DACTEs em um único PDF quando o documento é informado', () => {
  const attachments = billingAttachments({
    invoiceId: 11532,
    invoicePdf: Buffer.from('fatura'),
    dactePdf: Buffer.from('dactes'),
    bankSlipPdf: Buffer.from('boleto')
  });
  assert.deepEqual(attachments.map((attachment) => attachment.filename), [
    'fatura-11532.pdf',
    'dactes-fatura-11532.pdf',
    'boleto-fatura-11532.pdf'
  ]);
});

test('anexa a nota fiscal no lugar do DACTE para a cobrança da TWT', () => {
  const attachments = billingAttachments({
    invoiceId: 11780,
    invoicePdf: Buffer.from('fatura'),
    nfsePdf: Buffer.from('danfse'),
    bankSlipPdf: Buffer.from('boleto')
  });
  assert.deepEqual(attachments.map((attachment) => attachment.filename), [
    'fatura-11780.pdf',
    'nota-fiscal-fatura-11780.pdf',
    'boleto-fatura-11780.pdf'
  ]);
});

test('salva uma prévia textual do e-mail sem duplicar os PDFs', () => {
  const preview = billingEmailPreview({
    event: EVENT_TYPES.reminder,
    data: invoiceData(),
    contact: { firstName: 'Maria', lastName: 'Silva', email: 'maria@example.com' },
    dactePdf: Buffer.from('dactes'),
    bankSlipPdf: Buffer.from('boleto'),
    config: { fromName: 'TWT LOG', fromEmail: 'faturamento@twt.com.br' }
  });
  assert.equal(preview.fromEmail, 'faturamento@twt.com.br');
  assert.equal(preview.toName, 'Maria Silva');
  assert.equal(preview.priority, 'high');
  assert.match(preview.subject, /Fatura : 11756/);
  assert.match(preview.text, /Perto do vencimento/);
  assert.deepEqual(preview.attachments, [
    'fatura-11756.pdf',
    'dactes-fatura-11756.pdf',
    'boleto-fatura-11756.pdf'
  ]);
  assert.equal(Object.values(preview).some(Buffer.isBuffer), false);
});

test('não inclui Adriano em cópia nas mensagens dos clientes', async () => {
  const calls = [];
  const transport = { sendMail: async (message) => {
    calls.push(message);
    return { messageId: 'm-1', accepted: ['maria@example.com'], rejected: [], response: '250 OK' };
  } };
  const input = {
    data: invoiceData(),
    contact: { firstName: 'Maria', lastName: '', email: 'maria@example.com' },
    invoicePdf: Buffer.from('pdf'),
    transport,
    config: {
      fromName: 'TWT LOG',
      fromEmail: 'faturamento@twt.com.br',
      alertEmail: 'adriano@twt.com.br'
    }
  };
  await sendBillingEmail({ ...input, event: EVENT_TYPES.initial });
  await sendBillingEmail({ ...input, event: EVENT_TYPES.reminder });
  await sendBillingEmail({ ...input, event: EVENT_TYPES.overdue });
  assert.equal(calls[0].cc, undefined);
  assert.equal(calls[1].cc, undefined);
  assert.equal(calls[2].cc, undefined);
  assert.equal(calls[0].priority, undefined);
  assert.equal(calls[1].priority, 'high');
  assert.equal(calls[2].priority, 'high');
});

test('rejeição explícita do destinatário não é tratada como aceite incerto', async () => {
  await assert.rejects(sendBillingEmail({
    event: EVENT_TYPES.initial,
    data: invoiceData(),
    contact: { firstName: 'Maria', email: 'maria@example.com' },
    invoicePdf: Buffer.from('pdf'),
    transport: { sendMail: async () => ({
      messageId: 'm-rejeitado', accepted: [], rejected: ['maria@example.com']
    }) },
    config: { fromName: 'TWT', fromEmail: 'faturamento@twt.com.br' }
  }), (error) => error.code === 'BILLING_SMTP_RECIPIENT_REJECTED'
    && error.deliveryAccepted === false);
});

test('usa o novo destinatário interno e migra a configuração legada', () => {
  const base = {
    ZOHO_SMTP_USER: 'faturamento@twt.com.br',
    ZOHO_SMTP_PASSWORD: 'senha-de-teste',
    ZOHO_SMTP_FROM_EMAIL: 'faturamento@twt.com.br'
  };
  assert.equal(zohoConfig(base).alertEmail, DEFAULT_ALERT_EMAIL);
  assert.equal(zohoConfig({
    ...base,
    BILLING_ALERT_EMAIL: 'adriano@twt.com.br'
  }).alertEmail, DEFAULT_ALERT_EMAIL);
  assert.equal(zohoConfig({
    ...base,
    BILLING_ALERT_EMAIL: 'financeiro-interno@example.com'
  }).alertEmail, 'financeiro-interno@example.com');
});

test('envia ao ZeptoMail uma referência determinística sem expor o e-mail', async () => {
  const calls = [];
  const reference = deliveryReference(EVENT_TYPES.initial, '11756', 'Maria@Example.com');
  await sendBillingEmail({
    event: EVENT_TYPES.initial,
    data: invoiceData(),
    contact: { firstName: 'Maria', lastName: '', email: 'maria@example.com' },
    invoicePdf: Buffer.from('pdf'),
    clientReference: reference,
    transport: { sendMail: async (message) => {
      calls.push(message);
      return { messageId: 'm-1', accepted: ['maria@example.com'], rejected: [] };
    } },
    config: { fromName: 'TWT', fromEmail: 'faturamento@twt.com.br' }
  });
  assert.equal(calls[0].headers['X-TM-CLIENT-REF'], reference);
  assert.match(reference, /^twt-initial-11756-[a-f0-9]{16}$/);
  assert.doesNotMatch(reference, /maria|example/i);
  assert.notEqual(
    deliveryReference(EVENT_TYPES.initial, '11756', 'maria@example.com', 'reenvio-1'),
    deliveryReference(EVENT_TYPES.initial, '11756', 'maria@example.com', 'reenvio-2')
  );
});

test('monta mensagem de WhatsApp adequada para uma fatura vencida', () => {
  const message = billingWhatsappText({
    id: '11756',
    dueAt: '2026-09-10',
    balance: 2193.61,
    client: 'CLIENTE TESTE'
  }, new Date('2026-09-13T12:00:00Z'));
  assert.match(message, /fatura 11756/);
  assert.match(message, /10\/09\/2026/);
  assert.match(message, /R\$\s*2\.193,61/);
  assert.match(message, /previsão de pagamento/);
});

test('varre páginas, ignora saldo zerado e calcula o lembrete sem depender do fuso', async () => {
  const calls = [];
  const result = await scanInvoices({ status: '0' }, {
    maxPages: 2,
    fetch: async (input) => {
      calls.push(input.skip);
      return {
        invoices: [
          { id: input.skip + 1, status: 0, balance: 100 },
          { id: input.skip + 900, status: 0, balance: 0 }
        ],
        pagination: { hasMore: input.skip === 0 }
      };
    }
  });
  assert.deepEqual(calls, [0, 100]);
  assert.deepEqual(result.invoices.map((invoice) => invoice.id), [1, 101]);
  assert.equal(addDays('2026-09-10', 2), '2026-09-12');
});

test('varredura com cursor revisita a primeira página e deduplica faturas', async () => {
  const calls = [];
  const result = await scanInvoices({ status: '0' }, {
    startSkip: 100,
    maxPages: 2,
    refreshFirstPage: true,
    fetch: async ({ skip }) => {
      calls.push(skip);
      return {
        invoices: [{ id: skip === 0 ? 'novo' : skip === 100 ? 'novo' : 'antigo', status: 0, balance: 100 }],
        pagination: { hasMore: skip !== 200 }
      };
    }
  });
  assert.deepEqual(calls, [0, 100, 200]);
  assert.deepEqual(result.invoices.map((invoice) => invoice.id), ['novo', 'antigo']);
  assert.equal(result.nextSkip, 0);
});

test('repete uma consulta quando a conexão externa expira', async () => {
  const waits = [];
  let attempts = 0;
  const result = await retryTransientNetworkRequest(async () => {
    attempts += 1;
    if (attempts === 1) {
      throw new TypeError('fetch failed', {
        cause: Object.assign(new Error('Connect Timeout Error'), {
          code: 'UND_ERR_CONNECT_TIMEOUT'
        })
      });
    }
    return 'ok';
  }, {
    attempts: 2,
    wait: async (milliseconds) => { waits.push(milliseconds); }
  });
  assert.equal(result, 'ok');
  assert.equal(attempts, 2);
  assert.deepEqual(waits, [400]);
  assert.equal(isTransientNetworkError(new Error('regra de negócio inválida')), false);
});

test('classifica pendências pela proximidade do vencimento', () => {
  const today = '2026-09-11';
  assert.equal(
    billingEventForInvoice({ issuedAt: today, dueAt: '2026-10-01' }, today),
    EVENT_TYPES.initial
  );
  assert.equal(
    billingEventForInvoice({ issuedAt: '2026-09-01', dueAt: '2026-09-13' }, today),
    EVENT_TYPES.reminder
  );
  assert.equal(
    billingEventForInvoice({ issuedAt: '2026-09-01', dueAt: '2026-09-12' }, today),
    EVENT_TYPES.reminder
  );
  assert.equal(
    billingEventForInvoice({ issuedAt: '2026-09-01', dueAt: '2026-09-11' }, today),
    EVENT_TYPES.reminder
  );
  assert.equal(
    billingEventForInvoice({ issuedAt: '2026-09-01', dueAt: '2026-09-10' }, today),
    null
  );
  assert.equal(
    billingEventForInvoice({ issuedAt: '2026-09-01', dueAt: '2026-09-09' }, today),
    EVENT_TYPES.overdue
  );
  assert.equal(
    billingEventForInvoice({ issuedAt: '2025-05-07', dueAt: '2025-07-07' }, today),
    EVENT_TYPES.overdue
  );
});

test('fatura anterior ao corte só entra no aviso próximo ou vencido', () => {
  const today = '2026-09-29';
  assert.equal(automaticBillingEventForInvoice({
    issuedAt: '2026-09-15',
    dueAt: '2026-10-20'
  }, today), null);
  assert.equal(automaticBillingEventForInvoice({
    issuedAt: '2026-09-15',
    dueAt: '2026-10-01'
  }, today), EVENT_TYPES.reminder);
  assert.equal(automaticBillingEventForInvoice({
    issuedAt: '2026-09-15',
    dueAt: '2026-09-27'
  }, today), EVENT_TYPES.overdue);
  assert.equal(automaticBillingEventForInvoice({
    issuedAt: BANK_SLIP_CREATION_START_DATE,
    dueAt: '2026-10-20'
  }, today), EVENT_TYPES.initial);
  assert.equal(shouldDeferHistoricalInvoice({
    issuedAt: '15/09/2026',
    dueAt: '2026-10-20'
  }, today), true);
  assert.equal(shouldDeferHistoricalInvoice({
    issuedAt: '2026-09-15',
    dueAt: '2026-10-01'
  }, today), false);
});

test('mantém somente o evento mais urgente para cada fatura', () => {
  const queue = buildBillingQueue({
    currentDate: '2026-09-11',
    pending: [
      { invoiceId: '10630', issuedAt: '2025-05-07', dueAt: '2025-07-07' },
      { invoiceId: '11780', issuedAt: '2026-09-10', dueAt: '2026-09-13' }
    ],
    recent: [
      { id: '11781', issuedAt: '2026-09-11', dueAt: '2026-10-01' },
      { id: '11782', issuedAt: '2026-09-11', dueAt: '2026-09-13' }
    ],
    reminder: [
      { id: '11780', issuedAt: '2026-09-10', dueAt: '2026-09-13' },
      { id: '11782', issuedAt: '2026-09-11', dueAt: '2026-09-13' }
    ],
    overdue: [{ id: '10630', issuedAt: '2025-05-07', dueAt: '2025-07-07' }],
    reconciliation: [
      { id: '11781', issuedAt: '2026-09-11', dueAt: '2026-10-01' },
      { id: '11770', issuedAt: '2026-09-09', dueAt: '2026-10-01' }
    ]
  });
  assert.deepEqual(queue.map(({ invoice, event }) => [invoice.id, event]), [
    ['11782', EVENT_TYPES.reminder],
    ['11780', EVENT_TYPES.reminder],
    ['10630', EVENT_TYPES.overdue]
  ]);
  assert.equal(queue.find((item) => item.invoice.id === '10630').fromPending, true);
});

test('continua a fila do ponto salvo sem repetir sempre os primeiros itens', () => {
  const queue = ['11837', '11838', '11839', '11840'].map((id) => ({ invoice: { id } }));
  const rotated = rotateBillingQueue(queue, 3);
  assert.equal(rotated.startIndex, 3);
  assert.deepEqual(rotated.queue.map((item) => item.invoice.id), [
    '11840', '11837', '11838', '11839'
  ]);
});

test('persiste a posição da fila de cobrança no Redis', async () => {
  let value = null;
  const command = async (operation, _key, nextValue) => {
    if (operation === 'SET') {
      value = nextValue;
      return 'OK';
    }
    if (operation === 'GET') return value;
    throw new Error(`Comando inesperado: ${operation}`);
  };
  assert.equal(await getBillingQueueCursor(command), 0);
  await saveBillingQueueCursor(13, command);
  assert.equal(await getBillingQueueCursor(command), 13);
});

test('mantém cursores independentes para emissões recentes e faturas abertas', async () => {
  const values = new Map();
  const command = async (operation, key, value) => {
    if (operation === 'SET') {
      values.set(key, value);
      return 'OK';
    }
    if (operation === 'GET') return values.get(key) || null;
    throw new Error(`Comando inesperado: ${operation}`);
  };
  assert.deepEqual(await getRecentIssuedCursor(command), { from: '', skip: 0 });
  assert.equal(await getOpenInvoiceCursor(command), 0);
  await saveRecentIssuedCursor({ from: '2026-10-14', skip: 200 }, command);
  await saveOpenInvoiceCursor(500, command);
  assert.deepEqual(await getRecentIssuedCursor(command), { from: '2026-10-14', skip: 200 });
  assert.equal(await getOpenInvoiceCursor(command), 500);
});

test('cursor da liquidação automática persiste entre rodadas e pode reiniciar', async () => {
  const values = new Map();
  const command = async (operation, key, value) => {
    if (operation === 'SET') { values.set(key, value); return 'OK'; }
    if (operation === 'GET') return values.get(key) || null;
    throw new Error(`Comando inesperado: ${operation}`);
  };
  assert.equal(await getAutomaticBankScanCursor(command), '');
  await saveAutomaticBankScanCursor('11838', command);
  assert.equal(await getAutomaticBankScanCursor(command), '11838');
  assert.throws(() => saveAutomaticBankScanCursor('11838abc', command), /inválido/);
  assert.equal(await getAutomaticBankScanCursor(command), '11838');
  await saveAutomaticBankScanCursor('', command);
  assert.equal(await getAutomaticBankScanCursor(command), '');
  assert.equal(values.get(KEYS.reconciliationCursor), undefined);
});

test('lote do agendador persiste isolamento e reinicia após conferir tudo', async () => {
  let cursor = '11838';
  const inputs = [];
  const updates = [];
  const dependencies = {
    currentDate: '2026-10-19',
    getCursor: async () => cursor,
    saveCursor: async (next) => { cursor = next; },
    updateFailures: async (update) => { updates.push(update); },
    reconcile: async (input) => {
      inputs.push(input);
      return inputs.length === 1
        ? { checked: 3, results: [
          { invoiceId: '11839', status: 'error' },
          { invoiceId: '11840', status: 'in_progress' },
          { invoiceId: '11901', status: 'pending' }
        ], errors: [{ invoiceId: '11839', bank: 'itau' }], hasMore: true, nextCursor: '11901' }
        : { checked: 1, results: [{ invoiceId: '11904', status: 'pending' }],
          errors: [], hasMore: false, nextCursor: '11904' };
    }
  };
  const first = await runCronBankReconciliationBatch(dependencies);
  assert.equal(cursor, '11901');
  assert.equal(first.bankFailuresPersisted, true);
  await runCronBankReconciliationBatch(dependencies);
  assert.equal(cursor, '');
  assert.deepEqual(updates, [
    { failed: [{ invoiceId: '11839', bank: 'itau' },
      { invoiceId: '11840', status: 'in_progress', message: 'Outra conciliação está em andamento.' }],
    cleared: ['11901'] },
    { failed: [], cleared: ['11904'] }
  ]);
  assert.deepEqual(inputs.map((input) => input.afterInvoiceId), ['11838', '11901']);
  assert.ok(inputs.every((input) => input.manualFullScan && input.maxRecords === 25));
});

test('lote do agendador não avança após falha de persistência ou paginação inválida', async () => {
  let saves = 0;
  const base = {
    currentDate: '2026-10-19',
    getCursor: async () => '11838',
    saveCursor: async () => { saves += 1; }
  };
  await assert.rejects(runCronBankReconciliationBatch({ ...base,
    updateFailures: async () => { throw new Error('Redis indisponível'); },
    reconcile: async () => ({ checked: 1, results: [{ invoiceId: '11839', status: 'error' }],
      errors: [{ invoiceId: '11839' }], hasMore: true, nextCursor: '11839' })
  }), /Redis indisponível/);
  await assert.rejects(runCronBankReconciliationBatch({ ...base,
    reconcile: async () => ({ checked: 1, results: [{ invoiceId: '11839', status: 'pending' }],
      errors: [], hasMore: true,
      nextCursor: '11838' })
  }), /não avançou/);
  assert.equal(saves, 0);
});

test('cobrança agendada não repete conciliação já concluída pelo Worker', async () => {
  let bankCalls = 0;
  const result = await runBillingCollection({
    source: 'automatic',
    bankReconciliationSummary: { checked: 29, settled: 2, alreadySettled: 1, pending: 26 },
    currentTime: new Date('2026-10-19T12:00:00Z'),
    config: { maxInvoices: 0, maxPages: 1, deadlineMs: 55000 },
    reconcileBankPayments: async () => { bankCalls += 1; throw new Error('Não deve repetir'); },
    listPending: async () => [],
    getRecentIssuedCursor: async () => ({ from: '', skip: 0 }),
    getOpenInvoiceCursor: async () => 0,
    saveRecentIssuedCursor: async () => {},
    saveOpenInvoiceCursor: async () => {},
    fetchInvoices: async () => ({ invoices: [], pagination: { hasMore: false } }),
    listBlockedInvoiceIds: async () => [],
    getCompletedBillingEvents: async () => new Set(),
    emailConfig: { fromName: 'TWT', fromEmail: 'faturamento@twt.com.br' },
    transport: {}
  });
  assert.equal(bankCalls, 0);
  assert.equal(result.reconciled, 29);
  assert.equal(result.bankSettled, 2);
  assert.equal(result.bankAlreadySettled, 1);
  assert.equal(result.scanned, 0);
});

test('erro bancário por fatura exclui só ela da fila de e-mails', async () => {
  const queued = [];
  const now = new Date('2026-10-19T12:00:00Z');
  const invoices = ['11827', '11828'].map((id) => ({
    id, status: 0, balance: 100, issuedAt: '2026-10-19', dueAt: '2026-11-19',
    clientDocument: '35820448008110'
  }));
  const result = await runBillingCollection({
    source: 'automatic',
    bankReconciliationSummary: { checked: 2, settled: 0, alreadySettled: 0, pending: 1,
      errors: [{ invoiceId: '11827', bank: 'itau', message: 'Falha na consulta.' }] },
    currentTime: now,
    now: () => now,
    config: { maxInvoices: 0, maxPages: 1, deadlineMs: 55000 },
    listPending: async () => [],
    getRecentIssuedCursor: async () => ({ from: '', skip: 0 }),
    getOpenInvoiceCursor: async () => 0,
    saveRecentIssuedCursor: async () => {},
    saveOpenInvoiceCursor: async () => {},
    fetchInvoices: async () => ({ invoices, pagination: { hasMore: false } }),
    listBlockedInvoiceIds: async () => [],
    getCompletedBillingEvents: async () => new Set(),
    savePendingBatch: async (records) => { queued.push(...records); },
    emailConfig: { fromName: 'TWT', fromEmail: 'faturamento@twt.com.br' },
    transport: {}
  });
  assert.deepEqual(queued.map((record) => record.invoiceId), ['11828']);
  assert.equal(result.blocked, 1);
  assert.equal(result.errors[0].invoiceId, '11827');
});

test('falha bancária sem fatura identificada impede cobrança manual', async () => {
  await assert.rejects(runBillingCollection({
    reconcileBankPayments: async () => { throw new Error('Banco indisponível'); }
  }), /sem fatura identificada/);
});

test('fatura isolada em rodada anterior continua fora dos e-mails', async () => {
  const queued = [];
  const result = await runBillingCollection({
    source: 'automatic',
    bankReconciliationSummary: { checked: 1, settled: 0, alreadySettled: 0,
      pending: 1, errors: [] },
    currentTime: new Date('2026-10-19T12:00:00Z'),
    config: { maxInvoices: 0, maxPages: 1, deadlineMs: 55000 },
    listPending: async () => [],
    getRecentIssuedCursor: async () => ({ from: '', skip: 0 }),
    getOpenInvoiceCursor: async () => 0,
    saveRecentIssuedCursor: async () => {},
    saveOpenInvoiceCursor: async () => {},
    fetchInvoices: async () => ({ invoices: [{ id: '11827', status: 0, balance: 100,
      issuedAt: '2026-10-19', dueAt: '2026-11-19', clientDocument: '35820448008110' }],
      pagination: { hasMore: false } }),
    listBlockedInvoiceIds: async () => ['11827'],
    getCompletedBillingEvents: async () => new Set(),
    savePendingBatch: async (records) => { queued.push(...records); },
    emailConfig: { fromName: 'TWT', fromEmail: 'faturamento@twt.com.br' },
    transport: {}
  });
  assert.deepEqual(queued, []);
  assert.equal(result.blocked, 1);
});

test('registra em um único comando todas as faturas descobertas', async () => {
  const calls = [];
  const records = [
    queuedRecord({ id: '11839', clientDocument: '35820448008110' }, '2026-09-28T13:02:30Z'),
    queuedRecord({ id: '11840', clientDocument: '41870054000276' }, '2026-09-28T13:02:29Z')
  ];
  await savePendingBatch(records, async (...args) => {
    calls.push(args);
    return 2;
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'HSET');
  assert.equal(calls[0][2], '11839');
  assert.equal(calls[0][4], '11840');
  assert.equal(JSON.parse(calls[0][3]).reason, 'queued');
  assert.equal(JSON.parse(calls[0][5]).attempts, 0);
});

test('remove pendências históricas adiadas em um único comando', async () => {
  const calls = [];
  await removePendingBatch(['11770', '11770', '11771'], async (...args) => {
    calls.push(args);
    return 2;
  });
  assert.deepEqual(calls, [[
    'HDEL',
    'faturamento:cobranca:doccob-pendente:v1',
    '11770',
    '11771'
  ]]);
});

test('marca e consulta eventos concluídos sem misturar etapas da mesma fatura', async () => {
  const values = new Map();
  const command = async (operation, _key, ...args) => {
    if (operation === 'HSET') {
      values.set(args[0], args[1]);
      return 1;
    }
    if (operation === 'HMGET') return args.map((field) => values.get(field) || null);
    throw new Error(`Comando inesperado: ${operation}`);
  };
  await markBillingEventCompleted(
    EVENT_TYPES.initial,
    '11840',
    { completedAt: '2026-09-28T14:00:00Z' },
    command
  );
  const completed = await getCompletedBillingEvents([
    { event: EVENT_TYPES.initial, invoiceId: '11840' },
    { event: EVENT_TYPES.reminder, invoiceId: '11840' }
  ], command);
  assert.equal(completed.has(completedEventField(EVENT_TYPES.initial, '11840')), true);
  assert.equal(completed.has(completedEventField(EVENT_TYPES.reminder, '11840')), false);
});

test('persiste toda a descoberta antes de limitar o lote de processamento', async () => {
  const queued = [];
  const pendingUpdates = [];
  const scanOrder = [];
  let bankChecked = false;
  const now = new Date();
  const today = logDate(now);
  const invoices = [
    { id: '11839', status: 0, balance: 470.29, issuedAt: addDays(today, -1), dueAt: addDays(today, 60), clientDocument: '35820448008110' },
    { id: '11840', status: 0, balance: 1385.65, issuedAt: today, dueAt: addDays(today, 15), clientDocument: '41870054000276' }
  ];
  const result = await runBillingCollection({
    source: 'automatic',
    runId: 'execucao-lote',
    currentTime: now,
    now: () => now,
    config: { maxInvoices: 1, maxPages: 1, deadlineMs: 55000 },
    listPending: async () => {
      assert.equal(bankChecked, true);
      return [];
    },
    getBillingQueueCursor: async () => 0,
    getRecentIssuedCursor: async () => ({ from: '', skip: 0 }),
    getOpenInvoiceCursor: async () => 0,
    getReconciliationCursor: async () => 0,
    saveRecentIssuedCursor: async () => {},
    saveOpenInvoiceCursor: async () => {},
    saveReconciliationCursor: async () => {},
    saveBillingQueueCursor: async () => {},
    reconcileBankPayments: async () => {
      bankChecked = true;
      return { checked: 0, settled: 0, alreadySettled: 0, pending: 0, errors: [] };
    },
    fetchInvoices: async (filters) => {
      assert.equal(bankChecked, true);
      scanOrder.push(filters['emissao[gte]'] ? 'recentes' : 'abertas');
      return {
        invoices: filters['emissao[gte]'] || Object.keys(filters).every((key) => ['status', 'limit', 'skip'].includes(key))
          ? invoices
          : [],
        pagination: { hasMore: false }
      };
    },
    fetchPendingInvoice: async ({ id }) => ({
      invoices: invoices.filter((invoice) => String(invoice.id) === String(id))
    }),
    listBlockedInvoiceIds: async () => [],
    getCompletedBillingEvents: async () => new Set(),
    getInvoiceBlock: async () => null,
    savePendingBatch: async (records) => { queued.push(...records); },
    savePending: async (record) => { pendingUpdates.push(record); },
    removePending: async () => {},
    addLog: async () => {},
    markBillingEventCompleted: async () => {},
    findDoccobForInvoice: async () => null,
    getCategory: async () => null,
    emailConfig: { fromName: 'TWT', fromEmail: 'faturamento@twt.com.br' },
    transport: {}
  });
  assert.deepEqual(queued.map((record) => record.invoiceId), ['11839', '11840']);
  assert.deepEqual(scanOrder, ['recentes', 'abertas']);
  assert.equal(pendingUpdates[0].invoiceId, '11839');
  assert.equal(pendingUpdates[0].reason, 'doccob');
  assert.equal(result.processed, 1);
  assert.equal(result.remaining, 1);
  assert.equal(result.stoppedByLimit, true);
});

test('prioriza emissões em 72h e só agenda avisos elegíveis da lista de abertas', async () => {
  const now = new Date('2026-10-17T15:00:00Z');
  const queued = [];
  const calls = [];
  const invoice = (id, issuedAt, dueAt) => ({
    id, status: 0, balance: 100, issuedAt, dueAt, clientDocument: '41870054000276'
  });
  const recent = [
    invoice('recent', '2026-10-14', '2026-11-17'),
    invoice('old', '2026-10-13', '2026-11-17')
  ];
  const open = [
    invoice('reminder', '2026-09-01', '2026-10-19'),
    invoice('overdue', '2026-09-01', '2026-10-14'),
    invoice('distant', '2026-09-01', '2026-11-17')
  ];
  const result = await runBillingCollection({
    currentTime: now,
    now: () => now,
    config: { maxInvoices: 0, maxPages: 1, deadlineMs: 55000 },
    listPending: async () => [],
    getRecentIssuedCursor: async () => ({ from: '2026-10-13', skip: 100 }),
    getOpenInvoiceCursor: async () => 0,
    saveRecentIssuedCursor: async (cursor) => { assert.deepEqual(cursor, { from: '2026-10-14', skip: 0 }); },
    saveOpenInvoiceCursor: async (skip) => { assert.equal(skip, 0); },
    reconcileBankPayments: async () => ({ checked: 0, settled: 0, alreadySettled: 0, pending: 0, errors: [] }),
    fetchInvoices: async (filters) => {
      calls.push(filters);
      return {
        invoices: filters['emissao[gte]'] ? recent : open,
        pagination: { hasMore: Boolean(filters['emissao[gte]'] && filters.skip === 0) }
      };
    },
    listBlockedInvoiceIds: async () => [],
    getCompletedBillingEvents: async () => new Set(),
    savePendingBatch: async (records) => { queued.push(...records); },
    emailConfig: { fromName: 'TWT', fromEmail: 'faturamento@twt.com.br' },
    transport: {}
  });
  assert.deepEqual(calls.map((filters) => filters['emissao[gte]'] ? 'recentes' : 'abertas'),
    ['recentes', 'recentes', 'abertas']);
  assert.deepEqual(calls.map((filters) => filters.skip), [0, 100, 0]);
  assert.equal(calls[0]['emissao[gte]'], '2026-10-14');
  assert.equal(calls[0]['emissao[lte]'], '2026-10-17');
  assert.deepEqual(queued.map((record) => record.invoiceId), ['recent', 'reminder', 'overdue']);
  assert.equal(result.scanned, 3);
});

test('continuação drena somente itens ainda não examinados sem repetir a varredura', async () => {
  const pendingUpdates = [];
  const now = new Date();
  let scanCalls = 0;
  let scanCursorSaves = 0;
  let queueCursorSaves = 0;
  const result = await runBillingCollection({
    source: 'manual',
    runId: 'continuacao-lote',
    continuation: true,
    currentTime: now,
    now: () => now,
    config: { maxInvoices: 1, maxPages: 1, deadlineMs: 55000 },
    listPending: async () => [
      { invoiceId: '11839', reason: 'queued', lastRunId: 'continuacao-lote', clientCnpj: '35820448008110', issuedAt: '2026-09-28', dueAt: '2026-11-27' },
      { invoiceId: '11840', reason: 'queued', lastRunId: 'continuacao-lote', clientCnpj: '41870054000276', issuedAt: '2026-09-28', dueAt: '2026-10-13' },
      { invoiceId: '11841', reason: 'queued', lastRunId: 'execucao-antiga', clientCnpj: '41870054000276', issuedAt: '2026-09-28', dueAt: '2026-10-13' },
      { invoiceId: '11838', reason: 'doccob', clientCnpj: '35640442000187', issuedAt: '2026-09-28', dueAt: '2026-10-13' }
    ],
    getBillingQueueCursor: async () => 19,
    getRecentIssuedCursor: async () => ({ from: '', skip: 100 }),
    getOpenInvoiceCursor: async () => 100,
    getReconciliationCursor: async () => 100,
    saveRecentIssuedCursor: async () => { scanCursorSaves += 1; },
    saveOpenInvoiceCursor: async () => { scanCursorSaves += 1; },
    saveReconciliationCursor: async () => { scanCursorSaves += 1; },
    saveBillingQueueCursor: async () => { queueCursorSaves += 1; },
    reconcileBankPayments: async () => ({ checked: 0, settled: 0, alreadySettled: 0, pending: 0, errors: [] }),
    fetchInvoices: async () => {
      scanCalls += 1;
      throw new Error('A continuação não deve consultar novamente a Brudam.');
    },
    fetchPendingInvoice: async ({ id }) => ({
      invoices: [{
        id: String(id),
        status: 0,
        statusLabel: 'Em aberto',
        balance: 100,
        clientDocument: '41870054000276'
      }]
    }),
    listBlockedInvoiceIds: async () => [],
    getCompletedBillingEvents: async () => new Set(),
    getInvoiceBlock: async () => null,
    savePendingBatch: async () => {
      throw new Error('Itens da continuação já devem estar registrados.');
    },
    savePending: async (record) => { pendingUpdates.push(record); },
    removePending: async () => {},
    addLog: async () => {},
    markBillingEventCompleted: async () => {},
    findDoccobForInvoice: async () => null,
    getCategory: async () => null,
    emailConfig: { fromName: 'TWT', fromEmail: 'faturamento@twt.com.br' },
    transport: {}
  });
  assert.equal(scanCalls, 0);
  assert.equal(scanCursorSaves, 0);
  assert.equal(queueCursorSaves, 0);
  assert.equal(result.continuation, true);
  assert.equal(result.scanned, 2);
  assert.equal(result.processed, 1);
  assert.equal(result.remaining, 1);
  assert.equal(result.stoppedByLimit, true);
  assert.equal(pendingUpdates.length, 1);
  assert.equal(pendingUpdates[0].reason, 'doccob');
  assert.notEqual(pendingUpdates[0].invoiceId, '11838');
});

test('verificação normal preserva fila descoberta e ignora pendências técnicas acumuladas', async () => {
  const now = new Date();
  let scanCalls = 0;
  let pendingLookups = 0;
  const removedQueued = [];
  const pendingUpdates = [];
  const result = await runBillingCollection({
    source: 'manual',
    runId: 'somente-janelas',
    currentTime: now,
    now: () => now,
    config: { maxInvoices: 5, maxPages: 1, deadlineMs: 55000 },
    listPending: async () => [
      {
        invoiceId: '11347',
        reason: 'doccob',
        clientCnpj: '35820448009516',
        issuedAt: '2026-06-11',
        dueAt: '2026-08-10'
      },
      {
        invoiceId: '11000', reason: 'queued', lastRunId: 'execucao-antiga',
        issuedAt: logDate(now), dueAt: addDays(logDate(now), 20)
      }
    ],
    removePendingBatch: async (invoiceIds) => { removedQueued.push(...invoiceIds); },
    getRecentIssuedCursor: async () => ({ from: '', skip: 0 }),
    getOpenInvoiceCursor: async () => 0,
    saveRecentIssuedCursor: async () => {},
    saveOpenInvoiceCursor: async () => {},
    reconcileBankPayments: async () => ({ checked: 0, settled: 0, alreadySettled: 0, pending: 0, errors: [] }),
    fetchInvoices: async () => {
      scanCalls += 1;
      return { invoices: [], pagination: { hasMore: false } };
    },
    fetchPendingInvoice: async () => {
      pendingLookups += 1;
      return { invoices: [{
        id: '11000', status: 0, balance: 100, issuedAt: logDate(now),
        dueAt: addDays(logDate(now), 20), clientDocument: '41870054000276'
      }] };
    },
    listBlockedInvoiceIds: async () => [],
    getCompletedBillingEvents: async () => new Set(),
    getInvoiceBlock: async () => null,
    savePending: async (record) => { pendingUpdates.push(record); },
    findDoccobForInvoice: async () => null,
    getCategory: async () => null,
    emailConfig: { fromName: 'TWT', fromEmail: 'faturamento@twt.com.br' },
    transport: {}
  });
  assert.equal(scanCalls, 2);
  assert.equal(pendingLookups, 1);
  assert.deepEqual(removedQueued, []);
  assert.equal(pendingUpdates[0].reason, 'doccob');
  assert.equal(result.processed, 1);
  assert.equal(result.reconciled, 0);
});

test('rodada automática seguinte processa o item restante mesmo sem nova descoberta na Brudam', async () => {
  const firstDay = '2026-10-08';
  const invoices = ['12001', '12002'].map((id) => ({
    id, status: 0, balance: 100, issuedAt: firstDay,
    dueAt: '2026-11-08', clientDocument: '41870054000276'
  }));
  const pending = new Map();
  const processed = [];
  const dependencies = {
    source: 'automatic',
    config: { maxInvoices: 1, maxPages: 1, deadlineMs: 55000 },
    listPending: async () => [...pending.values()],
    getRecentIssuedCursor: async () => ({ from: '', skip: 0 }),
    getOpenInvoiceCursor: async () => 0,
    saveRecentIssuedCursor: async () => {},
    saveOpenInvoiceCursor: async () => {},
    reconcileBankPayments: async () => ({ checked: 0, settled: 0, alreadySettled: 0, pending: 0, errors: [] }),
    fetchInvoices: async (filters) => ({
      invoices: filters['emissao[gte]'] && firstDay >= filters['emissao[gte]'] ? invoices : [],
      pagination: { hasMore: false }
    }),
    fetchPendingInvoice: async ({ id }) => ({
      invoices: invoices.filter((invoice) => invoice.id === String(id))
    }),
    listBlockedInvoiceIds: async () => [],
    getCompletedBillingEvents: async () => new Set(),
    getInvoiceBlock: async () => null,
    savePendingBatch: async (records) => records.forEach((record) => pending.set(record.invoiceId, record)),
    savePending: async (record) => {
      pending.set(record.invoiceId, record);
      processed.push(record.invoiceId);
    },
    removePending: async (invoiceId) => { pending.delete(String(invoiceId)); },
    addLog: async () => {},
    markBillingEventCompleted: async () => {},
    findDoccobForInvoice: async () => null,
    getCategory: async () => null,
    emailConfig: { fromName: 'TWT', fromEmail: 'faturamento@twt.com.br' },
    transport: {}
  };
  const first = await runBillingCollection({
    ...dependencies, runId: 'primeira',
    currentTime: new Date('2026-10-08T12:00:00Z')
  });
  assert.equal(first.remaining, 1);
  assert.equal(pending.get('12002').reason, 'queued');
  const second = await runBillingCollection({
    ...dependencies, runId: 'segunda',
    currentTime: new Date('2026-10-09T12:00:00Z')
  });
  assert.equal(second.processed, 1);
  // A fatura anterior ainda está na janela de 72h e poderá ser revalidada
  // numa próxima rodada; a fila antiga deve ter sido processada primeiro.
  assert.equal(second.remaining, 1);
  assert.deepEqual(processed, ['12001', '12002']);
  assert.equal(pending.get('12002').reason, 'doccob');
});

test('atualização da Central remove primeiro faturas liquidadas, inclusive falhas vindas só do log', async () => {
  const now = new Date();
  const removed = [];
  const completed = [];
  let documentLookups = 0;
  const result = await refreshBillingPending({
    runId: 'atualizacao-pendencias',
    currentTime: now,
    now: () => now,
    config: { maxInvoices: 5, maxPages: 1, deadlineMs: 55000 },
    listPending: async () => [{
      invoiceId: '11347',
      reason: 'doccob',
      clientCnpj: '35820448009516',
      issuedAt: '2026-06-11',
      dueAt: '2026-08-10'
    }],
    issueRecords: [{ invoiceId: '11265', type: 'email' }],
    fetchPendingInvoice: async ({ id }) => ({
      invoices: [{
        id: String(id),
        status: 1,
        statusLabel: 'Liquidada',
        balance: 0,
        clientDocument: id === '11347' ? '35820448009516' : '11280282000144'
      }]
    }),
    pendingRefreshIntervalMs: 0,
    listBlockedInvoiceIds: async () => [],
    removePending: async (invoiceId) => { removed.push(String(invoiceId)); },
    markBillingEventCompleted: async (event, invoiceId) => {
      completed.push(`${event}:${invoiceId}`);
    },
    findDoccobForInvoice: async () => { documentLookups += 1; },
    emailConfig: { fromName: 'TWT', fromEmail: 'faturamento@twt.com.br' },
    transport: {}
  });
  assert.deepEqual(removed, ['11347']);
  assert.deepEqual(result.settledInvoiceIds, ['11265', '11347']);
  assert.equal(result.settledInvoices, 2);
  assert.equal(result.processed, 2);
  assert.equal(documentLookups, 0);
  assert.equal(result.errors.length, 0);
  assert.equal(completed.length, 6);
  assert.equal(completed.includes('overdue:11347'), true);
  assert.equal(completed.includes('initial:11265'), true);
});

test('atualização da Central reprocessa uma pendência aberta depois de conferir o status', async () => {
  const now = new Date();
  const removed = [];
  const recipients = [];
  const stages = [];
  const result = await refreshBillingPending({
    runId: 'revalidacao-com-timeout',
    currentTime: now,
    now: () => now,
    config: { maxInvoices: 5, maxPages: 1, deadlineMs: 55000 },
    listPending: async () => [{
      invoiceId: '11578',
      reason: 'contacts',
      clientCnpj: '30455661001900',
      clientName: 'ELECNOR DO BRASIL LTDA',
      issuedAt: '2026-09-28',
      dueAt: '2099-10-30'
    }],
    fetchPendingInvoice: async () => {
      stages.push('status');
      return { invoices: [{
        id: '11578',
        status: 0,
        statusLabel: 'Em aberto',
        balance: 100,
        clientDocument: '30455661001900'
      }] };
    },
    pendingRefreshIntervalMs: 0,
    listBlockedInvoiceIds: async () => [],
    getInvoiceBlock: async () => null,
    savePending: async () => {},
    removePending: async (invoiceId) => { removed.push(String(invoiceId)); },
    addLog: async () => {},
    markBillingEventCompleted: async () => {},
    findDoccobForInvoice: async () => { stages.push('doccob'); return {}; },
    getCategory: async () => ({
      contacts: [{
        id: 'contato-elecnor',
        firstName: 'Isadora',
        lastName: 'Souza',
        email: 'isadora.souza@elecnor.com',
        enabled: true
      }]
    }),
    getDelivery: async () => null,
    claimDelivery: async () => true,
    releaseDeliveryClaim: async () => true,
    saveDelivery: async () => {},
    saveDeliveryReference: async () => {},
    fetchInvoicePdfData: async () => invoiceData({ type: 'ted_doc' }),
    buildInvoicePdf: async () => Buffer.from('fatura'),
    sendBillingEmail: async ({ contact }) => {
      recipients.push(contact.email);
      return { messageId: 'timeout-recuperado', accepted: [contact.email], rejected: [] };
    },
    emailConfig: {
      fromName: 'TWT',
      fromEmail: 'faturamento@twt.com.br',
      alertEmail: ''
    },
    transport: {}
  });
  assert.deepEqual(stages, ['status', 'status', 'doccob', 'status']);
  assert.equal(result.errors.length, 0);
  assert.equal(result.processed, 1);
  assert.equal(result.sent, 1);
  assert.equal(result.resolved, 1);
  assert.deepEqual(recipients, ['isadora.souza@elecnor.com']);
  assert.deepEqual(removed, ['11578']);
});

const processorContext = (overrides = {}) => {
  const summary = {
    pendingDoccob: 0,
    waitingContacts: 0,
    alreadySent: 0,
    sent: 0,
    review: 0
  };
  return {
    now: () => new Date('2026-09-10T12:00:00Z'),
    summary,
    pendingByInvoice: new Map(),
    emailConfig: { fromName: 'TWT', fromEmail: 'faturamento@twt.com.br', alertEmail: 'adriano@twt.com.br' },
    transport: {},
    findDoccobForInvoice: async () => ({}),
    fetchPendingInvoice: async ({ id }) => ({
      invoices: [{
        id: String(id),
        status: 0,
        statusLabel: 'Em aberto',
        balance: 100,
        clientDocument: '11280282000144'
      }]
    }),
    fetchInvoicePdfData: async () => invoiceData({ type: 'ted_doc' }),
    buildInvoicePdf: async () => Buffer.from('fatura'),
    resolveInvoiceCteKeys: async () => ({ cteKeys: [] }),
    fetchCteXmls: async () => [],
    parseCteXml: (xml) => xml,
    buildDactePdf: async () => Buffer.from('dactes'),
    issueInvoiceNfse: async () => ({ status: 'issued' }),
    getIssuedNfseXml: async () => ({ xml: '<NFSe />' }),
    buildDanfsePdf: async () => Buffer.from('danfse'),
    generateInvoiceBankSlip: async () => ({ status: 'ready' }),
    getInvoiceBankSlipPdf: async () => Buffer.from('boleto'),
    sendBillingEmail: async () => ({ messageId: 'm-1', accepted: [], rejected: [] }),
    getCategory: async () => ({ contacts: [{ id: '1', firstName: 'Maria', lastName: '', email: 'maria@example.com' }] }),
    savePending: async () => {},
    removePending: async () => {},
    getDelivery: async () => null,
    claimDelivery: async () => true,
    releaseDeliveryClaim: async () => true,
    saveDelivery: async () => {},
    saveDeliveryReference: async () => {},
    addLog: async () => {},
    markBillingEventCompleted: async () => {},
    ...overrides
  };
};

test('libera somente a reserva de envio ainda em processamento e com o mesmo identificador', async () => {
  const field = deliveryField(EVENT_TYPES.initial, '11756', 'maria@example.com');
  const records = new Map([[field, { state: 'processing', claimId: 'reserva-certa' }]]);
  const command = async (operation, _script, keyCount, key, selectedField, claimId) => {
    assert.equal(operation, 'EVAL');
    assert.equal(keyCount, '1');
    assert.equal(key, KEYS.deliveries);
    const current = records.get(selectedField);
    if (current?.state !== 'processing' || current.claimId !== claimId) return 0;
    records.delete(selectedField);
    return 1;
  };
  assert.equal(await releaseDeliveryClaim(
    EVENT_TYPES.initial, '11756', 'maria@example.com', 'outra-reserva', command
  ), false);
  assert.equal(records.has(field), true);
  assert.equal(await releaseDeliveryClaim(
    EVENT_TYPES.initial, '11756', 'maria@example.com', 'reserva-certa', command
  ), true);
  records.set(field, { state: 'sent', claimId: 'reserva-certa' });
  assert.equal(await releaseDeliveryClaim(
    EVENT_TYPES.initial, '11756', 'maria@example.com', 'reserva-certa', command
  ), false);
  assert.equal(records.get(field).state, 'sent');
});

test('falha antes do SMTP libera a reserva e a próxima rodada envia sem duplicar', async () => {
  const deliveries = new Map();
  const pending = new Map();
  const logs = [];
  let references = 0;
  let smtpCalls = 0;
  const context = processorContext({
    emailConfig: { fromName: 'TWT', fromEmail: 'faturamento@twt.com.br', alertEmail: '' },
    getDelivery: async (_event, _invoiceId, email) => deliveries.get(email) || null,
    claimDelivery: async (_event, _invoiceId, email, record) => {
      if (deliveries.has(email)) return false;
      deliveries.set(email, record);
      return true;
    },
    releaseDeliveryClaim: async (_event, _invoiceId, email, claimId) => {
      const current = deliveries.get(email);
      if (current?.state !== 'processing' || current.claimId !== claimId) return false;
      deliveries.delete(email);
      return true;
    },
    saveDelivery: async (_event, _invoiceId, email, record) => { deliveries.set(email, record); },
    saveDeliveryReference: async () => {
      references += 1;
      if (references === 1) throw new Error('Falha temporária no controle de referências.');
    },
    savePending: async (record) => { pending.set(record.invoiceId, record); },
    removePending: async (invoiceId) => { pending.delete(String(invoiceId)); },
    addLog: async (record) => { logs.push(record); },
    sendBillingEmail: async ({ contact }) => {
      smtpCalls += 1;
      return { messageId: 'm-ok', accepted: [contact.email], rejected: [] };
    }
  });
  const task = {
    event: EVENT_TYPES.initial,
    invoice: { id: '11756', clientDocument: '11280282000144', client: 'BHZ' },
    context
  };
  await processInvoiceEvent(task);
  assert.equal(smtpCalls, 0);
  assert.equal(deliveries.size, 0);
  assert.equal(pending.get('11756').reason, 'email_retry');
  assert.equal(logs[0].status, 'error');
  assert.equal(logs[0].deliveryStage, 'reference');
  assert.equal(logs[0].retryable, true);
  assert.match(logs[0].message, /não aceito/i);

  await processInvoiceEvent(task);
  await processInvoiceEvent(task);
  assert.equal(smtpCalls, 1);
  assert.equal(deliveries.get('maria@example.com').state, 'sent');
  assert.equal(pending.size, 0);
  assert.deepEqual(logs.map((record) => record.status), ['error', 'submitted']);
});

test('pendência de e-mail não aceito aparece como nova tentativa, não como falha genérica', () => {
  const issues = buildUnifiedIssues({
    pending: [{
      invoiceId: '11756', reason: 'email_retry', clientCnpj: '11280282000144',
      message: 'Falha na autenticação SMTP.'
    }]
  });
  assert.equal(issues[0].type, 'email');
  assert.equal(issues[0].action, 'logs');
  assert.match(issues[0].title, /nova tentativa/i);
});

test('rejeição na autenticação SMTP permite nova tentativa, mas timeout após DATA exige conferência', async () => {
  for (const [command, expectedStatus, expectedRelease] of [
    ['AUTH PLAIN', 'error', true],
    ['DATA', 'review', false]
  ]) {
    const deliveries = new Map();
    const logs = [];
    let released = 0;
    const context = processorContext({
      emailConfig: { fromName: 'TWT', fromEmail: 'faturamento@twt.com.br', alertEmail: '' },
      getDelivery: async (_event, _invoiceId, email) => deliveries.get(email) || null,
      claimDelivery: async (_event, _invoiceId, email, record) => {
        deliveries.set(email, record);
        return true;
      },
      releaseDeliveryClaim: async (_event, _invoiceId, email) => {
        released += 1;
        deliveries.delete(email);
        return true;
      },
      saveDelivery: async (_event, _invoiceId, email, record) => { deliveries.set(email, record); },
      savePending: async () => {},
      addLog: async (record) => { logs.push(record); },
      sendBillingEmail: async () => {
        throw Object.assign(new Error('Falha SMTP de teste.'), { code: 'ETIMEDOUT', command });
      }
    });
    await processInvoiceEvent({
      event: EVENT_TYPES.initial,
      invoice: { id: '11756', clientDocument: '11280282000144', client: 'BHZ' },
      context
    });
    assert.equal(logs[0].status, expectedStatus);
    assert.equal(logs[0].diagnostic.command, command);
    assert.equal(released > 0, expectedRelease);
    assert.equal(deliveries.has('maria@example.com'), !expectedRelease);
  }
});

test('erro no log após aceite não reclassifica o e-mail enviado nem permite duplicidade', async () => {
  const deliveries = new Map();
  let sent = 0;
  let logCalls = 0;
  const context = processorContext({
    emailConfig: { fromName: 'TWT', fromEmail: 'faturamento@twt.com.br', alertEmail: '' },
    getDelivery: async (_event, _invoiceId, email) => deliveries.get(email) || null,
    claimDelivery: async (_event, _invoiceId, email, record) => {
      deliveries.set(email, record);
      return true;
    },
    saveDelivery: async (_event, _invoiceId, email, record) => { deliveries.set(email, record); },
    addLog: async () => { logCalls += 1; throw new Error('Falha no log.'); },
    sendBillingEmail: async ({ contact }) => {
      sent += 1;
      return { messageId: 'm-ok', accepted: [contact.email], rejected: [] };
    }
  });
  const task = {
    event: EVENT_TYPES.initial,
    invoice: { id: '11756', clientDocument: '11280282000144', client: 'BHZ' },
    context
  };
  await processInvoiceEvent(task);
  await processInvoiceEvent(task);
  assert.equal(sent, 1);
  assert.equal(logCalls, 2);
  assert.equal(deliveries.get('maria@example.com').state, 'sent');
  assert.equal(context.summary.review, 0);
});

test('falha ao gravar estado depois do aceite mantém a trava e registra a etapa correta', async () => {
  const deliveries = new Map();
  const logs = [];
  let smtpCalls = 0;
  let stateCalls = 0;
  let releases = 0;
  const context = processorContext({
    emailConfig: { fromName: 'TWT', fromEmail: 'faturamento@twt.com.br', alertEmail: '' },
    getDelivery: async (_event, _invoiceId, email) => deliveries.get(email) || null,
    claimDelivery: async (_event, _invoiceId, email, record) => {
      deliveries.set(email, record);
      return true;
    },
    releaseDeliveryClaim: async () => { releases += 1; return true; },
    saveDelivery: async (_event, _invoiceId, email, record) => {
      stateCalls += 1;
      if (stateCalls <= 2) throw new Error('Redis indisponível após o SMTP.');
      deliveries.set(email, record);
    },
    addLog: async (record) => { logs.push(record); },
    sendBillingEmail: async ({ contact }) => {
      smtpCalls += 1;
      return { messageId: 'm-aceito', accepted: [contact.email], rejected: [] };
    }
  });
  const task = {
    event: EVENT_TYPES.initial,
    invoice: { id: '11756', clientDocument: '11280282000144', client: 'BHZ' },
    context
  };
  await processInvoiceEvent(task);
  await processInvoiceEvent(task);
  assert.equal(smtpCalls, 1);
  assert.equal(releases, 0);
  assert.equal(deliveries.get('maria@example.com').state, 'review');
  assert.equal(deliveries.get('maria@example.com').smtpAccepted, true);
  assert.equal(logs[0].status, 'review');
  assert.equal(logs[0].deliveryStage, 'persistence');
  assert.equal(logs[0].messageId, 'm-aceito');
});

test('mantém a fatura na fila enquanto o DOCCOB não chegou', async () => {
  const saved = [];
  const context = processorContext({
    findDoccobForInvoice: async () => null,
    savePending: async (record) => saved.push(record)
  });
  await processInvoiceEvent({
    event: EVENT_TYPES.initial,
    invoice: { id: '11756', clientDocument: '11280282000144', client: 'BHZ' },
    context
  });
  assert.equal(saved.length, 1);
  assert.equal(saved[0].reason, 'doccob');
  assert.equal(context.summary.pendingDoccob, 1);
});

test('fatura bloqueada não busca DOCCOB nem inicia envio', async () => {
  const calls = [];
  const context = processorContext({
    getInvoiceBlock: async () => ({ invoiceId: '11756', blocked: true }),
    findDoccobForInvoice: async () => { calls.push('doccob'); },
    fetchInvoicePdfData: async () => { calls.push('fatura'); },
    sendBillingEmail: async () => { calls.push('email'); }
  });
  const result = await processInvoiceEvent({
    event: EVENT_TYPES.initial,
    invoice: { id: '11756', clientDocument: '11280282000144', client: 'BHZ' },
    context
  });
  assert.deepEqual(result, { skipped: 'blocked' });
  assert.deepEqual(calls, []);
  assert.equal(context.summary.blocked, 1);
});

test('fatura liquidada é barrada dentro do processamento antes de documentos e e-mail', async () => {
  const calls = [];
  const removed = [];
  const completed = [];
  const context = processorContext({
    pendingByInvoice: new Map([['11347', { invoiceId: '11347', reason: 'doccob' }]]),
    fetchPendingInvoice: async () => ({
      invoices: [{
        id: '11347',
        status: '1',
        statusLabel: 'Liquidada',
        balance: 0,
        clientDocument: '35820448009516'
      }]
    }),
    removePending: async (invoiceId) => { removed.push(String(invoiceId)); },
    markBillingEventCompleted: async (event, invoiceId) => {
      completed.push(`${event}:${invoiceId}`);
    },
    findDoccobForInvoice: async () => { calls.push('doccob'); },
    fetchInvoicePdfData: async () => { calls.push('fatura'); },
    generateInvoiceBankSlip: async () => { calls.push('boleto'); },
    sendBillingEmail: async () => { calls.push('email'); }
  });

  const result = await processInvoiceEvent({
    event: EVENT_TYPES.overdue,
    invoice: {
      id: '11347',
      clientDocument: '35820448009516',
      client: 'BAU WHITE MARTINS',
      balance: 2135.4,
      status: 0
    },
    context
  });

  assert.deepEqual(result, { skipped: 'settled' });
  assert.deepEqual(calls, []);
  assert.deepEqual(removed, ['11347']);
  assert.deepEqual(completed.sort(), [
    'initial:11347',
    'overdue:11347',
    'reminder:11347'
  ]);
  assert.equal(context.pendingByInvoice.has('11347'), false);
  assert.equal(context.summary.settledInvoices, 1);
});

test('mudança para liquidada durante a preparação bloqueia o SMTP', async () => {
  const calls = [];
  const removed = [];
  let financialChecks = 0;
  const context = processorContext({
    pendingByInvoice: new Map([['11347', { invoiceId: '11347', reason: 'processing_error' }]]),
    fetchPendingInvoice: async () => {
      financialChecks += 1;
      return {
        invoices: [{
          id: '11347',
          status: financialChecks === 1 ? 0 : 1,
          statusLabel: financialChecks === 1 ? 'Em aberto' : 'Liquidada',
          balance: financialChecks === 1 ? 2135.4 : 0,
          clientDocument: '35820448009516'
        }]
      };
    },
    removePending: async (invoiceId) => { removed.push(String(invoiceId)); },
    buildInvoicePdf: async () => { calls.push('pdf'); return Buffer.from('fatura'); },
    claimDelivery: async () => { calls.push('reserva'); return true; },
    sendBillingEmail: async () => { calls.push('email'); }
  });

  const result = await processInvoiceEvent({
    event: EVENT_TYPES.overdue,
    invoice: {
      id: '11347',
      clientDocument: '35820448009516',
      client: 'BAU WHITE MARTINS',
      balance: 2135.4,
      status: 0
    },
    context
  });

  assert.deepEqual(result, { skipped: 'settled' });
  assert.equal(financialChecks, 2);
  assert.deepEqual(calls, ['pdf']);
  assert.deepEqual(removed, ['11347']);
  assert.equal(context.summary.sent, 0);
});

test('falha ao confirmar estado financeiro impede qualquer envio', async () => {
  const calls = [];
  const context = processorContext({
    fetchPendingInvoice: async () => {
      throw Object.assign(new Error('timeout'), { code: 'ERRO_PERMANENTE' });
    },
    findDoccobForInvoice: async () => { calls.push('doccob'); },
    sendBillingEmail: async () => { calls.push('email'); }
  });

  await assert.rejects(
    processInvoiceEvent({
      event: EVENT_TYPES.initial,
      invoice: { id: '11347', clientDocument: '35820448009516' },
      context
    }),
    (error) => {
      assert.equal(error.code, 'BILLING_FINANCIAL_STATUS_UNCONFIRMED');
      assert.equal(error.statusCode, 503);
      return true;
    }
  );
  assert.deepEqual(calls, []);
});

test('fatura anterior ao corte para antes de criar um novo boleto', async () => {
  const calls = [];
  const removed = [];
  const context = processorContext({
    findDoccobForInvoice: async () => ({
      invoice: { issuerCnpj: '09123137000108', issuedAt: '2026-09-15' }
    }),
    fetchInvoicePdfData: async () => {
      calls.push('pdf-data');
      return {
        ...invoiceData({ type: 'boleto' }),
        invoice: {
          ...invoiceData().invoice,
          id: '11735',
          issuedAt: '2026-09-15',
          payment: { type: 'boleto' }
        },
        issuer: { document: '09123137000108' }
      };
    },
    generateInvoiceBankSlip: async () => {
      calls.push('boleto');
      throw Object.assign(new Error('Novo boleto bloqueado.'), {
        code: BANK_SLIP_CREATION_BLOCKED_CODE
      });
    },
    sendBillingEmail: async () => { calls.push('email'); },
    addLog: async () => { calls.push('log'); },
    removePending: async (invoiceId) => removed.push(String(invoiceId))
  });
  context.pendingByInvoice.set('11735', {
    invoiceId: '11735',
    reason: 'processing_error'
  });

  const result = await processInvoiceEvent({
    event: EVENT_TYPES.reminder,
    invoice: {
      id: '11735',
      clientDocument: '10629265000107',
      client: 'JTT LOG',
      issuedAt: '2026-09-15'
    },
    context
  });

  assert.deepEqual(result, { skipped: 'bank_slip_before_cutoff' });
  assert.deepEqual(calls, ['pdf-data', 'boleto']);
  assert.deepEqual(removed, ['11735']);
  assert.equal(context.pendingByInvoice.has('11735'), false);
  assert.equal(context.summary.skippedBankSlipCutoff, 1);
});

test('habilita a TWT no corte e envia fatura, boleto Bradesco e nota fiscal', async () => {
  const calls = [];
  const references = [];
  let sentInput;
  const context = processorContext({
    findDoccobForInvoice: async () => ({
      invoice: { issuerCnpj: '09123137000108', issuedAt: BANK_SLIP_CREATION_START_DATE },
      transports: []
    }),
    fetchInvoicePdfData: async () => ({
      ...invoiceData(),
      invoice: {
        ...invoiceData().invoice,
        id: '11780',
        issuedAt: BANK_SLIP_CREATION_START_DATE
      },
      issuer: { document: '09123137000108' }
    }),
    generateInvoiceBankSlip: async () => {
      calls.push('boleto');
      return { status: 'ready' };
    },
    getInvoiceBankSlipPdf: async () => {
      calls.push('boleto-pdf');
      return Buffer.from('boleto-bradesco');
    },
    issueInvoiceNfse: async () => {
      calls.push('nfse');
      return { status: 'issued' };
    },
    getIssuedNfseXml: async () => {
      calls.push('nfse-xml');
      return { xml: '<NFSe />' };
    },
    buildDanfsePdf: async (xml) => {
      assert.equal(xml, '<NFSe />');
      calls.push('danfse');
      return Buffer.from('nota-fiscal');
    },
    saveDeliveryReference: async (_reference, record) => references.push(record),
    sendBillingEmail: async (input) => {
      sentInput = input;
      return { messageId: 'm-twt', accepted: [input.contact.email], rejected: [] };
    }
  });

  await processInvoiceEvent({
    event: EVENT_TYPES.initial,
    invoice: {
      id: '11780',
      clientDocument: '11280282000144',
      client: 'BHZ',
      issuerDocument: '09123137000108',
      issuedAt: BANK_SLIP_CREATION_START_DATE
    },
    context
  });

  assert.deepEqual(calls, ['boleto', 'boleto-pdf', 'nfse', 'nfse-xml', 'danfse']);
  assert.equal(sentInput.dactePdf, null);
  assert.equal(sentInput.bankSlipPdf.toString(), 'boleto-bradesco');
  assert.equal(sentInput.nfsePdf.toString(), 'nota-fiscal');
  assert.deepEqual(references[0].emailPreview.attachments, [
    'fatura-11780.pdf',
    'nota-fiscal-fatura-11780.pdf',
    'boleto-fatura-11780.pdf'
  ]);
  assert.equal(context.summary.sent, 1);
});

test('considera a data de corte inclusiva para criação de boleto de qualquer emitente', () => {
  assert.equal(isBankSlipCreationEligible({
    issuedAt: '15/09/2026'
  }), false);
  assert.equal(isBankSlipCreationEligible({
    issuedAt: '16/09/2026'
  }), true);
  assert.equal(isBankSlipCreationEligible({ issuedAt: '2026-09-16' }), true);
});

test('registra se a pendência foi conferida manualmente ou pelo agendador', () => {
  const record = pendingRecord(
    { id: '11756', clientDocument: '11280282000144', client: 'BHZ' },
    { attempts: 2, firstSeenAt: '2026-09-10T12:00:00.000Z' },
    '2026-09-11T12:00:00.000Z',
    'doccob',
    '',
    { source: 'automatic', runId: 'execucao-1' }
  );
  assert.equal(record.attempts, 3);
  assert.equal(record.lastCheckSource, 'automatic');
  assert.equal(record.lastRunId, 'execucao-1');
});

test('trava execuções concorrentes da cobrança com expiração de segurança', async () => {
  const calls = [];
  const command = async (...args) => {
    calls.push(args);
    return args[0] === 'SET' ? 'OK' : 1;
  };
  assert.equal(await claimProcessingRun('execucao-1', command), true);
  await releaseProcessingRun('execucao-1', command);
  assert.deepEqual(calls[0].slice(-4), ['execucao-1', 'NX', 'EX', '90']);
  assert.equal(calls[1][0], 'EVAL');
  assert.equal(calls[1].at(-1), 'execucao-1');
});

test('fatura TED envia somente a fatura e não tenta gerar boleto', async () => {
  let boletoCalls = 0;
  let sentInput;
  const references = [];
  const logs = [];
  const context = processorContext({
    generateInvoiceBankSlip: async () => { boletoCalls += 1; },
    saveDeliveryReference: async (_reference, record) => references.push(record),
    addLog: async (record) => logs.push(record),
    sendBillingEmail: async (input) => {
      sentInput = input;
      return { messageId: 'm-1', accepted: ['maria@example.com'], rejected: [] };
    }
  });
  await processInvoiceEvent({
    event: EVENT_TYPES.initial,
    invoice: {
      id: '11756',
      clientDocument: '11280282000144',
      client: 'BHZ',
      issuedAt: '2026-09-15'
    },
    context
  });
  assert.equal(boletoCalls, 0);
  assert.equal(sentInput.bankSlipPdf, null);
  assert.deepEqual(references[0].emailPreview.attachments, ['fatura-11756.pdf']);
  assert.equal(logs[0].emailPreview.subject, 'Fatura : 11756 Vecto: 06/11/2026 - TWT LOG');
  assert.equal(context.summary.sent, 1);
});

test('não consulta novamente na Brudam uma fatura inicial já enviada', async () => {
  let invoiceLookups = 0;
  const removed = [];
  const context = processorContext({
    fetchInvoicePdfData: async () => {
      invoiceLookups += 1;
      throw new Error('A consulta não deveria ser executada.');
    },
    getDelivery: async (event, invoiceId, email) => (
      event === EVENT_TYPES.initial
      && invoiceId === '11779'
      && email === 'maria@example.com'
        ? { state: 'sent', sentAt: '2026-09-11T15:00:00.000Z' }
        : null
    ),
    removePending: async (invoiceId) => removed.push(String(invoiceId))
  });
  context.pendingByInvoice.set('11779', { invoiceId: '11779', reason: 'processing_error' });

  await processInvoiceEvent({
    event: EVENT_TYPES.initial,
    invoice: {
      id: '11779',
      clientDocument: '41870054000276',
      client: 'JIMI BRASIL'
    },
    context
  });

  assert.equal(invoiceLookups, 0);
  assert.deepEqual(removed, ['11779']);
  assert.equal(context.pendingByInvoice.has('11779'), false);
  assert.equal(context.summary.alreadySent, 1);
});

test('envia aviso de vencimento separado para o cliente e para Adriano', async () => {
  const recipients = [];
  const context = processorContext({
    sendBillingEmail: async ({ contact }) => {
      recipients.push(contact.email);
      return { messageId: `m-${recipients.length}`, accepted: [contact.email], rejected: [] };
    }
  });
  await processInvoiceEvent({
    event: EVENT_TYPES.reminder,
    invoice: { id: '11756', clientDocument: '11280282000144', client: 'BHZ' },
    context
  });
  assert.deepEqual(recipients, ['maria@example.com', 'adriano@twt.com.br']);
  assert.equal(context.summary.sent, 2);
});

test('não repete para Adriano um aviso antigo que já foi enviado em cópia', async () => {
  const recipients = [];
  const context = processorContext({
    getDelivery: async (event, _invoiceId, email) => (
      event === EVENT_TYPES.reminder && email === 'maria@example.com'
        ? { state: 'sent', sentAt: '2026-09-10T12:00:00.000Z' }
        : null
    ),
    sendBillingEmail: async ({ contact }) => {
      recipients.push(contact.email);
      return { messageId: 'inesperado', accepted: [contact.email], rejected: [] };
    }
  });
  await processInvoiceEvent({
    event: EVENT_TYPES.reminder,
    invoice: { id: '11756', clientDocument: '11280282000144', client: 'BHZ' },
    context
  });
  assert.deepEqual(recipients, []);
  assert.equal(context.summary.alreadySent, 1);
});

test('avisa Adriano mesmo quando ainda não existe destinatário do cliente', async () => {
  const recipients = [];
  const saved = [];
  const context = processorContext({
    getCategory: async () => null,
    savePending: async (record) => saved.push(record),
    sendBillingEmail: async ({ contact }) => {
      recipients.push(contact.email);
      return { messageId: 'm-alerta', accepted: [contact.email], rejected: [] };
    }
  });
  await processInvoiceEvent({
    event: EVENT_TYPES.overdue,
    invoice: { id: '11756', clientDocument: '11280282000144', client: 'BHZ' },
    context
  });
  assert.deepEqual(recipients, ['adriano@twt.com.br']);
  assert.equal(saved.at(-1).reason, 'contacts');
  assert.equal(context.pendingByInvoice.has('11756'), true);
});

test('fatura DSL envia todos os DACTEs em um único anexo', async () => {
  const cteKey = '43260797434690000129570000000151221704715130';
  let sentInput;
  const context = processorContext({
    findDoccobForInvoice: async () => ({
      invoice: { issuerCnpj: '97434690000129' },
      transports: [{ accessKey: cteKey }]
    }),
    fetchInvoicePdfData: async () => ({
      ...invoiceData({ type: 'ted_doc' }),
      issuer: { document: '97434690000129' }
    }),
    fetchCteXmls: async (keys) => {
      assert.deepEqual(keys, [cteKey]);
      return ['<cteProc />'];
    },
    parseCteXml: (xml) => ({ xml }),
    buildDactePdf: async (models) => {
      assert.equal(models.length, 1);
      return Buffer.from('dactes-dsl');
    },
    sendBillingEmail: async (input) => {
      sentInput = input;
      return { messageId: 'm-1', accepted: ['maria@example.com'], rejected: [] };
    }
  });
  await processInvoiceEvent({
    event: EVENT_TYPES.initial,
    invoice: { id: '11532', clientDocument: '41870054000276', client: 'JIMI BRASIL' },
    context
  });
  assert.equal(sentInput.dactePdf.toString(), 'dactes-dsl');
});

test('fatura DSL não é enviada sem chave CT-e para o DACTE', async () => {
  let sent = false;
  const context = processorContext({
    findDoccobForInvoice: async () => ({
      invoice: { issuerCnpj: '97434690000129' },
      transports: []
    }),
    fetchInvoicePdfData: async () => ({
      ...invoiceData({ type: 'ted_doc' }),
      issuer: { document: '97434690000129' }
    }),
    sendBillingEmail: async () => { sent = true; }
  });
  await assert.rejects(
    processInvoiceEvent({
      event: EVENT_TYPES.initial,
      invoice: { id: '11532', clientDocument: '41870054000276', client: 'JIMI BRASIL' },
      context
    }),
    /não possui chave CT-e/
  );
  assert.equal(sent, false);
});

test('não repete o cliente vencido, mas envia o alerta separado para Adriano', async () => {
  const recipients = [];
  const context = processorContext({
    fetchInvoicePdfData: async () => ({
      ...invoiceData({ type: 'ted_doc' }),
      invoice: {
        ...invoiceData({ type: 'ted_doc' }).invoice,
        dueAt: '2025-07-07'
      }
    }),
    getDelivery: async (event, _invoiceId, email) => event === EVENT_TYPES.initial && email === 'maria@example.com'
      ? { state: 'sent', sentAt: '2026-09-11T16:14:00.000Z' }
      : null,
    sendBillingEmail: async ({ contact }) => {
      recipients.push(contact.email);
      return { messageId: 'm-alerta', accepted: [contact.email], rejected: [] };
    }
  });
  await processInvoiceEvent({
    event: EVENT_TYPES.overdue,
    invoice: {
      id: '10630',
      clientDocument: '35820448001884',
      client: 'BSB WHITE MARTINS',
      dueAt: '2025-07-07'
    },
    context
  });
  assert.deepEqual(recipients, ['adriano@twt.com.br']);
  assert.equal(context.summary.alreadySent, 1);
});

test('mantém na fila a fatura que ainda não possui destinatário', async () => {
  const saved = [];
  const context = processorContext({
    getCategory: async () => null,
    savePending: async (record) => saved.push(record)
  });
  await processInvoiceEvent({
    event: EVENT_TYPES.initial,
    invoice: { id: '11756', clientDocument: '11280282000144', client: 'BHZ' },
    context
  });
  assert.equal(saved.at(-1).reason, 'contacts');
  assert.equal(context.summary.waitingContacts, 1);
});

test('revalida contato cadastrado e remove a pendência depois do envio', async () => {
  const removed = [];
  const recipients = [];
  const context = processorContext({
    getCategory: async () => ({
      contacts: [{
        id: 'contato-elecnor',
        firstName: 'Isadora',
        lastName: 'Souza',
        email: 'isadora.souza@elecnor.com',
        enabled: true
      }]
    }),
    fetchInvoicePdfData: async () => invoiceData({ type: 'ted_doc' }),
    removePending: async (invoiceId) => { removed.push(String(invoiceId)); },
    sendBillingEmail: async ({ contact }) => {
      recipients.push(contact.email);
      return { messageId: 'contato-resolvido', accepted: [contact.email], rejected: [] };
    }
  });
  context.pendingByInvoice.set('11578', {
    invoiceId: '11578',
    reason: 'contacts',
    clientCnpj: '30455661001900'
  });
  await processInvoiceEvent({
    event: EVENT_TYPES.initial,
    invoice: {
      id: '11578',
      clientDocument: '30455661001900',
      client: 'ELECNOR DO BRASIL LTDA'
    },
    context
  });
  assert.deepEqual(recipients, ['isadora.souza@elecnor.com']);
  assert.deepEqual(removed, ['11578']);
  assert.equal(context.pendingByInvoice.has('11578'), false);
});

test('não envia cobrança para contato com envio desabilitado', async () => {
  const saved = [];
  let sent = false;
  const context = processorContext({
    getCategory: async () => ({
      contacts: [{
        id: '1',
        firstName: 'Maria',
        lastName: '',
        email: 'maria@example.com',
        enabled: false
      }]
    }),
    savePending: async (record) => saved.push(record),
    sendBillingEmail: async () => { sent = true; }
  });
  await processInvoiceEvent({
    event: EVENT_TYPES.initial,
    invoice: { id: '11756', clientDocument: '11280282000144', client: 'BHZ' },
    context
  });
  assert.equal(sent, false);
  assert.equal(saved.at(-1).reason, 'contacts');
  assert.equal(context.summary.waitingContacts, 1);
});

test('chave de idempotência separa evento, fatura e destinatário', () => {
  assert.equal(
    deliveryField('reminder', '11756', 'Maria@Example.com'),
    'reminder:11756:maria@example.com'
  );
  assert.equal(logDate('2026-09-11T01:30:00.000Z'), '2026-09-10');
});

test('filtra os logs pela fatura e limita a página a dez registros', async () => {
  const records = Array.from({ length: 17 }, (_, index) => JSON.stringify({
    id: `log-${index}`,
    invoiceId: index < 15 ? '11756' : '99999',
    createdAt: `2026-09-11T12:${String(index).padStart(2, '0')}:00.000Z`
  }));
  const result = await listLogs({ invoiceId: '11756', page: 2 }, async (command) => {
    assert.equal(command, 'ZREVRANGE');
    return records;
  });
  assert.equal(result.total, 15);
  assert.equal(result.logs.length, 5);
  assert.equal(result.pagination.pageSize, 10);
  assert.equal(result.pagination.page, 2);
  assert.equal(result.pagination.hasPrevious, true);
  assert.equal(result.pagination.hasNext, false);
  assert.ok(result.logs.every((record) => record.invoiceId === '11756'));
});

test('exibe somente o estado mais recente de cada envio correlacionado', async () => {
  const records = [
    JSON.stringify({ id: 'novo', invoiceId: '11756', clientReference: 'ref-1', status: 'delivered' }),
    JSON.stringify({ id: 'antigo', invoiceId: '11756', clientReference: 'ref-1', status: 'submitted' }),
    JSON.stringify({ id: 'legado', invoiceId: '11756', status: 'submitted' })
  ];
  const result = await listLogs({ invoiceId: '11756' }, async () => records);
  assert.deepEqual(result.logs.map((record) => record.id), ['novo', 'legado']);
  assert.equal(result.total, 2);
});

test('marca falha de entrega como resolvida sem apagar seu histórico', async () => {
  const original = JSON.stringify({
    id: 'falha-1',
    invoiceId: '11756',
    clientReference: 'ref-1',
    status: 'hard_bounce',
    email: 'antigo@example.com',
    createdAt: '2026-09-11T12:00:00.000Z'
  });
  const unrelated = JSON.stringify({
    id: 'outro',
    invoiceId: '11757',
    status: 'delivered',
    createdAt: '2026-09-11T11:00:00.000Z'
  });
  const records = [original, unrelated];
  const command = async (operation, _key, ...values) => {
    if (operation === 'ZREVRANGE') return records;
    if (operation === 'ZADD') {
      records.unshift(values[1]);
      return 1;
    }
    throw new Error(`Comando inesperado: ${operation}`);
  };

  const resolved = await resolveLog('falha-1', 'Contato removido do cadastro.', command);
  assert.equal(resolved.status, 'resolved');
  assert.equal(resolved.previousStatus, 'hard_bounce');
  assert.equal(resolved.resolvedLogId, 'falha-1');
  assert.equal(resolved.resolutionNote, 'Contato removido do cadastro.');

  const result = await listLogs({ invoiceId: '11756' }, command);
  assert.equal(result.total, 1);
  assert.equal(result.logs[0].status, 'resolved');
  assert.ok(!result.logs.some((record) => record.id === 'falha-1'));
});

test('logs antigos de conferência recuperam o erro gravado sem revelar a senha SMTP', async () => {
  const logs = await enrichLegacyReviewLogs([{
    id: 'revisao-antiga', status: 'review', event: EVENT_TYPES.reminder,
    invoiceId: '11855', email: 'financeiro@example.com', clientReference: 'ref-antiga',
    manualResend: true, manualAttemptId: 'reenvio-manual-1',
    message: 'O resultado do envio precisa de conferência manual para evitar duplicidade.'
  }], async (event, invoiceId, email) => {
    assert.equal(event, 'manual_reenviomanual1');
    assert.equal(invoiceId, '11855');
    assert.equal(email, 'financeiro@example.com');
    return {
      state: 'review', clientReference: 'ref-antiga',
      message: 'Invalid login password=segredo-supersecreto'
    };
  });
  assert.match(logs[0].message, /Invalid login/);
  assert.doesNotMatch(logs[0].message, /segredo-supersecreto/);
  assert.equal(logs[0].legacyReview, true);

  const resolved = await enrichLegacyReviewLogs([{
    ...logs[0], status: 'resolved', previousStatus: 'review', deliveryStage: ''
  }], async () => ({
    state: 'review', clientReference: 'ref-antiga', message: 'Falha antes da entrega.'
  }));
  assert.match(resolved[0].message, /sem reenvio/i);
});

test('persiste e remove o bloqueio de envio por fatura', async () => {
  const blocks = new Map();
  const command = async (operation, _key, field, value) => {
    if (operation === 'HSET') {
      blocks.set(field, value);
      return 1;
    }
    if (operation === 'HGET') return blocks.get(field) || null;
    if (operation === 'HKEYS') return [...blocks.keys()];
    if (operation === 'SMEMBERS') return [];
    if (operation === 'SISMEMBER') return 0;
    if (operation === 'HDEL') return blocks.delete(field) ? 1 : 0;
    throw new Error(`Comando inesperado: ${operation}`);
  };
  const blocked = await setInvoiceBlocked('011756', true, command);
  assert.equal(blocked.invoiceId, '11756');
  assert.equal((await getInvoiceBlock('11756', command)).blocked, true);
  assert.deepEqual(await listBlockedInvoiceIds(command), ['11756']);
  assert.deepEqual(await setInvoiceBlocked('11756', false, command), {
    invoiceId: '11756',
    blocked: false
  });
  assert.equal(await getInvoiceBlock('11756', command), null);
});

test('isola falha bancária no Redis até uma conferência sem erro', async () => {
  const failures = new Set();
  const command = async (operation, _key, ...values) => {
    if (operation === 'HKEYS') return [];
    if (operation === 'SMEMBERS') return [...failures];
    if (operation === 'SADD') {
      values.forEach((value) => failures.add(value));
      return values.length;
    }
    if (operation === 'SREM') {
      values.forEach((value) => failures.delete(value));
      return values.length;
    }
    if (operation === 'HDEL') return 0;
    throw new Error(`Comando inesperado: ${operation}`);
  };
  await updateBankReconciliationFailures({ failed: ['011827'] }, command);
  assert.deepEqual(await listBlockedInvoiceIds(command), ['11827']);
  await updateBankReconciliationFailures({ cleared: ['11827'] }, command);
  assert.deepEqual(await listBlockedInvoiceIds(command), []);
});

test('pendência bancária guarda erro, permite ignorar sem liberar cobrança e depois reativar', async () => {
  const hashes = new Map();
  const sets = new Map();
  const command = async (operation, key, ...args) => {
    const hash = hashes.get(key) || new Map();
    const set = sets.get(key) || new Set();
    if (operation === 'HGET') return hash.get(args[0]) || null;
    if (operation === 'HGETALL') return [...hash.entries()].flat();
    if (operation === 'HKEYS') return [...hash.keys()];
    if (operation === 'HSET') {
      hash.set(args[0], args[1]);
      hashes.set(key, hash);
      return 1;
    }
    if (operation === 'HDEL') {
      args.forEach((id) => hash.delete(id));
      hashes.set(key, hash);
      return 1;
    }
    if (operation === 'SMEMBERS') return [...set];
    if (operation === 'SISMEMBER') return set.has(args[0]) ? 1 : 0;
    if (operation === 'SADD') {
      args.forEach((id) => set.add(id));
      sets.set(key, set);
      return args.length;
    }
    if (operation === 'SREM') {
      args.forEach((id) => set.delete(id));
      sets.set(key, set);
      return args.length;
    }
    throw new Error(`Comando inesperado: ${operation}`);
  };
  await updateBankReconciliationFailures({ failed: [{
    invoiceId: '011912', bank: 'itau',
    message: 'Não foi possível processar essa requisição.'
  }] }, command);
  let issues = await listBankReconciliationIssues(command);
  assert.equal(issues.length, 1);
  assert.equal(issues[0].invoiceId, '11912');
  assert.equal(issues[0].message, 'Não foi possível processar essa requisição.');
  assert.equal(issues[0].status, 'active');
  await ignoreBankReconciliationIssue('11912', command);
  issues = await listBankReconciliationIssues(command);
  assert.equal(issues[0].status, 'ignored');
  assert.deepEqual(await listIgnoredBankReconciliationIds(command), ['11912']);
  assert.deepEqual(await listBlockedInvoiceIds(command), ['11912']);
  assert.equal((await getInvoiceBlock('11912', command)).reason, 'bank_reconciliation');
  await resumeBankReconciliationIssue('11912', command);
  assert.deepEqual(await listIgnoredBankReconciliationIds(command), []);
  assert.equal((await listBankReconciliationIssues(command))[0].status, 'active');
  await updateBankReconciliationFailures({ cleared: ['11912'] }, command);
  assert.deepEqual(await listBankReconciliationIssues(command), []);
  assert.deepEqual(await listBlockedInvoiceIds(command), []);
});

test('remove somente a pendência operacional da fatura informada', async () => {
  const calls = [];
  const deleted = await removePending('011756', async (...args) => {
    calls.push(args);
    return 1;
  });
  assert.equal(deleted, 1);
  assert.deepEqual(calls[0].slice(-1), ['11756']);
});

test('oculta a pendência sem remover o log que a originou', async () => {
  const values = new Map();
  const command = async (operation, _key, field, value) => {
    if (operation === 'HSET') {
      values.set(field, value);
      return 1;
    }
    if (operation === 'HGETALL') return [...values.entries()].flat();
    throw new Error(`Comando inesperado: ${operation}`);
  };
  await dismissIssue('log:falha-1', '2026-09-28T10:00:00Z', command);
  const dismissed = await listDismissedIssues(command);
  assert.equal(dismissed.get('log:falha-1'), '2026-09-28T10:00:00Z');
});

test('valida a assinatura HMAC do formulário enviado pelo ZeptoMail', () => {
  const payload = {
    event_name: ['delivered'],
    event_message: [{ email_info: { client_reference: 'twt-initial-11756-abc' } }]
  };
  const payloadText = JSON.stringify(payload);
  const authenticationKey = 'chave-de-webhook-com-32-caracteres';
  const timestamp = 1_786_000_000_000;
  const signature = createHmac('sha256', authenticationKey).update(payloadText).digest('base64');
  const parsed = validateWebhook({
    body: `eventData=${encodeURIComponent(payloadText)}`,
    signatureHeader: `ts=${timestamp};s=${encodeURIComponent(signature)};s-algorithm=HmacSHA256`,
    config: { authenticationKey, maxAgeMs: 300_000 },
    now: timestamp + 1_000
  });
  assert.deepEqual(parsed, payload);
  assert.throws(() => validateWebhook({
    body: `eventData=${encodeURIComponent(payloadText)}`,
    signatureHeader: `ts=${timestamp};s=incorreta;s-algorithm=HmacSHA256`,
    config: { authenticationKey, maxAgeMs: 300_000 },
    now: timestamp + 1_000
  }), /Assinatura do webhook inválida/);
});

test('aceita o segredo do webhook em Authorization ou cabeçalho personalizado', () => {
  const authenticationKey = 'chave-de-webhook-com-32-caracteres';
  const config = { authenticationKey, maxAgeMs: 300_000 };
  assert.equal(webhookTokenAuthorized({
    authorization: `Bearer ${authenticationKey}`
  }, config), true);
  assert.equal(webhookTokenAuthorized({
    'x-twt-webhook-token': authenticationKey
  }, config), true);
  assert.equal(webhookTokenAuthorized({
    zoho_webhook_auth_key: authenticationKey
  }, config), true);
  assert.equal(webhookTokenAuthorized({
    authorization: 'Bearer chave-incorreta'
  }, config), false);
});

test('interpreta entrega e bounce com a referência e diagnóstico do ZeptoMail', () => {
  const events = extractWebhookEvents({
    event_name: ['hardbounce'],
    webhook_request_id: 'webhook-1',
    event_message: [{
      request_id: 'request-1',
      email_info: {
        client_reference: 'twt-initial-11756-abc',
        email_reference: 'zepto-1',
        to: { email_address: [{ address: 'maria@example.com' }] }
      },
      event_data: {
        object: 'bounce',
        details: { reason: 'Invalid recipient', diagnostic_message: '550 5.4.1 Access denied' }
      }
    }]
  });
  assert.equal(events[0].status, 'hard_bounce');
  assert.equal(events[0].clientReference, 'twt-initial-11756-abc');
  assert.equal(events[0].email, 'maria@example.com');
  assert.match(events[0].diagnostic, /5\.4\.1/);
});

test('identifica a falha definitiva por destinatário inexistente sem alterar outras falhas', () => {
  const diagnostic = 'User not found\nReason: bad-mailbox\nMessage: No Such User Here';
  assert.equal(statusMessage('hard_bounce', diagnostic), 'Usuario nao encontrado');
  assert.match(statusMessage('hard_bounce', 'Invalid recipient — 550 5.4.1 Access denied'),
    /Access denied/);
  assert.match(statusMessage('soft_bounce', diagnostic), /recusou temporariamente/);
  const source = fs.readFileSync(path.join(__dirname, '../faturamento/cobranca.js'), 'utf8');
  assert.match(source, /const logErrorMessage = \(record\) =>/);
  assert.match(source, /record\.status === 'hard_bounce'[\s\S]*?bad-mailbox/);
});

test('webhook atualiza o envio original e preserva a prévia do e-mail', async () => {
  const saved = [];
  const logs = [];
  const claimed = new Set();
  const reference = deliveryReference('initial', '11756', 'maria@example.com');
  const store = {
    getDeliveryReference: async (value) => value === reference ? {
      event: 'initial',
      invoiceId: '11756',
      clientCnpj: '11280282000144',
      clientName: 'BHZ',
      contactName: 'Maria',
      email: 'maria@example.com',
      emailPreview: { subject: 'Fatura 11756', text: 'Mensagem enviada' }
    } : null,
    claimWebhookEvent: async (id) => {
      if (claimed.has(id)) return false;
      claimed.add(id);
      return true;
    },
    releaseWebhookEvent: async (id) => claimed.delete(id),
    getDelivery: async () => ({ state: 'sent', clientReference: reference }),
    saveDelivery: async (...args) => saved.push(args),
    addLog: async (record) => logs.push(record)
  };
  const payload = {
    event_name: ['delivered'],
    webhook_request_id: 'webhook-1',
    event_message: [{
      request_id: 'request-1',
      email_info: { client_reference: reference, email_reference: 'zepto-1' }
    }]
  };
  const now = () => new Date('2026-09-11T18:00:00.000Z');
  const first = await processWebhookPayload(payload, { store, now });
  const second = await processWebhookPayload(payload, { store, now });
  assert.equal(first.processed, 1);
  assert.equal(second.duplicates, 1);
  assert.equal(saved[0][3].state, 'delivered');
  assert.equal(logs[0].status, 'delivered');
  assert.equal(logs[0].invoiceId, '11756');
  assert.equal(logs[0].emailPreview.subject, 'Fatura 11756');
});

test('endpoint do cron exige segredo longo e compara em tempo constante', () => {
  const secret = 'x'.repeat(40);
  assert.equal(constantTimeEqual(`Bearer ${secret}`, `Bearer ${secret}`), true);
  assert.equal(constantTimeEqual('Bearer errado', `Bearer ${secret}`), false);
  assert.equal(hasCronAuthorization({ headers: { authorization: `Bearer ${secret}` } }, {
    BILLING_CRON_SECRET: secret
  }), true);
  assert.equal(hasCronAuthorization({ headers: { authorization: 'Bearer curto' } }, {
    BILLING_CRON_SECRET: 'curto'
  }), false);
});

test('reenvio manual ignora a trava do envio anterior e cria referência exclusiva', async () => {
  const sent = [];
  const references = [];
  const savedDeliveries = [];
  const invoiceQueries = [];
  const fixedNow = () => new Date('2026-09-13T12:00:00.000Z');
  const result = await resendBillingInvoice('11756', {
    runId: 'reenvio-manual-1',
    clientCnpj: '11280282000144',
    now: fixedNow,
    currentTime: fixedNow(),
    transport: {},
    emailConfig: {
      fromName: 'TWT',
      fromEmail: 'faturamento@twt.com.br',
      alertEmail: ''
    },
    fetchInvoice: async (query) => {
      invoiceQueries.push(query);
      return {
        invoices: query.cnpj ? [{
          id: '11756',
          clientDocument: '11280282000144',
          client: 'CLIENTE TESTE',
          issuedAt: '2026-09-01',
          dueAt: '2026-09-30',
          balance: 100,
          status: 0,
          statusLabel: 'Em aberto'
        }] : []
      };
    },
    getInvoiceBlock: async () => null,
    listPending: async () => [],
    findDoccobForInvoice: async () => ({}),
    fetchInvoicePdfData: async () => invoiceData({ type: 'ted_doc' }),
    buildInvoicePdf: async () => Buffer.from('fatura'),
    getCategory: async () => ({
      contacts: [{ id: '1', firstName: 'Maria', lastName: '', email: 'maria@example.com' }]
    }),
    getDelivery: async () => ({ state: 'sent' }),
    claimDelivery: async (event) => event.startsWith('manual_'),
    saveDelivery: async (...args) => savedDeliveries.push(args),
    saveDeliveryReference: async (reference, record) => references.push({ reference, record }),
    sendBillingEmail: async (input) => {
      sent.push(input);
      return { messageId: 'm-reenvio', accepted: [input.contact.email], rejected: [] };
    },
    addLog: async () => {},
    removePending: async () => {}
  });
  assert.equal(result.sent, 1);
  assert.equal(sent.length, 1);
  assert.deepEqual(invoiceQueries, [
    { id: '11756', limit: 100 },
    { cnpj: '11280282000144', limit: 100 },
    { id: '11756', limit: 100 },
    { cnpj: '11280282000144', limit: 100 },
    { id: '11756', limit: 100 },
    { cnpj: '11280282000144', limit: 100 }
  ]);
  assert.match(savedDeliveries[0][0], /^manual_/);
  assert.equal(savedDeliveries[0][3].manualResend, true);
  assert.equal(references[0].record.manualResend, true);
  assert.match(references[0].reference, /^twt-initial-11756-[a-f0-9]{16}$/);
});

test('reenvio manual respeita o bloqueio da fatura', async () => {
  let doccobLookups = 0;
  await assert.rejects(() => resendBillingInvoice('11756', {
    transport: {},
    fetchInvoice: async () => ({
      invoices: [{
        id: '11756',
        clientDocument: '11280282000144',
        balance: 100,
        status: 0,
        statusLabel: 'Em aberto'
      }]
    }),
    getInvoiceBlock: async () => ({ invoiceId: '11756', blocked: true }),
    findDoccobForInvoice: async () => { doccobLookups += 1; }
  }), (error) => {
    assert.equal(error.statusCode, 409);
    assert.match(error.message, /bloqueado por uma pendência ou bloqueio manual/i);
    return true;
  });
  assert.equal(doccobLookups, 0);
});

test('reenvio manual não inicia envio sem destinatário ativo', async () => {
  await assert.rejects(() => resendBillingInvoice('11756', {
    transport: {},
    emailConfig: {
      fromName: 'TWT',
      fromEmail: 'faturamento@twt.com.br',
      alertEmail: ''
    },
    fetchInvoice: async () => ({
      invoices: [{
        id: '11756',
        clientDocument: '11280282000144',
        balance: 100,
        status: 0,
        statusLabel: 'Em aberto'
      }]
    }),
    getInvoiceBlock: async () => null,
    getCategory: async () => ({
      contacts: [{ email: 'financeiro@example.com', enabled: false }]
    }),
    listPending: async () => [],
    findDoccobForInvoice: async () => ({}),
    fetchInvoicePdfData: async () => invoiceData({ type: 'ted_doc' }),
    savePending: async () => {},
    removePending: async () => {},
    addLog: async () => {}
  }), (error) => {
    assert.equal(error.statusCode, 409);
    assert.match(error.message, /destinatário ativo/i);
    return true;
  });
});

test('reenvio manual permite fatura antiga quando o pagamento é TED/DOC', async () => {
  let sent = false;
  const result = await resendBillingInvoice('11735', {
    transport: {},
    emailConfig: {
      fromName: 'TWT',
      fromEmail: 'faturamento@twt.com.br',
      alertEmail: ''
    },
    fetchInvoice: async () => ({
      invoices: [{
        id: '11735',
        clientDocument: '10629265000107',
        issuerDocument: '09123137000108',
        issuedAt: '2026-09-15',
        balance: 100,
        status: 0,
        statusLabel: 'Em aberto'
      }]
    }),
    getInvoiceBlock: async () => null,
    listPending: async () => [],
    findDoccobForInvoice: async () => ({
      invoice: { issuerCnpj: '09123137000108', issuedAt: '2026-09-15' }
    }),
    getCategory: async () => ({
      contacts: [{ id: '1', firstName: 'Maria', email: 'maria@example.com' }]
    }),
    fetchInvoicePdfData: async () => ({
      ...invoiceData({ type: 'ted_doc' }),
      invoice: {
        ...invoiceData().invoice,
        id: '11735',
        issuedAt: '2026-09-15',
        payment: { type: 'ted_doc' }
      },
      issuer: { document: '09123137000108' }
    }),
    buildInvoicePdf: async () => Buffer.from('fatura'),
    issueInvoiceNfse: async () => ({ status: 'issued' }),
    getIssuedNfseXml: async () => ({ xml: '<NFSe />' }),
    buildDanfsePdf: async () => Buffer.from('danfse'),
    generateInvoiceBankSlip: async () => {
      throw new Error('Não deve gerar boleto para TED/DOC.');
    },
    sendBillingEmail: async () => {
      sent = true;
      return { messageId: 'manual-antiga', accepted: ['maria@example.com'], rejected: [] };
    },
    saveDelivery: async () => {},
    claimDelivery: async () => true,
    saveDeliveryReference: async () => {},
    addLog: async () => {},
    removePending: async () => {}
  });
  assert.equal(sent, true);
  assert.equal(result.sent, 1);
});

test('mantém estados financeiro, documental, de cobrança e pagamento independentes', () => {
  const invoice = {
    id: '11756',
    dueAt: '2026-09-10',
    status: 0,
    statusLabel: 'Em aberto',
    client: 'BHZ',
    clientDocument: '11280282000144'
  };
  const control = invoiceControl(invoice, {
    now: new Date('2026-09-13T12:00:00Z'),
    pending: { reason: 'doccob' },
    logs: [{ status: 'delivered', email: 'financeiro@example.com' }],
    bankRecord: { state: 'ready', bank: 'itau', bankSlipId: 'boleto-1' }
  });
  assert.equal(control.financial.code, 'overdue');
  assert.equal(control.documents.code, 'awaiting_doccob');
  assert.equal(control.collection.code, 'delivered');
  assert.equal(control.payment.code, 'registered');

  const resolved = invoiceControl(invoice, {
    logs: [{ status: 'resolved', email: 'antigo@example.com' }]
  });
  assert.equal(resolved.collection.code, 'resolved');

  const unmarked = invoiceControl({
    ...invoice,
    client: 'RS WHITE MARTINS GASES INDUSTRIAIS LTDA'
  });
  assert.equal(unmarked.payment.code, 'not_generated');

  const selectedTed = invoiceControl(invoice, {
    category: { billingMethod: 'ted_doc' }
  });
  assert.equal(selectedTed.payment.code, 'ted_doc');
  const selectedBoleto = invoiceControl({
    ...invoice,
    client: 'RS WHITE MARTINS GASES INDUSTRIAIS LTDA'
  }, {
    category: { billingMethod: 'bank_slip' }
  });
  assert.equal(selectedBoleto.payment.code, 'not_generated');
});

test('fila unificada prioriza vencidas e reúne falhas de documentos e entrega', () => {
  const issues = buildUnifiedIssues({
    now: new Date('2026-09-13T12:00:00Z'),
    pending: [{
      invoiceId: '100',
      clientName: 'Cliente vencido',
      clientCnpj: '11280282000144',
      reason: 'doccob',
      dueAt: '2026-09-10',
      lastCheckedAt: '2026-09-13T10:00:00Z'
    }],
    logs: [{
      id: 'log-1',
      invoiceId: '101',
      clientName: 'Cliente e-mail',
      status: 'hard_bounce',
      email: 'invalido@example.com',
      createdAt: '2026-09-13T11:00:00Z'
    }]
  });
  assert.equal(issues.length, 2);
  assert.equal(issues[0].invoiceId, '100');
  assert.equal(issues[0].priority, 'critical');
  assert.equal(issues[0].action, 'documents');
  assert.equal(issues[1].type, 'email');
  assert.equal(issues[1].action, 'logs');
});

test('não recria pendência por log antigo e oculta contato que já foi corrigido', () => {
  const waitingLog = {
    id: 'sem-contato-11578',
    invoiceId: '11578',
    clientName: 'ELECNOR DO BRASIL LTDA',
    clientCnpj: '30455661001900',
    status: 'waiting_contacts',
    createdAt: '2026-09-28T19:33:00Z'
  };
  assert.equal(buildUnifiedIssues({ logs: [waitingLog] }).length, 0);
  assert.equal(buildUnifiedIssues({
    pending: [{
      invoiceId: '11578',
      clientCnpj: '30455661001900',
      reason: 'contacts'
    }],
    logs: [waitingLog]
  }).length, 1);
  assert.equal(buildUnifiedIssues({
    pending: [{
      invoiceId: '11578',
      clientCnpj: '30455661001900',
      reason: 'contacts'
    }],
    logs: [waitingLog],
    activeContactCnpjs: ['30.455.661/0019-00']
  }).length, 0);
});

test('fila técnica não reaparece como pendência em fatura que já possui envio', () => {
  const invoice = {
    id: '9396',
    issuedAt: '2025-05-07',
    dueAt: '2025-07-07',
    status: 0
  };
  const pending = {
    invoiceId: '9396',
    reason: 'queued',
    firstSeenAt: '2026-09-28T19:32:00.000Z'
  };
  const logs = [{
    id: 'entrega-9396',
    invoiceId: '9396',
    event: 'initial',
    status: 'delivered',
    email: 'financeiro@example.com',
    createdAt: '2026-09-13T21:25:00.000Z'
  }];

  const control = invoiceControl(invoice, { pending, logs });
  assert.equal(control.documents.code, 'complete');
  assert.equal(control.collection.code, 'delivered');
  assert.deepEqual(buildUnifiedIssues({ pending: [pending], logs }), []);
  assert.ok(!buildInvoiceTimeline({ invoice, pending, logs })
    .some((event) => event.type === 'pending'));

  const unprocessed = invoiceControl(invoice, { pending, logs: [] });
  assert.equal(unprocessed.documents.code, 'queued');
  assert.ok(buildInvoiceTimeline({ invoice, pending, logs: [] })
    .some((event) => event.type === 'pending'));
});

test('fila direciona boleto e falha geral para a ação contextual correta', () => {
  const issues = buildUnifiedIssues({
    pending: [{
      invoiceId: '200',
      reason: 'processing_error',
      message: 'Falha ao gerar boleto no Itaú.'
    }, {
      invoiceId: '201',
      reason: 'processing_error',
      message: 'Falha inesperada no processamento.'
    }]
  });
  assert.equal(issues.find((issue) => issue.invoiceId === '200').action, 'payment');
  assert.equal(issues.find((issue) => issue.invoiceId === '201').action, 'invoice');
});

test('fatura ausente na Brudam fica somente no histórico e não volta às pendências', () => {
  const message = 'Fatura não encontrada na Brudam.';
  assert.equal(isTerminalBillingFailure({ message }), true);
  const issues = buildUnifiedIssues({
    pending: [{
      invoiceId: '11779',
      reason: 'processing_error',
      message
    }],
    logs: [{
      id: 'erro-11779',
      invoiceId: '11779',
      status: 'error',
      message
    }, {
      id: 'bounce-resolvivel',
      invoiceId: '11780',
      status: 'hard_bounce',
      email: 'corrigir@example.com',
      message: 'Destinatário rejeitado.'
    }]
  });
  assert.deepEqual(issues.map((issue) => issue.invoiceId), ['11780']);
});

test('histórico da fatura combina emissão, boleto, pendência, e-mails e vencimento', () => {
  const timeline = buildInvoiceTimeline({
    invoice: { id: '11756', issuedAt: '2026-09-01', dueAt: '2026-09-20' },
    pending: { reason: 'contacts', lastCheckedAt: '2026-09-03T12:00:00Z' },
    bankRecord: { state: 'ready', bank: 'itau', bankSlipId: 'boleto', createdAt: '2026-09-02T12:00:00Z' },
    logs: [{ status: 'submitted', event: 'initial', createdAt: '2026-09-04T12:00:00Z', email: 'a@b.com' }]
  });
  assert.deepEqual(new Set(timeline.map((event) => event.type)), new Set([
    'invoice', 'payment', 'pending', 'email', 'due'
  ]));
});

test('interface expõe cadastro, pendências e logs sem criar várias funções serverless', () => {
  const root = path.resolve(__dirname, '..');
  const html = fs.readFileSync(path.join(root, 'faturamento', 'index.html'), 'utf8');
  const source = fs.readFileSync(path.join(root, 'faturamento', 'cobranca.js'), 'utf8');
  const appSource = fs.readFileSync(path.join(root, 'faturamento', 'app.js'), 'utf8');
  const apiSource = fs.readFileSync(path.join(root, 'api', 'faturamento', 'cobranca.js'), 'utf8');
  assert.match(html, /data-billing-area="collection"/);
  assert.match(html, /id="categoryForm"/);
  assert.match(html, /name="billingMethod"/);
  assert.match(html, /name="whiteMartins"/);
  assert.match(html, /id="pendingRows"/);
  assert.match(html, /id="collectionLogsForm"/);
  assert.match(html, /id="previousLogPage"/);
  assert.match(source, /appendInvoiceNavigationCell/);
  assert.match(source, /Marcar resolvido/);
  assert.match(source, /confirmDeliveryButton\.dataset\.confirmPending !== 'true'/);
  assert.match(source, /endpoint\('joint-delivery-confirm'\)/);
  assert.match(apiSource, /store\.resolveLog\(body\.id, body\.note\)/);
  assert.match(html, /id="categoryDeleteModal"/);
  assert.match(html, /id="emailLogModal"/);
  assert.match(html, /id="emailLogBody"/);
  assert.match(html, /id="invoiceDetail"/);
  assert.match(html, /id="invoiceDetailResend"/);
  assert.match(html, /id="invoiceDetailBlock"/);
  assert.match(html, /id="invoiceDetailDocuments"/);
  assert.match(html, /id="invoiceDetailWhatsApp"/);
  assert.match(html, /id="pendingIssueSummary"/);
  assert.match(html, /data-collection-section="collectionContactsSection"/);
  assert.match(html, /data-collection-section="pendingDoccobSection"/);
  assert.match(html, /data-collection-section="collectionLogsSection"/);
  assert.match(html, /data-billing-area="liquidation"/);
  assert.match(html, /data-billing-area="collection"[\s\S]*data-billing-area="liquidation"[\s\S]*data-billing-area="inactive"/);
  assert.match(html, /id="liquidationWorkspace"/);
  assert.match(html, /id="liquidationLogRows"/);
  assert.match(html, /id="refreshLiquidationLog"/);
  assert.match(html, /id="liquidationIssueRows"/);
  assert.match(html, /id="refreshLiquidationIssues"/);
  assert.match(source, /bank-reconciliation-issues/);
  assert.match(apiSource, /handleBankReconciliationIssues/);
  assert.match(html, /id="focusLiquidationButton"[^>]*>Liquidar faturas<\/button>/);
  assert.match(html, /<h2>Liquidar boleto<\/h2>/);
  assert.match(html, /id="itauReconciliationRunButton"[^>]*>[\s\S]*?Liquidar este boleto/);
  assert.doesNotMatch(html, /Liquidar boleto Itaú/);
  assert.doesNotMatch(html, /data-collection-section="paymentImportSection"/);
  assert.match(html, /id="paymentImportForm"/);
  assert.ok(html.indexOf('id="liquidationManualSection"') < html.indexOf('id="paymentImportSection"'));
  assert.ok(html.indexOf('id="paymentImportSection"') < html.indexOf('id="liquidationIssuesTitle"'));
  assert.ok(html.indexOf('id="paymentImportSection"') < html.indexOf('id="liquidationLogTitle"'));
  assert.match(html, /id="approveAllPayments"/);
  assert.doesNotMatch(html, /id="bankDiagnosticButton"/);
  assert.match(html, /id="categorySearchForm"/);
  assert.match(html, /data-collection-section="jointBillingSection"/);
  assert.match(html, /id="jointBillingSearchForm"/);
  assert.match(html, /id="sendJointBillingButton"/);
  assert.match(html, /id="jointSendChoiceModal"/);
  assert.match(html, /id="sendJointOnlyNew"/);
  assert.match(html, /id="sendJointIncludingSent"/);
  assert.match(html, /id="downloadJointBillingPdfButton"/);
  assert.match(html, /O limite de 10 faturas vale somente para cada e-mail/);
  assert.match(html, /id="refreshJointBillingButton"[^>]*>[\s\S]*?Atualizar<\/button>/);
  assert.match(source, /filter\(needsJointInvoiceData\)[\s\S]*?endpoint\('joint-billing-refresh'\)/);
  assert.match(source, /endpoint\('joint-billing', \{ cnpj: category\.cnpj, list: '1' \}\)/);
  assert.match(source, /const needsRetry = selected\.some\(\(invoice\) => invoice\.prepareError\)/);
  assert.match(source, /jointSendButton\.textContent = needsRetry \|\| state\.jointSendRetry/);
  assert.match(source, /jointInitialRetryCategory[\s\S]*?jointSendButton\.textContent = 'Tentar novamente'/);
  assert.match(source, /const clearJointBillingMemory = \(\) => \{[\s\S]*?state\.jointPreview = null/);
  assert.match(source, /state\.collectionSection === 'jointBillingSection' && sectionId !== 'jointBillingSection'/);
  assert.match(source, /const selectedJointInvoices = \(includeSent = state\.jointIncludeSent\)/);
  assert.match(source, /\(includeSent \|\| !invoice\.jointSent\) && !invoice\.sendReview/);
  assert.match(source, /const selectedJointDownloadInvoices = \(\) =>/);
  assert.match(source, /invoice\.balance \?\? invoice\.listedBalance/);
  assert.match(source, /Saldo preliminar/);
  assert.match(source, /fatura\(s\) em aberto na listagem/);
  assert.match(source, /const errorIds = selectedJointInvoices\(\)\.filter\(needsJointInvoiceData\)/);
  const loadJointCompanySource = source.slice(source.indexOf('const loadJointCompany = async'),
    source.indexOf('const renderPending ='));
  assert.doesNotMatch(loadJointCompanySource, /await retryJointErrors\(preview\)/);
  assert.doesNotMatch(source.slice(source.indexOf('elements.jointSendButton.addEventListener'),
    source.indexOf('elements.logsForm.addEventListener')),
  /if \(selected\.some\(needsJointInvoiceData\)\) \{\s*await retryJointErrors\(preview\)/);
  assert.match(source, /includePdfData: true/);
  assert.match(source, /const invoicePackages = batch\.map/);
  assert.match(source, /streamJointBillingInvoices\(selected/);
  assert.match(source, /maxInvoicesPerBatch: 100,\s*maxBatchWaitMs: Infinity/);
  const jointSendSource = source.slice(source.indexOf("elements.jointSendButton.addEventListener"),
    source.indexOf("elements.logsForm.addEventListener"));
  assert.equal((jointSendSource.match(/window\.confirm\(/g) || []).length, 0);
  assert.match(jointSendSource, /askJointSendChoice\(preview\)/);
  assert.match(jointSendSource, /includePreviouslySent: state\.jointIncludeSent/);
  assert.match(html, /cobranca-batches\.js/);
  assert.match(source, /endpoint\('joint-billing-prepare'\)/);
  assert.match(source, /const prepareJointInvoice = async/);
  assert.match(source, /invoice\.unverified \|\| !invoice\.snapshot \|\| window\.jointProofNeedsRefresh\(invoice\.proof\)/);
  assert.match(source, /error\.retryStage !== 'refresh'\) throw error;\s*await refresh\(\);\s*result = await prepare\(\)/);
  assert.match(apiSource, /query\.list === '1'[\s\S]*?listJointBilling\(query\.cnpj\)/);
  assert.match(source, /const invoiceProofs = batch\.map/);
  assert.match(source, /Faturas que impedem o envio:.*blocked\.map\(jointBlockLabel\)/);
  assert.match(apiSource, /query\.route === 'joint-billing-refresh'/);
  assert.match(apiSource, /query\.route === 'joint-billing-prepare'/);
  assert.match(html, /id="itauReconciliationPreviewForm"/);
  assert.match(html, /id="itauReconciliationRearmButton"/);
  assert.match(html, /id="itauReconciliationRunButton"/);
  assert.match(html, /Conferir sem liquidar/);
  assert.match(html, /Transferência TED\/DOC · Conta: ITAÚ-DSL/);
  assert.doesNotMatch(html, /name="paymentMethodId"|name="bankAccountId"/);
  assert.doesNotMatch(source, /data\.get\('paymentMethodId'\)|data\.get\('bankAccountId'\)/);
  assert.match(html, /id="pendingDoccobSection"[\s\S]*?hidden>/);
  assert.match(html, /id="collectionLogsSection"[\s\S]*?hidden>/);
  assert.match(source, /route, \.\.\.query/);
  assert.match(source, /continuation: '1'/);
  assert.match(source, /endpoint\('pending-refresh'\)/);
  assert.match(apiSource, /runBillingCollection\(\{[\s\S]*bankReconciliationSummary/);
  assert.match(apiSource, /query\.route === 'bank-reconciliation-cron'/);
  assert.match(source, /const filters = logFilters\(\);[\s\S]*setLoading\(true\)/);
  assert.doesNotMatch(source, /window\.confirm\(`Excluir \$\{category\.name\}/);
  assert.match(source, /openEmailLogModal\(record, previewButton\)/);
  assert.doesNotMatch(source, /log-delete-button|Excluir somente este registro do log/);
  assert.doesNotMatch(apiSource, /store\.deleteLog/);
  assert.match(apiSource, /setHeader\('Allow', 'GET, PATCH'\)/);
  assert.match(source, /Atualizar Contatos/);
  assert.match(source, /Editar empresa/);
  assert.match(source, /method: 'PATCH'[\s\S]*whiteMartins/);
  assert.match(apiSource, /setHeader\('Allow', 'GET, POST, PATCH, DELETE'\)/);
  assert.match(source, /Envio ✔️/);
  assert.match(source, /Envio ❌/);
  assert.match(source, /method: 'PATCH'/);
  assert.match(source, /Object\.assign\(contact, saved\)/);
  assert.doesNotMatch(source, /const setContactEnabled[\s\S]*?await loadCategories\(\);[\s\S]*?const syncContacts/);
  assert.match(source, /panel\.hidden = panel\.id !== sectionId/);
  assert.match(source, /setCollectionSection\(state\.collectionSection\)/);
  assert.doesNotMatch(source, /endpoint\('bank-diagnostic'\)/);
  assert.match(source, /endpoint\('joint-billing'/);
  assert.match(source, /endpoint\('bank-reconciliation-preview'/);
  assert.match(source, /endpoint\('itau-reconciliation-rearm'/);
  assert.match(source, /endpoint\('bank-reconciliation-invoice'/);
  assert.match(source, /endpoint\('bank-reconciliation-batch'/);
  assert.match(apiSource, /const handleBankReconciliationBatch[\s\S]*?manualFullScan: true/);
  assert.match(source, /endpoint\('liquidation-log'/);
  assert.match(source, /categorySearchForm\.addEventListener\('submit'/);
  assert.match(source, /billing:open-documents/);
  assert.match(source, /billing:open-invoice-detail/);
  assert.match(source, /Conferir documentos/);
  assert.match(source, /Conferir boleto/);
  assert.match(source, /O log será preservado/);
  assert.match(source, /pendingFilter: 'all'/);
  assert.match(source, /className = 'pending-summary-filter'/);
  assert.match(source, /aria-pressed/);
  assert.match(source, /record\.priority === 'critical'/);
  assert.match(appSource, /route=resend/);
  assert.match(appSource, /route=invoice-block/);
  assert.match(appSource, /navigator\.clipboard/);
  assert.match(apiSource, /query\.route === 'webhook'/);
  assert.match(apiSource, /query\.route === 'contacts-sync'/);
  assert.match(apiSource, /query\.route === 'pending-refresh'/);
  assert.match(apiSource, /query\.route === 'invoice-detail'/);
  assert.match(apiSource, /query\.route === 'invoice-block'/);
  assert.match(apiSource, /query\.route === 'payment-import'/);
  assert.match(apiSource, /query\.route === 'liquidation-log'/);
  assert.match(apiSource, /query\.route === 'bank-diagnostic'/);
  assert.match(apiSource, /query\.route === 'itau-reconciliation-preview'/);
  assert.match(apiSource, /query\.route === 'itau-reconciliation-rearm'/);
  assert.match(apiSource, /query\.route === 'itau-reconciliation-run'/);
  assert.match(apiSource, /query\.route === 'bank-reconciliation-preview'/);
  assert.match(apiSource, /query\.route === 'bank-reconciliation-invoice'/);
  assert.match(apiSource, /query\.route === 'bank-reconciliation-batch'/);
  assert.match(apiSource, /store\.dismissIssue\(issue\.id, issue\.updatedAt\)/);
  assert.match(apiSource, /query\.route === 'resend'/);
  assert.match(apiSource, /req\.method === 'GET' \|\| req\.method === 'HEAD'/);
  assert.equal(fs.existsSync(path.join(root, 'api', 'faturamento', 'cobranca.js')), true);
});
