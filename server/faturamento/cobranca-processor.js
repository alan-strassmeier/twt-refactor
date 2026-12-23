const { randomUUID } = require('node:crypto');
const {
  authenticatedGet,
  buildInvoiceQuery,
  invoiceListFromPayload,
  normalizeVisibleInvoices,
  invoiceMatchesQuery,
  fetchInvoices,
  isPendingInvoice
} = require('./brudam');
const { findDoccobForInvoice } = require('./r2-doccob');
const {
  fetchInvoicePdfData,
  buildInvoicePdf,
  applyCategoryBillingMethod
} = require('./invoice-pdf');
const { generateInvoiceBankSlip, getInvoiceBankSlipPdf } = require('./boleto');
const { issueInvoiceNfse, getIssuedNfseXml } = require('./nfse');
const { buildDanfsePdf } = require('./danfse');
const {
  AUTOMATIC_BILLING_START_DATE,
  BANK_SLIP_CREATION_START_DATE,
  BANK_SLIP_CREATION_BLOCKED_CODE,
  isDslIssuer,
  isTwtIssuer,
  normalizedDateOnly
} = require('./billing-rules');
const {
  normalizeCteKeys,
  resolveInvoiceCteKeys,
  fetchCteXmls
} = require('./cte-documents');
const { parseCteXml, buildDactePdf } = require('./dacte');
const {
  EVENT_TYPES,
  zohoConfig,
  createZohoTransport,
  billingEmailPreview,
  sendBillingEmail
} = require('./cobranca-email');
const { deliveryReference } = require('./cobranca-webhook');
const { isTerminalBillingFailure } = require('./billing-failures');
const { reconcileBankPayments } = require('./bank-payment-reconciliation');
const store = require('./cobranca-store');

const PAGE_SIZE = 100;
const PLACEHOLDER_EMAIL = '__sem_contato__';
const SCAN_REQUEST_ATTEMPTS = 2;
const TRANSIENT_NETWORK_CODES = new Set([
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_SOCKET',
  'ECONNRESET',
  'ECONNREFUSED',
  'EAI_AGAIN',
  'ENETUNREACH',
  'ETIMEDOUT'
]);
const FINANCIAL_STATUS_UNCONFIRMED_CODE = 'BILLING_FINANCIAL_STATUS_UNCONFIRMED';

const definiteSmtpNonDelivery = (error) => {
  if (error?.deliveryAccepted === false) return true;
  const code = String(error?.code || '').toUpperCase();
  const command = String(error?.command || '').trim().toUpperCase();
  return ['EAUTH', 'EENVELOPE', 'EDNS', 'ENOTFOUND', 'ECONNREFUSED'].includes(code)
    || /^(CONN|AUTH(?:\s|$)|STARTTLS(?:\s|$)|MAIL FROM(?:\s|$)|RCPT TO(?:\s|$))/.test(command);
};

const deliveryErrorDiagnostic = (error) => {
  const raw = String(error?.message || error?.cause?.message || error || 'Erro não identificado.');
  const message = raw
    .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9+/=._-]+/gi, '[autorização ocultada]')
    .replace(/\b(password|senha|token|secret|apikey)\s*[:=]\s*[^\s,;]+/gi, '$1=[oculto]')
    .replace(/:\/\/[^\s/@]+@/g, '://[oculto]@')
    .replace(/[A-Za-z0-9+/_=-]{80,}/g, '[dado oculto]')
    .replace(/\s+/g, ' ')
    .slice(0, 240);
  const code = String(error?.code || error?.cause?.code || '').replace(/[^A-Za-z0-9_]/g, '').slice(0, 50);
  const command = String(error?.command || '').replace(/[^A-Za-z0-9 -]/g, '').slice(0, 50);
  const responseCode = Number(error?.responseCode);
  return {
    message,
    ...(code ? { code } : {}),
    ...(command ? { command } : {}),
    ...(Number.isInteger(responseCode) && responseCode >= 100 && responseCode <= 599
      ? { responseCode } : {})
  };
};

const enrichLegacyReviewLogs = async (logs, getDelivery = store.getDelivery) => Promise.all(
  (Array.isArray(logs) ? logs : []).map(async (record) => {
    const legacyReview = record?.status === 'review'
      || (record?.status === 'resolved' && record.previousStatus === 'review');
    if (!legacyReview || record.deliveryStage || !record.invoiceId || !record.email) {
      return record;
    }
    const attemptId = String(record.manualAttemptId || '').replace(/[^a-zA-Z0-9]/g, '').slice(-20).toLowerCase();
    const deliveryEvent = record.manualResend && attemptId ? `manual_${attemptId}` : record.event;
    try {
      const delivery = await getDelivery(deliveryEvent, record.invoiceId, record.email);
      if (
        delivery?.state !== 'review'
        || !delivery.message
        || delivery.clientReference !== record.clientReference
      ) return record;
      const diagnostic = deliveryErrorDiagnostic(delivery.message);
      return {
        ...record,
        message: record.status === 'resolved'
          ? `Alerta encerrado manualmente, sem reenvio. Falha original: ${diagnostic.message}`
          : `Falha registrada: ${diagnostic.message} A etapa não foi registrada na versão anterior.`,
        diagnostic,
        legacyReview: true
      };
    } catch {
      return record;
    }
  })
);

const saoPauloDate = (value = new Date()) => {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(value).map(({ type, value: part }) => [type, part]));
  return `${parts.year}-${parts.month}-${parts.day}`;
};

const addDays = (date, amount) => {
  const [year, month, day] = String(date).split('-').map(Number);
  const value = new Date(Date.UTC(year, month - 1, day + Number(amount || 0)));
  return value.toISOString().slice(0, 10);
};

const EVENT_PRIORITY = Object.freeze({
  [EVENT_TYPES.initial]: 1,
  [EVENT_TYPES.reminder]: 2,
  [EVENT_TYPES.overdue]: 3
});

const billingEventForInvoice = (invoice, currentDate) => {
  const dueAt = String(invoice?.dueAt || '').slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}$/.test(dueAt)) {
    if (dueAt <= addDays(currentDate, -2)) return EVENT_TYPES.overdue;
    if (dueAt >= currentDate && dueAt <= addDays(currentDate, 2)) return EVENT_TYPES.reminder;
    if (dueAt < currentDate) return null;
  }
  return EVENT_TYPES.initial;
};

const isHistoricalInvoiceBeforeCutoff = (invoice) => {
  const issuedAt = normalizedDateOnly(invoice?.issuedAt);
  return Boolean(issuedAt && issuedAt < AUTOMATIC_BILLING_START_DATE);
};

const automaticBillingEventForInvoice = (invoice, currentDate) => {
  const event = billingEventForInvoice(invoice, currentDate);
  if (!isHistoricalInvoiceBeforeCutoff(invoice)) return event;
  return event === EVENT_TYPES.reminder || event === EVENT_TYPES.overdue ? event : null;
};

const shouldDeferHistoricalInvoice = (invoice, currentDate) => (
  isHistoricalInvoiceBeforeCutoff(invoice)
  && automaticBillingEventForInvoice(invoice, currentDate) === null
);

const buildBillingQueue = ({
  pending = [],
  recent = [],
  reminder = [],
  overdue = [],
  reconciliation = [],
  currentDate
}) => {
  const queue = [];
  const byInvoice = new Map();
  const enqueue = (event, invoices, fromPending = false) => invoices.forEach((invoice) => {
    if (!event) return;
    const invoiceId = String(invoice?.id || '');
    if (!invoiceId) return;
    const current = byInvoice.get(invoiceId);
    if (!current) {
      const item = { key: `${event}:${invoiceId}`, event, invoice, fromPending };
      byInvoice.set(invoiceId, item);
      queue.push(item);
      return;
    }
    const wasFromPending = current.fromPending;
    current.fromPending ||= fromPending;
    if ((EVENT_PRIORITY[event] || 0) >= (EVENT_PRIORITY[current.event] || 0)) {
      current.event = event;
      current.key = `${event}:${invoiceId}`;
      // Um registro pendente contém apenas dados resumidos. Quando a mesma
      // fatura veio da Brudam nesta execução, preserva o objeto completo.
      if (!fromPending || wasFromPending) current.invoice = invoice;
    }
  });

  const pendingInvoices = pending.map((record) => ({
    id: record.invoiceId,
    clientDocument: record.clientCnpj,
    client: record.clientName,
    issuedAt: record.issuedAt,
    dueAt: record.dueAt
  }));
  const actionablePending = pendingInvoices.filter((_invoice, index) => pending[index]?.reason !== 'queued');
  const queuedPending = pendingInvoices.filter((_invoice, index) => pending[index]?.reason === 'queued');
  // A fila técnica já descoberta precisa avançar antes de redescobrir a mesma
  // janela de 72h; cada item será revalidado por ID antes de qualquer envio.
  queuedPending.forEach((invoice) => {
    enqueue(automaticBillingEventForInvoice(invoice, currentDate), [invoice], true);
  });
  // Depois vêm as emissões recentes e os avisos da lista de abertas.
  recent.forEach((invoice) => {
    enqueue(automaticBillingEventForInvoice(invoice, currentDate), [invoice]);
  });
  enqueue(EVENT_TYPES.reminder, reminder);
  actionablePending.forEach((invoice) => {
    enqueue(automaticBillingEventForInvoice(invoice, currentDate), [invoice], true);
  });
  enqueue(EVENT_TYPES.overdue, overdue);
  reconciliation.forEach((invoice) => {
    enqueue(automaticBillingEventForInvoice(invoice, currentDate), [invoice]);
  });
  return queue;
};

const rotateBillingQueue = (queue, cursor = 0) => {
  if (!queue.length) return { queue: [], startIndex: 0 };
  const normalizedCursor = Math.max(0, Number(cursor) || 0);
  const startIndex = normalizedCursor % queue.length;
  return {
    queue: [...queue.slice(startIndex), ...queue.slice(0, startIndex)],
    startIndex
  };
};

const positiveInteger = (value, fallback, maximum) => {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? Math.min(number, maximum) : fallback;
};

const errorChain = (error) => {
  const chain = [];
  let current = error;
  while (current && chain.length < 5) {
    chain.push(current);
    current = current.cause;
  }
  return chain;
};

const isTransientNetworkError = (error) => errorChain(error).some((item) => (
  TRANSIENT_NETWORK_CODES.has(String(item?.code || '').toUpperCase())
  || Number(item?.statusCode || item?.upstreamStatus) === 429
  || String(item?.name || '') === 'AbortError'
  || /fetch failed|connect timeout|network|socket hang up|limite de requisi|too many requests/i
    .test(String(item?.message || ''))
));

const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

const retryTransientNetworkRequest = async (
  operation,
  { attempts = SCAN_REQUEST_ATTEMPTS, wait: waitForRetry = wait } = {}
) => {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await operation(attempt);
    } catch (error) {
      lastError = error;
      if (attempt >= attempts || !isTransientNetworkError(error)) throw error;
      await waitForRetry(400 * attempt);
    }
  }
  throw lastError;
};

const processorConfig = (env = process.env) => ({
  maxInvoices: positiveInteger(env.BILLING_EMAIL_MAX_INVOICES_PER_RUN, 12, 50),
  maxBankReconciliations: positiveInteger(env.BILLING_BANK_RECONCILIATION_MAX_PER_RUN, 8, 25),
  maxPages: positiveInteger(env.BILLING_EMAIL_SCAN_PAGES_PER_RUN, 2, 10),
  deadlineMs: positiveInteger(env.BILLING_EMAIL_DEADLINE_MS, 50000, 55000)
});

const fetchInvoiceScanPage = async (input) => {
  const { query, limit, skip } = buildInvoiceQuery(input);
  const result = await retryTransientNetworkRequest(
    () => authenticatedGet(`/financeiro/faturas?${query}`)
  );
  const rawInvoices = invoiceListFromPayload(result.payload);
  if (!result.response.ok || Number(result.payload?.status) !== 1 || rawInvoices === null) {
    const upstreamMessage = String(result.payload?.message || '').trim();
    const error = new Error(
      upstreamMessage && upstreamMessage.toUpperCase() !== 'OK'
        ? upstreamMessage
        : 'Formato inesperado no retorno de faturas da Brudam.'
    );
    error.statusCode = result.response.status >= 400 ? result.response.status : 502;
    throw error;
  }
  return {
    invoices: normalizeVisibleInvoices(rawInvoices),
    pagination: {
      limit,
      skip,
      hasMore: rawInvoices.length === limit
    }
  };
};

const scanFailure = (scope, error) => ({
  event: 'scan',
  invoiceId: '',
  stage: scope,
  message: `Consulta ${scope} à Brudam não concluída: ${String(error?.message || error).slice(0, 220)}`
});

const scanInvoicesSafely = async (scope, filters, options) => {
  try {
    return {
      scan: await scanInvoices(filters, options),
      error: null
    };
  } catch (error) {
    const failure = scanFailure(scope, error);
    console.warn('[faturamento:cobranca:scan]', {
      stage: scope,
      message: failure.message,
      code: String(error?.cause?.code || error?.code || '')
    });
    return {
      scan: { invoices: [], pages: 0, hasMore: false, nextSkip: options?.startSkip || 0 },
      error: failure
    };
  }
};

const scanInvoices = async (filters, {
  startSkip = 0,
  maxPages = 2,
  refreshFirstPage = false,
  fetch = fetchInvoiceScanPage
} = {}) => {
  const invoices = [];
  const seen = new Set();
  const expected = new URLSearchParams();
  Object.entries(filters).forEach(([key, value]) => expected.set(key, String(value)));
  let skip = startSkip;
  let hasMore = false;
  let pages = 0;
  const collect = (result) => {
    const page = Array.isArray(result.invoices) ? result.invoices : [];
    page.filter((invoice) => invoiceMatchesQuery(invoice, expected))
      .filter(isPendingInvoice)
      .forEach((invoice) => {
        const id = String(invoice.id || '');
        if (!seen.has(id)) {
          seen.add(id);
          invoices.push(invoice);
        }
      });
    return Boolean(result.pagination?.hasMore);
  };
  // A primeira página contém emissões/alterações novas. O cursor continua
  // percorrendo as páginas antigas sem depender apenas de um deslocamento fixo.
  if (refreshFirstPage && startSkip > 0) {
    hasMore = collect(await fetch({ ...filters, limit: PAGE_SIZE, skip: 0 }));
    pages += 1;
    if (!hasMore) return { invoices, pages, hasMore: false, nextSkip: 0 };
  }
  do {
    const result = await fetch({ ...filters, limit: PAGE_SIZE, skip });
    hasMore = collect(result);
    pages += 1;
    skip += PAGE_SIZE;
  } while (hasMore && pages < maxPages + (refreshFirstPage && startSkip > 0 ? 1 : 0));
  return { invoices, pages, hasMore, nextSkip: hasMore ? skip : 0 };
};

const pendingRecord = (
  invoice,
  current,
  now,
  reason = 'doccob',
  message = '',
  { source = 'manual', runId = '' } = {}
) => ({
  invoiceId: String(invoice.id),
  clientCnpj: String(invoice.clientDocument || current?.clientCnpj || '').replace(/\D/g, ''),
  clientName: String(invoice.client || current?.clientName || 'Não informado'),
  issuedAt: invoice.issuedAt || current?.issuedAt || null,
  dueAt: invoice.dueAt || current?.dueAt || null,
  firstSeenAt: current?.firstSeenAt || now,
  lastCheckedAt: now,
  lastCheckSource: source === 'automatic' ? 'automatic' : 'manual',
  ...(runId ? { lastRunId: String(runId) } : {}),
  attempts: Number(current?.attempts || 0) + 1,
  reason,
  ...(message ? { message: String(message).slice(0, 300) } : {})
});

const queuedRecord = (
  invoice,
  now,
  { source = 'manual', runId = '' } = {}
) => ({
  invoiceId: String(invoice.id),
  clientCnpj: String(invoice.clientDocument || '').replace(/\D/g, ''),
  clientName: String(invoice.client || 'Não informado'),
  issuedAt: invoice.issuedAt || null,
  dueAt: invoice.dueAt || null,
  firstSeenAt: now,
  lastCheckedAt: null,
  discoveredBy: source === 'automatic' ? 'automatic' : 'manual',
  ...(runId ? { lastRunId: String(runId) } : {}),
  attempts: 0,
  reason: 'queued'
});

const logOnceWithoutContacts = async ({ event, invoice, addLog, claimDelivery, now }) => {
  const claimed = await claimDelivery(event, invoice.id, PLACEHOLDER_EMAIL, {
    state: 'waiting_contacts',
    createdAt: now
  });
  if (!claimed) return;
  await addLog({
    createdAt: now,
    event,
    status: 'waiting_contacts',
    invoiceId: String(invoice.id),
    clientCnpj: String(invoice.clientDocument || '').replace(/\D/g, ''),
    clientName: invoice.client || 'Não informado',
    message: 'Nenhum e-mail cadastrado para o CNPJ da fatura.'
  });
};

const buildDslDacteAttachment = async ({ invoiceId, doccob, data, context }) => {
  const issuerCnpj = doccob?.invoice?.issuerCnpj || data.issuer?.document;
  if (!isDslIssuer(issuerCnpj)) return null;

  let cteKeys = normalizeCteKeys(
    (Array.isArray(doccob?.transports) ? doccob.transports : [])
      .map((transport) => transport?.accessKey)
  );
  if (!cteKeys.length) {
    const resolved = await context.resolveInvoiceCteKeys(invoiceId);
    cteKeys = normalizeCteKeys(resolved?.cteKeys || []);
  }
  if (!cteKeys.length) {
    throw Object.assign(new Error('A fatura DSL não possui chave CT-e para gerar o DACTE.'), {
      statusCode: 409,
      expose: true
    });
  }

  const xmls = await context.fetchCteXmls(cteKeys);
  if (xmls.length !== cteKeys.length) {
    throw Object.assign(new Error('Não foi possível gerar todos os DACTEs da fatura DSL.'), {
      statusCode: 502,
      expose: true
    });
  }
  return context.buildDactePdf(xmls.map(context.parseCteXml));
};

const initialDeliveryAlreadyCoveredEvent = async ({ event, invoiceId, email, dueAt, context }) => {
  if (event === EVENT_TYPES.initial) return false;
  const initial = await context.getDelivery(EVENT_TYPES.initial, invoiceId, email);
  if (initial?.state !== 'sent') return false;
  const sentTimestamp = new Date(initial.sentAt || '');
  const sentAt = Number.isNaN(sentTimestamp.getTime()) ? '' : saoPauloDate(sentTimestamp);
  const dueDate = String(dueAt || '').slice(0, 10);
  if (!sentAt || !/^\d{4}-\d{2}-\d{2}$/.test(dueDate)) return false;
  if (event === EVENT_TYPES.overdue) return sentAt > dueDate;
  return event === EVENT_TYPES.reminder && sentAt >= addDays(dueDate, -2);
};

const enabledContacts = (category) => Array.isArray(category?.contacts)
  ? category.contacts.filter((contact) => contact?.enabled !== false)
  : [];

const closeSettledInvoiceEvents = async ({ context, invoiceId }) => {
  if (typeof context.markBillingEventCompleted !== 'function') return;
  const completedAt = context.now().toISOString();
  await Promise.all(Object.values(EVENT_TYPES).map((event) => (
    context.markBillingEventCompleted(event, invoiceId, {
      completedAt,
      financialStatus: 'settled'
    })
  )));
};

const buildTwtNfseAttachment = async ({ invoiceId, doccob, data, context }) => {
  const issuerCnpj = doccob?.invoice?.issuerCnpj || data.issuer?.document;
  if (!isTwtIssuer(issuerCnpj)) return null;

  const issuance = await context.issueInvoiceNfse(invoiceId);
  if (issuance?.status !== 'issued') {
    throw Object.assign(new Error('A NFS-e ainda não está pronta para ser anexada.'), {
      statusCode: 409,
      expose: true
    });
  }
  const { xml } = await context.getIssuedNfseXml(invoiceId);
  return context.buildDanfsePdf(xml);
};

const existingDeliveryPlan = async ({ event, invoiceId, category, context }) => {
  const contacts = enabledContacts(category);
  if (contacts.length === 0) return { fullyClaimed: false, recipientCount: 0 };

  const deliveries = new Map();
  let legacyAlertAlreadySent = false;
  for (const contact of contacts) {
    const email = String(contact.email || '').trim().toLocaleLowerCase('pt-BR');
    const delivery = email ? await context.getDelivery(event, invoiceId, email) : null;
    deliveries.set(email, delivery);
    if (event !== EVENT_TYPES.initial && delivery && delivery.alertDeliveryMode !== 'separate') {
      legacyAlertAlreadySent = true;
    }
  }

  const recipients = [...contacts];
  const alertEmail = String(
    context.emailConfig.alertEmail || context.emailConfig.alertCopy || ''
  ).trim().toLocaleLowerCase('pt-BR');
  if (
    event !== EVENT_TYPES.initial
    && alertEmail
    && !legacyAlertAlreadySent
    && !recipients.some((contact) => String(contact.email || '').toLocaleLowerCase('pt-BR') === alertEmail)
  ) {
    recipients.push({ email: alertEmail });
  }

  for (const contact of recipients) {
    const email = String(contact.email || '').trim().toLocaleLowerCase('pt-BR');
    if (!deliveries.has(email)) {
      deliveries.set(email, email ? await context.getDelivery(event, invoiceId, email) : null);
    }
  }
  return {
    fullyClaimed: recipients.length > 0 && recipients.every((contact) => (
      Boolean(deliveries.get(String(contact.email || '').trim().toLocaleLowerCase('pt-BR')))
    )),
    recipientCount: recipients.length
  };
};

const processInvoiceEvent = async ({ event, invoice, context }) => {
  const now = context.now().toISOString();
  const invoiceId = String(invoice.id);
  const blocked = context.blockedInvoiceIds?.has(invoiceId)
    || (typeof context.getInvoiceBlock === 'function'
      && Boolean((await context.getInvoiceBlock(invoiceId))?.blocked));
  if (blocked) {
    context.summary.blocked = Number(context.summary.blocked || 0) + 1;
    return { skipped: 'blocked' };
  }

  const retireSettledInvoice = async () => {
    if (context.pendingByInvoice.has(invoiceId)) {
      await context.removePending(invoiceId);
      context.pendingByInvoice.delete(invoiceId);
    }
    context.summary.settledInvoices = Number(context.summary.settledInvoices || 0) + 1;
    if (
      Array.isArray(context.summary.settledInvoiceIds)
      && !context.summary.settledInvoiceIds.includes(invoiceId)
    ) {
      context.summary.settledInvoiceIds.push(invoiceId);
    }
    await closeSettledInvoiceEvents({ context, invoiceId });
    return { skipped: 'settled' };
  };

  const confirmCurrentFinancialState = async () => {
    let result;
    try {
      result = await retryTransientNetworkRequest(() => (
        context.fetchPendingInvoice({ id: invoiceId, limit: 100 })
      ));
    } catch (cause) {
      throw Object.assign(new Error(
        'O envio foi bloqueado porque não foi possível confirmar que a fatura continua em aberto na Brudam.'
      ), {
        statusCode: 503,
        expose: true,
        code: FINANCIAL_STATUS_UNCONFIRMED_CODE,
        cause
      });
    }
    const currentInvoice = (result?.invoices || []).find((item) => (
      String(item?.id || '').replace(/^0+(?=\d)/, '') === invoiceId.replace(/^0+(?=\d)/, '')
    ));
    if (!currentInvoice) {
      throw Object.assign(new Error(
        'O envio foi bloqueado porque a Brudam não retornou o estado financeiro atual da fatura.'
      ), {
        statusCode: 503,
        expose: true,
        code: FINANCIAL_STATUS_UNCONFIRMED_CODE
      });
    }
    return isPendingInvoice(currentInvoice) ? currentInvoice : null;
  };

  // Toda rota de envio passa por esta confirmação, inclusive atualização e reenvio manual.
  // Na dúvida ou indisponibilidade da Brudam, o comportamento é não enviar.
  const initialFinancialState = await confirmCurrentFinancialState();
  if (!initialFinancialState) return retireSettledInvoice();
  invoice = { ...invoice, ...initialFinancialState, id: invoiceId };

  if (context.doccobPendingIds?.has(String(invoice.id))) return;
  const clientCnpj = String(invoice.clientDocument || '').replace(/\D/g, '');
  const doccob = await context.findDoccobForInvoice({
    invoiceId: invoice.id,
    clientCnpj,
    issuedAt: invoice.issuedAt
  });
  if (!doccob) {
    const current = context.pendingByInvoice.get(String(invoice.id));
    let category = null;
    try {
      category = clientCnpj ? await context.getCategory(clientCnpj) : null;
    } catch {
      // A ausência do cadastro de e-mail não impede o controle de DOCCOB pendente.
    }
    const record = pendingRecord({
      ...invoice,
      client: invoice.client || category?.name || current?.clientName
    }, current, now, 'doccob', '', {
      source: context.source,
      runId: context.runId
    });
    await context.savePending(record);
    context.pendingByInvoice.set(String(invoice.id), record);
    context.doccobPendingIds?.add(String(invoice.id));
    context.summary.pendingDoccob += 1;
    return;
  }
  const jointDelivery = typeof context.getDelivery === 'function'
    ? await context.getDelivery('joint', invoiceId, '__company__') : null;
  if (jointDelivery && jointDelivery.billingEvent === event) {
    context.summary.alreadySent = Number(context.summary.alreadySent || 0) + 1;
    return { skipped: 'joint_delivery' };
  }
  if (typeof context.ensureEmailTransport === 'function') {
    await context.ensureEmailTransport();
  }
  const categoryBeforeInvoiceLookup = clientCnpj ? await context.getCategory(clientCnpj) : null;
  const existingPlan = await existingDeliveryPlan({
    event,
    invoiceId: invoice.id,
    category: categoryBeforeInvoiceLookup,
    context
  });
  if (existingPlan.fullyClaimed) {
    context.summary.alreadySent += existingPlan.recipientCount;
    if (context.pendingByInvoice.has(String(invoice.id))) {
      await context.removePending(invoice.id);
      context.pendingByInvoice.delete(String(invoice.id));
    }
    return;
  }

  let data = await context.fetchInvoicePdfData(invoice.id);
  if (
    Object.prototype.hasOwnProperty.call(data?.invoice || {}, 'balance')
    && !isPendingInvoice(data.invoice)
  ) {
    return retireSettledInvoice();
  }
  const resolvedCnpj = String(data.client?.document || clientCnpj).replace(/\D/g, '');
  const category = resolvedCnpj === clientCnpj
    ? categoryBeforeInvoiceLookup
    : await context.getCategory(resolvedCnpj);
  data = applyCategoryBillingMethod(data, category);
  const contacts = enabledContacts(category);
  const missingCustomerContacts = contacts.length === 0;
  if (missingCustomerContacts) {
    const current = context.pendingByInvoice.get(String(invoice.id));
    const record = pendingRecord({
      ...invoice,
      client: data.client?.tradeName || data.client?.name || invoice.client,
      clientDocument: resolvedCnpj
    }, current, now, 'contacts', '', {
      source: context.source,
      runId: context.runId
    });
    await context.savePending(record);
    context.pendingByInvoice.set(String(invoice.id), record);
    if (!context.manualResend) {
      await logOnceWithoutContacts({
        event,
        invoice: { ...invoice, clientDocument: resolvedCnpj },
        addLog: context.addLog,
        claimDelivery: context.claimDelivery,
        now
      });
    }
    context.summary.waitingContacts += 1;
    if (context.manualResend) return;
  }

  const alertEmail = String(
    context.emailConfig.alertEmail || context.emailConfig.alertCopy || ''
  ).trim().toLocaleLowerCase('pt-BR');
  const knownDeliveries = new Map();
  let legacyAlertAlreadySent = false;
  if (event !== EVENT_TYPES.initial && alertEmail) {
    for (const contact of contacts) {
      const email = String(contact.email).toLocaleLowerCase('pt-BR');
      const delivery = await context.getDelivery(event, invoice.id, email);
      knownDeliveries.set(email, delivery);
      if (delivery && delivery.alertDeliveryMode !== 'separate') {
        legacyAlertAlreadySent = true;
      }
    }
  }
  const recipients = [...contacts];
  if (
    event !== EVENT_TYPES.initial
    && alertEmail
    && !legacyAlertAlreadySent
    && !recipients.some((contact) => String(contact.email).toLocaleLowerCase('pt-BR') === alertEmail)
  ) {
    recipients.push({
      id: '__alerta_interno__',
      firstName: 'Adriano',
      lastName: '',
      email: alertEmail
    });
  }
  if (recipients.length === 0) return;

  const unsentContacts = [];
  let alreadyDelivered = 0;
  for (const contact of recipients) {
    const normalizedEmail = String(contact.email).toLocaleLowerCase('pt-BR');
    const delivery = knownDeliveries.has(normalizedEmail)
      ? knownDeliveries.get(normalizedEmail)
      : await context.getDelivery(event, invoice.id, contact.email);
    const coveredByLateInitial = !delivery && await initialDeliveryAlreadyCoveredEvent({
      event,
      invoiceId: invoice.id,
      email: contact.email,
      dueAt: data.invoice?.dueAt || invoice.dueAt,
      context
    });
    if (!delivery && !coveredByLateInitial) unsentContacts.push(contact);
    else alreadyDelivered += 1;
  }
  context.summary.alreadySent += alreadyDelivered;
  if (unsentContacts.length === 0) {
    if (!missingCustomerContacts && context.pendingByInvoice.has(String(invoice.id))) {
      await context.removePending(invoice.id);
      context.pendingByInvoice.delete(String(invoice.id));
    }
    return;
  }

  const invoicePdf = await context.buildInvoicePdf(data);
  const dactePdf = await buildDslDacteAttachment({
    invoiceId: invoice.id,
    doccob,
    data,
    context
  });
  const tedDoc = data.invoice?.payment?.type === 'ted_doc';
  let bankSlipPdf = null;
  if (!tedDoc) {
    let bankSlip;
    try {
      bankSlip = await context.generateInvoiceBankSlip(invoice.id);
    } catch (error) {
      if (error?.code !== BANK_SLIP_CREATION_BLOCKED_CODE) throw error;
      if (context.pendingByInvoice.has(String(invoice.id))) {
        await context.removePending(invoice.id);
        context.pendingByInvoice.delete(String(invoice.id));
      }
      context.summary.skippedBankSlipCutoff = Number(
        context.summary.skippedBankSlipCutoff || 0
      ) + 1;
      return { skipped: 'bank_slip_before_cutoff' };
    }
    if (bankSlip.status !== 'ready') {
      throw Object.assign(new Error('O boleto ainda não está pronto para ser anexado.'), {
        statusCode: 409,
        expose: true
      });
    }
    bankSlipPdf = await context.getInvoiceBankSlipPdf(invoice.id);
  }
  const nfsePdf = await buildTwtNfseAttachment({
    invoiceId: invoice.id,
    doccob,
    data,
    context
  });

  let retryableDeliveryFailure = false;
  for (const contact of unsentContacts) {
    // Confere cada destinatário imediatamente antes da reserva e do SMTP. Assim uma
    // liquidação ocorrida durante a preparação (ou entre destinatários) interrompe o lote.
    const finalFinancialState = await confirmCurrentFinancialState();
    if (!finalFinancialState) return retireSettledInvoice();
    const internalAlert = contact.id === '__alerta_interno__';
    const contactName = [contact.firstName, contact.lastName].filter(Boolean).join(' ');
    const deliveryEvent = context.deliveryEvent ? context.deliveryEvent(event) : event;
    const clientReference = (context.deliveryReference || deliveryReference)(
      event,
      invoice.id,
      contact.email
    );
    const manualMetadata = context.manualResend
      ? { manualResend: true, manualAttemptId: context.runId }
      : {};
    const deliveryMetadata = internalAlert
      ? { recipientRole: 'internal_alert', ...manualMetadata }
      : event === EVENT_TYPES.initial
        ? manualMetadata
        : { alertDeliveryMode: 'separate', ...manualMetadata };
    const emailPreview = billingEmailPreview({
      event,
      data,
      contact,
      dactePdf,
      nfsePdf,
      bankSlipPdf,
      config: context.emailConfig
    });
    const claimId = randomUUID();
    const claimed = await context.claimDelivery(deliveryEvent, invoice.id, contact.email, {
      state: 'processing',
      claimId,
      createdAt: now,
      clientReference,
      ...deliveryMetadata
    });
    if (!claimed) {
      context.summary.alreadySent += 1;
      continue;
    }
    const logMetadata = {
      event,
      invoiceId: String(invoice.id),
      clientCnpj: resolvedCnpj,
      clientName: data.client?.tradeName || data.client?.name || invoice.client,
      contactName,
      email: contact.email,
      ...(internalAlert ? { recipientRole: 'internal_alert' } : {}),
      clientReference,
      emailPreview,
      ...manualMetadata
    };
    const recordFailure = async (error, stage, definitelyNotAccepted = false, result = null) => {
      const diagnostic = deliveryErrorDiagnostic(error);
      const technicalFields = [
        diagnostic.code && `código ${diagnostic.code}`,
        diagnostic.command && `comando ${diagnostic.command}`,
        diagnostic.responseCode && `SMTP ${diagnostic.responseCode}`
      ].filter(Boolean);
      const diagnosticText = technicalFields.length
        ? `${diagnostic.message} (${technicalFields.join(', ')})`
        : diagnostic.message;
      console.error('[faturamento:cobranca:email]', {
        invoiceId: String(invoice.id), event, stage,
        ...diagnostic
      });
      let released = false;
      if (definitelyNotAccepted) {
        try {
          if (!context.manualResend && !missingCustomerContacts && !retryableDeliveryFailure) {
            const current = context.pendingByInvoice.get(String(invoice.id));
            const pending = pendingRecord({
              ...invoice,
              client: logMetadata.clientName,
              clientDocument: resolvedCnpj
            }, current, context.now().toISOString(), 'email_retry', diagnosticText, {
              source: context.source,
              runId: context.runId
            });
            await context.savePending(pending);
            context.pendingByInvoice.set(String(invoice.id), pending);
          }
          released = await context.releaseDeliveryClaim(
            deliveryEvent, invoice.id, contact.email, claimId
          );
        } catch (releaseError) {
          console.error('[faturamento:cobranca:email-claim]', {
            invoiceId: String(invoice.id), event, stage,
            ...deliveryErrorDiagnostic(releaseError)
          });
        }
      }
      const failedAt = context.now().toISOString();
      if (released) {
        retryableDeliveryFailure ||= !context.manualResend;
        await context.addLog({
          createdAt: failedAt,
          status: 'error',
          deliveryStage: stage,
          retryable: true,
          ...logMetadata,
          message: `E-mail não aceito; nova tentativa permitida. ${diagnosticText}`,
          diagnostic
        });
        context.summary.retryable = Number(context.summary.retryable || 0) + 1;
        return;
      }
      const reviewRecord = {
        state: 'review',
        failedAt,
        clientReference,
        emailPreview,
        deliveryStage: stage,
        smtpAccepted: result ? true : null,
        ...(result ? { messageId: result.messageId, accepted: result.accepted } : {}),
        message: diagnosticText,
        ...deliveryMetadata
      };
      try {
        await context.saveDelivery(deliveryEvent, invoice.id, contact.email, reviewRecord);
      } catch (saveError) {
        console.error('[faturamento:cobranca:email-state]', {
          invoiceId: String(invoice.id), event, stage,
          ...deliveryErrorDiagnostic(saveError)
        });
        // A reserva original permanece; não reenvia sem conferência.
      }
      const message = stage === 'smtp'
        ? `Resultado SMTP incerto; confira no provedor antes de reenviar. ${diagnosticText}`
        : stage === 'persistence'
          ? `SMTP retornou sem erro, mas o registro do envio falhou. ${diagnosticText}`
          : `E-mail não enviado; a reserva não pôde ser liberada. ${diagnosticText}`;
      await context.addLog({
        createdAt: failedAt,
        status: 'review',
        deliveryStage: stage,
        smtpAccepted: result ? true : null,
        ...logMetadata,
        ...(result ? { messageId: result.messageId } : {}),
        message,
        diagnostic
      });
      context.summary.review += 1;
    };

    try {
      await context.saveDeliveryReference(clientReference, {
        event: deliveryEvent,
        billingEvent: event,
        invoiceId: String(invoice.id),
        clientCnpj: resolvedCnpj,
        clientName: data.client?.tradeName || data.client?.name || invoice.client,
        contactName,
        email: contact.email,
        emailPreview,
        ...manualMetadata,
        ...(internalAlert ? { recipientRole: 'internal_alert' } : {})
      });
    } catch (error) {
      await recordFailure(error, 'reference', true);
      continue;
    }

    let result;
    try {
      result = await context.sendBillingEmail({
        event,
        data,
        contact,
        invoicePdf,
        dactePdf,
        nfsePdf,
        bankSlipPdf,
        clientReference,
        transport: context.transport,
        config: context.emailConfig
      });
    } catch (error) {
      await recordFailure(error, 'smtp', definiteSmtpNonDelivery(error));
      continue;
    }

    const record = {
      state: 'sent',
      sentAt: context.now().toISOString(),
      messageId: result.messageId,
      accepted: result.accepted,
      rejected: result.rejected,
      clientReference,
      emailPreview,
      ...deliveryMetadata
    };
    let stateError;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await context.saveDelivery(deliveryEvent, invoice.id, contact.email, record);
        stateError = null;
        break;
      } catch (error) {
        stateError = error;
      }
    }
    if (stateError) {
      await recordFailure(stateError, 'persistence', false, result);
      continue;
    }
    const submittedLog = {
      id: randomUUID(),
      createdAt: record.sentAt,
      status: 'submitted',
      ...logMetadata,
      messageId: result.messageId,
      message: 'Mensagem aceita pelo servidor SMTP configurado; a confirmação de entrega ainda está pendente.'
    };
    try {
      await context.addLog(submittedLog);
    } catch (error) {
      try {
        await context.addLog(submittedLog);
      } catch (retryError) {
        // O envio já foi confirmado no estado persistente; erro do log não autoriza reenvio.
        console.error('[faturamento:cobranca:email-log]', {
          invoiceId: String(invoice.id), event,
          ...deliveryErrorDiagnostic(retryError)
        });
      }
    }
    context.summary.sent += 1;
    context.sentInvoiceIds?.add(String(invoice.id));
  }
  if (!missingCustomerContacts && !retryableDeliveryFailure && context.pendingByInvoice.has(String(invoice.id))) {
    await context.removePending(invoice.id);
    context.pendingByInvoice.delete(String(invoice.id));
  }
};

const createProcessorContext = ({
  summary,
  pendingByInvoice,
  emailConfig,
  transport,
  nowFactory,
  dependencies = {}
}) => ({
  source: summary.source,
  runId: String(dependencies.runId || ''),
  now: nowFactory,
  summary,
  pendingByInvoice,
  emailConfig,
  transport,
  manualResend: Boolean(dependencies.manualResend),
  blockedInvoiceIds: dependencies.blockedInvoiceIds || new Set(),
  sentInvoiceIds: new Set(),
  doccobPendingIds: new Set(),
  findDoccobForInvoice: dependencies.findDoccobForInvoice || findDoccobForInvoice,
  fetchInvoicePdfData: dependencies.fetchInvoicePdfData || fetchInvoicePdfData,
  buildInvoicePdf: dependencies.buildInvoicePdf || buildInvoicePdf,
  resolveInvoiceCteKeys: dependencies.resolveInvoiceCteKeys || resolveInvoiceCteKeys,
  fetchCteXmls: dependencies.fetchCteXmls || fetchCteXmls,
  parseCteXml: dependencies.parseCteXml || parseCteXml,
  buildDactePdf: dependencies.buildDactePdf || buildDactePdf,
  issueInvoiceNfse: dependencies.issueInvoiceNfse || issueInvoiceNfse,
  getIssuedNfseXml: dependencies.getIssuedNfseXml || getIssuedNfseXml,
  buildDanfsePdf: dependencies.buildDanfsePdf || buildDanfsePdf,
  fetchPendingInvoice: dependencies.fetchPendingInvoice || dependencies.fetchInvoices || fetchInvoices,
  generateInvoiceBankSlip: dependencies.generateInvoiceBankSlip || generateInvoiceBankSlip,
  getInvoiceBankSlipPdf: dependencies.getInvoiceBankSlipPdf || getInvoiceBankSlipPdf,
  sendBillingEmail: dependencies.sendBillingEmail || sendBillingEmail,
  deliveryReference: dependencies.deliveryReference || deliveryReference,
  deliveryEvent: dependencies.deliveryEvent || ((event) => event),
  getCategory: dependencies.getCategory || store.getCategory,
  savePending: dependencies.savePending || store.savePending,
  removePending: dependencies.removePending || store.removePending,
  getDelivery: dependencies.getDelivery || store.getDelivery,
  claimDelivery: dependencies.claimDelivery || store.claimDelivery,
  releaseDeliveryClaim: dependencies.releaseDeliveryClaim || store.releaseDeliveryClaim,
  saveDelivery: dependencies.saveDelivery || store.saveDelivery,
  saveDeliveryReference: dependencies.saveDeliveryReference || store.saveDeliveryReference,
  addLog: dependencies.addLog || store.addLog,
  getInvoiceBlock: dependencies.getInvoiceBlock || store.getInvoiceBlock,
  markBillingEventCompleted: dependencies.markBillingEventCompleted || store.markBillingEventCompleted
});

const resendBillingInvoice = async (invoiceId, dependencies = {}) => {
  const normalizedId = String(invoiceId || '').trim().replace(/^0+(?=\d)/, '');
  if (!/^\d{1,20}$/.test(normalizedId) || Number(normalizedId) <= 0) {
    throw Object.assign(new Error('Informe o número da fatura.'), { statusCode: 422, expose: true });
  }
  const fetch = dependencies.fetchInvoice || fetchInvoices;
  const clientCnpj = String(dependencies.clientCnpj || '').replace(/\D/g, '');
  let invoice = null;
  let lookupError = null;
  try {
    const result = await fetch({ id: normalizedId, limit: 100 });
    invoice = result.invoices?.find((item) => String(item.id) === normalizedId) || null;
  } catch (error) {
    lookupError = error;
  }
  if (!invoice && [11, 14].includes(clientCnpj.length)) {
    try {
      const result = await fetch({ cnpj: clientCnpj, limit: 100 });
      invoice = result.invoices?.find((item) => (
        String(item.id) === normalizedId &&
        String(item.clientDocument || '').replace(/\D/g, '') === clientCnpj
      )) || null;
    } catch (error) {
      lookupError ||= error;
    }
  }
  if (!invoice) {
    if (lookupError && ![11, 14].includes(clientCnpj.length)) throw lookupError;
    throw Object.assign(new Error('Fatura não encontrada na Brudam.'), {
      statusCode: 404,
      expose: true
    });
  }
  if ((await (dependencies.getInvoiceBlock || store.getInvoiceBlock)(normalizedId))?.blocked) {
    throw Object.assign(new Error('O envio desta fatura está bloqueado por uma pendência ou bloqueio manual.'), {
      statusCode: 409,
      expose: true
    });
  }
  if (!isPendingInvoice(invoice)) {
    throw Object.assign(new Error('Somente faturas em aberto podem ser reenviadas.'), {
      statusCode: 409,
      expose: true
    });
  }

  const nowFactory = dependencies.now || (() => new Date());
  const currentDate = saoPauloDate(dependencies.currentTime || nowFactory());
  const event = billingEventForInvoice(invoice, currentDate) || EVENT_TYPES.initial;
  const pending = await (dependencies.listPending || store.listPending)();
  const pendingByInvoice = new Map(pending.map((record) => [String(record.invoiceId), record]));
  const summary = {
    source: 'manual',
    currentDate,
    startedAt: nowFactory().toISOString(),
    completedAt: null,
    scanned: 1,
    processed: 0,
    sent: 0,
    alreadySent: 0,
    pendingDoccob: 0,
    waitingContacts: 0,
    settledInvoices: 0,
    skippedBankSlipCutoff: 0,
    blocked: 0,
    review: 0,
    retryable: 0,
    errors: [],
    stoppedByLimit: false
  };
  const emailConfig = dependencies.emailConfig || zohoConfig();
  const transport = dependencies.transport || createZohoTransport(emailConfig);
  const attemptId = String(dependencies.runId || `manual-${Date.now()}`);
  const contextDependencies = {
    ...dependencies,
    runId: attemptId,
    manualResend: true,
    fetchPendingInvoice: dependencies.fetchPendingInvoice || (async ({ id, limit }) => {
      const exact = await fetch({ id, limit });
      if ((exact?.invoices || []).some((item) => String(item.id) === normalizedId)) return exact;
      if ([11, 14].includes(clientCnpj.length)) return fetch({ cnpj: clientCnpj, limit });
      return exact;
    }),
    getDelivery: async () => null,
    deliveryReference: (event, id, email) => deliveryReference(event, id, email, attemptId),
    deliveryEvent: () => `manual_${attemptId.replace(/[^a-zA-Z0-9]/g, '').slice(-20).toLowerCase()}`
  };
  const context = createProcessorContext({
    summary,
    pendingByInvoice,
    emailConfig,
    transport,
    nowFactory,
    dependencies: contextDependencies
  });
  let outcome = null;
  try {
    outcome = await processInvoiceEvent({
      event,
      invoice,
      context
    });
    summary.processed = 1;
  } finally {
    if (!dependencies.transport && typeof transport.close === 'function') transport.close();
  }
  summary.completedAt = nowFactory().toISOString();
  if (outcome?.skipped === 'bank_slip_before_cutoff') {
    throw Object.assign(new Error(
      `A geração de um novo boleto está bloqueada para faturas emitidas antes de ${BANK_SLIP_CREATION_START_DATE.split('-').reverse().join('/')}. O reenvio continua permitido quando já existe boleto registrado ou quando o pagamento é TED/DOC.`
    ), { statusCode: 409, expose: true });
  }
  if (outcome?.skipped === 'blocked') {
    throw Object.assign(new Error('O envio desta fatura está bloqueado manualmente.'), {
      statusCode: 409,
      expose: true
    });
  }
  if (outcome?.skipped === 'settled') {
    throw Object.assign(new Error('A fatura está liquidada e não pode receber cobrança.'), {
      statusCode: 409,
      expose: true
    });
  }
  if (summary.pendingDoccob) {
    throw Object.assign(new Error('O DOCCOB ainda não foi localizado. A cobrança não foi reenviada.'), {
      statusCode: 409,
      expose: true
    });
  }
  if (summary.waitingContacts) {
    throw Object.assign(new Error('Não há destinatário ativo para reenviar esta cobrança.'), {
      statusCode: 409,
      expose: true
    });
  }
  if (!summary.sent) {
    throw Object.assign(new Error(summary.retryable
      ? 'O e-mail não foi aceito pelo SMTP. Consulte o erro técnico nos logs antes de tentar novamente.'
      : 'O resultado do reenvio precisa de conferência nos logs antes de uma nova tentativa.'), {
      statusCode: 502,
      expose: true
    });
  }
  return {
    invoiceId: normalizedId,
    event,
    sent: summary.sent,
    review: summary.review,
    retryable: summary.retryable,
    completedAt: summary.completedAt
  };
};

const compareInvoiceIds = (left, right) => String(left).localeCompare(String(right), 'pt-BR', {
  numeric: true,
  sensitivity: 'base'
});

const refreshBillingPending = async (dependencies = {}) => {
  const config = dependencies.config || processorConfig();
  const currentDate = saoPauloDate(dependencies.currentTime || new Date());
  const nowFactory = dependencies.now || (() => new Date());
  const startedAt = nowFactory();
  const deadline = startedAt.getTime() + config.deadlineMs;
  const pending = await (dependencies.listPending || store.listPending)();
  const pendingByInvoice = new Map(
    pending.map((record) => [String(record.invoiceId), record])
  );
  const workByInvoice = new Map();
  pending
    .filter((record) => record.reason !== 'queued')
    .forEach((record) => workByInvoice.set(String(record.invoiceId), {
      invoiceId: String(record.invoiceId),
      pending: record
    }));
  (Array.isArray(dependencies.issueRecords) ? dependencies.issueRecords : []).forEach((record) => {
    const invoiceId = String(record?.invoiceId || '').replace(/\D/g, '');
    if (!invoiceId || workByInvoice.has(invoiceId)) return;
    workByInvoice.set(invoiceId, { invoiceId, issue: record });
  });

  const after = String(dependencies.after || '').replace(/\D/g, '');
  const available = [...workByInvoice.values()]
    .sort((left, right) => compareInvoiceIds(left.invoiceId, right.invoiceId))
    .filter((item) => !after || compareInvoiceIds(item.invoiceId, after) > 0);
  const batch = available.slice(0, config.maxInvoices);
  const summary = {
    source: 'pending_refresh',
    currentDate,
    startedAt: startedAt.toISOString(),
    completedAt: null,
    scanned: workByInvoice.size,
    processed: 0,
    sent: 0,
    alreadySent: 0,
    pendingDoccob: 0,
    waitingContacts: 0,
    settledInvoices: 0,
    settledInvoiceIds: [],
    resolved: 0,
    checkedOnly: 0,
    skippedBankSlipCutoff: 0,
    blocked: 0,
    review: 0,
    retryable: 0,
    deferredHistorical: 0,
    remaining: Math.max(0, available.length - batch.length),
    nextAfter: available.length > batch.length && batch.length
      ? batch[batch.length - 1].invoiceId
      : '',
    errors: [],
    stoppedByLimit: available.length > batch.length
  };
  let emailConfig = dependencies.emailConfig || null;
  let transport = dependencies.transport || null;
  let ownedTransport = false;
  const context = createProcessorContext({
    summary,
    pendingByInvoice,
    emailConfig: emailConfig || {},
    transport,
    nowFactory,
    dependencies: { ...dependencies, blockedInvoiceIds: new Set() }
  });
  context.ensureEmailTransport = async () => {
    if (!emailConfig) emailConfig = zohoConfig();
    if (!transport) {
      transport = createZohoTransport(emailConfig);
      ownedTransport = true;
    }
    context.emailConfig = emailConfig;
    context.transport = transport;
  };
  const pause = dependencies.pendingRefreshWait || wait;
  const intervalMs = Number.isFinite(Number(dependencies.pendingRefreshIntervalMs))
    ? Math.max(0, Number(dependencies.pendingRefreshIntervalMs))
    : 375;
  let lastCheckedId = '';

  try {
    for (let index = 0; index < batch.length; index += 1) {
      const item = batch[index];
      if (Date.now() >= deadline) {
        summary.stoppedByLimit = true;
        summary.remaining += batch.length - index;
        summary.nextAfter = lastCheckedId || after;
        break;
      }
      if (index > 0 && intervalMs) await pause(intervalMs);
      let currentInvoice = null;
      try {
        const refreshed = await retryTransientNetworkRequest(() => (
          context.fetchPendingInvoice({ id: item.invoiceId, limit: 100 })
        ));
        currentInvoice = (refreshed?.invoices || []).find((invoice) => (
          String(invoice.id) === item.invoiceId
        )) || null;
        if (!currentInvoice) {
          throw Object.assign(new Error('Fatura não encontrada na Brudam durante a atualização.'), {
            statusCode: 404
          });
        }

        if (!isPendingInvoice(currentInvoice)) {
          if (pendingByInvoice.has(item.invoiceId)) {
            await context.removePending(item.invoiceId);
            pendingByInvoice.delete(item.invoiceId);
          }
          await closeSettledInvoiceEvents({ context, invoiceId: item.invoiceId });
          summary.settledInvoices += 1;
          summary.settledInvoiceIds.push(item.invoiceId);
          summary.processed += 1;
          lastCheckedId = item.invoiceId;
          continue;
        }

        if (!item.pending) {
          summary.checkedOnly += 1;
          summary.processed += 1;
          lastCheckedId = item.invoiceId;
          continue;
        }

        const invoice = { ...item.pending, ...currentInvoice, id: item.invoiceId };
        const event = automaticBillingEventForInvoice(invoice, currentDate);
        if (!event) {
          await context.removePending(item.invoiceId);
          pendingByInvoice.delete(item.invoiceId);
          summary.deferredHistorical += 1;
          summary.processed += 1;
          lastCheckedId = item.invoiceId;
          continue;
        }

        if ((await context.getInvoiceBlock(item.invoiceId))?.blocked) {
          summary.blocked += 1;
          summary.processed += 1;
          lastCheckedId = item.invoiceId;
          continue;
        }
        if (intervalMs) await pause(intervalMs);
        await processInvoiceEvent({ event, invoice, context });
        if (!pendingByInvoice.has(item.invoiceId)) {
          summary.resolved += 1;
          await context.markBillingEventCompleted(event, item.invoiceId, {
            completedAt: context.now().toISOString(),
            clientCnpj: String(invoice.clientDocument || '').replace(/\D/g, ''),
            source: 'pending_refresh'
          });
        }
      } catch (error) {
        summary.errors.push({
          event: 'pending_refresh',
          invoiceId: item.invoiceId,
          message: String(error.message || error).slice(0, 300)
        });
        if (currentInvoice && item.pending && isPendingInvoice(currentInvoice)) {
          const record = pendingRecord(
            { ...item.pending, ...currentInvoice, id: item.invoiceId },
            pendingByInvoice.get(item.invoiceId),
            context.now().toISOString(),
            'processing_error',
            String(error.message || error),
            { source: 'manual', runId: dependencies.runId }
          );
          await context.savePending(record);
          pendingByInvoice.set(item.invoiceId, record);
        }
      }
      summary.processed += 1;
      lastCheckedId = item.invoiceId;
    }
  } finally {
    if (ownedTransport && typeof transport?.close === 'function') transport.close();
  }
  summary.completedAt = nowFactory().toISOString();
  return summary;
};

const runBillingCollection = async (dependencies = {}) => {
  const config = dependencies.config || processorConfig();
  const continuation = Boolean(dependencies.continuation);
  const currentDate = saoPauloDate(dependencies.currentTime || new Date());
  const nowFactory = dependencies.now || (() => new Date());
  const startedAt = nowFactory();
  const deadline = startedAt.getTime() + config.deadlineMs;
  const recentFrom = saoPauloDate(new Date(
    new Date(dependencies.currentTime || new Date()).getTime() - 72 * 60 * 60 * 1000
  ));
  // A baixa bancária termina antes de ler a fila ou buscar faturas na Brudam.
  // Assim, a cobrança usa o estado financeiro atualizado nesta execução.
  const bankReconciliation = continuation
    ? { checked: 0, settled: 0, alreadySettled: 0, pending: 0, errors: [] }
    : dependencies.bankReconciliationSummary
    ? { ...dependencies.bankReconciliationSummary,
      errors: dependencies.bankReconciliationSummary.errors || [] }
    : await (dependencies.reconcileBankPayments || reconcileBankPayments)({
      currentDate,
      maxRecords: config.maxBankReconciliations
    }, dependencies).catch((error) => ({
      checked: 0,
      settled: 0,
      alreadySettled: 0,
      pending: 0,
      errors: [{
        invoiceId: '',
        bank: '',
        message: String(error.message || error).slice(0, 300)
      }]
    }));
  if (bankReconciliation.errors.some((error) => !/^\d{1,20}$/.test(String(error.invoiceId || '')))) {
    throw new Error('Falha bancária sem fatura identificada; cobrança não iniciada.');
  }
  const [pending, recentCursor, openStart] = await Promise.all([
    (dependencies.listPending || store.listPending)(),
    continuation ? { from: recentFrom, skip: 0 } :
      (dependencies.getRecentIssuedCursor || store.getRecentIssuedCursor)(),
    continuation ? 0 : (dependencies.getOpenInvoiceCursor || store.getOpenInvoiceCursor)()
  ]);
  const currentPending = pending;
  const pendingByInvoice = new Map(
    currentPending.map((record) => [String(record.invoiceId), record])
  );
  const fetch = dependencies.fetchInvoices || fetchInvoiceScanPage;

  const emptyScan = { invoices: [], pages: 0, hasMore: false, nextSkip: 0 };
  let recentResult = { scan: emptyScan, error: null };
  let openResult = { scan: emptyScan, error: null };
  if (!continuation) {
    // A Brudam filtra emissão por data, não por hora. Incluímos todo o dia
    // da borda de 72h para que nenhuma fatura dessa janela seja omitida.
    recentResult = await scanInvoicesSafely('faturas emitidas nas últimas 72 horas', {
      'emissao[gte]': recentFrom,
      'emissao[lte]': currentDate,
      status: '0'
    }, {
      // O cursor não volta ao início à meia-noite: com muitas emissões,
      // reiniciá-lo diariamente deixaria as páginas finais sem leitura.
      startSkip: recentCursor.skip,
      maxPages: config.maxPages,
      refreshFirstPage: true,
      fetch
    });
    if (!recentResult.error) {
      await (dependencies.saveRecentIssuedCursor || store.saveRecentIssuedCursor)({
        from: recentFrom,
        skip: recentResult.scan.nextSkip
      });
    }
    // Somente depois da busca das emissões recentes percorremos todas as
    // abertas, reservando para aviso apenas as próximas ou já vencidas.
    openResult = await scanInvoicesSafely('faturas em aberto para avisos', { status: '0' }, {
      startSkip: openStart,
      maxPages: config.maxPages,
      refreshFirstPage: true,
      fetch
    });
    if (!openResult.error) {
      await (dependencies.saveOpenInvoiceCursor || store.saveOpenInvoiceCursor)(openResult.scan.nextSkip);
    }
  }
  const recentScan = recentResult.scan;
  const openScan = openResult.scan;
  const reminderInvoices = openScan.invoices.filter((invoice) =>
    automaticBillingEventForInvoice(invoice, currentDate) === EVENT_TYPES.reminder);
  const overdueInvoices = openScan.invoices.filter((invoice) =>
    automaticBillingEventForInvoice(invoice, currentDate) === EVENT_TYPES.overdue);
  const reconciliationErrors = (bankReconciliation.errors || []).map((error) => ({
    event: 'bank_reconciliation',
    invoiceId: String(error.invoiceId || ''),
    stage: error.bank ? `conciliação ${error.bank}` : 'conciliação bancária',
    message: String(error.message || 'Falha na conciliação bancária.').slice(0, 300)
  }));
  const scanErrors = [recentResult.error, openResult.error].filter(Boolean);

  const queuedForRun = currentPending.filter((record) => (
    record.reason === 'queued'
    && (!continuation || !dependencies.runId ||
      String(record.lastRunId || '') === String(dependencies.runId))
  )).sort((left, right) => (
    String(left.firstSeenAt || '').localeCompare(String(right.firstSeenAt || '')) ||
    String(left.invoiceId).localeCompare(String(right.invoiceId), 'pt-BR', { numeric: true })
  ));
  const queue = buildBillingQueue({
    pending: queuedForRun,
    recent: recentScan.invoices,
    reminder: reminderInvoices,
    overdue: overdueInvoices,
    reconciliation: [],
    currentDate
  });
  const blockedInvoiceIds = new Set(
    await (dependencies.listBlockedInvoiceIds || store.listBlockedInvoiceIds)()
  );
  // Uma falha de conciliação não autoriza cobrar a fatura cuja situação
  // bancária permaneceu incerta, ainda que as demais possam prosseguir.
  bankReconciliation.errors.forEach((error) => {
    if (/^\d{1,20}$/.test(String(error.invoiceId || ''))) {
      blockedInvoiceIds.add(String(error.invoiceId));
    }
  });
  const unblockedQueue = queue.filter(({ invoice }) => !blockedInvoiceIds.has(String(invoice.id)));
  const completedEventFields = await (
    dependencies.getCompletedBillingEvents || store.getCompletedBillingEvents
  )(unblockedQueue.map(({ event, invoice }) => ({ event, invoiceId: invoice.id })));
  const completedQueuedIds = unblockedQueue
    .filter((item) => item.fromPending && completedEventFields.has(item.key) &&
      pendingByInvoice.get(String(item.invoice.id))?.reason === 'queued')
    .map((item) => String(item.invoice.id));
  if (completedQueuedIds.length) {
    await (dependencies.removePendingBatch || store.removePendingBatch)(completedQueuedIds);
    completedQueuedIds.forEach((invoiceId) => pendingByInvoice.delete(invoiceId));
  }
  const activeQueue = unblockedQueue.filter(({ key }) => !completedEventFields.has(key));
  const discoveredAt = nowFactory().toISOString();
  const newlyQueued = activeQueue
    .filter(({ invoice }) => !pendingByInvoice.has(String(invoice.id)))
    .map(({ invoice }) => queuedRecord(invoice, discoveredAt, {
      source: dependencies.source,
      runId: dependencies.runId
    }));
  if (newlyQueued.length) {
    await (dependencies.savePendingBatch || store.savePendingBatch)(newlyQueued);
    newlyQueued.forEach((record) => pendingByInvoice.set(record.invoiceId, record));
  }
  const processingQueue = activeQueue;

  const summary = {
    source: dependencies.source === 'automatic' ? 'automatic' : 'manual',
    continuation,
    currentDate,
    startedAt: startedAt.toISOString(),
    completedAt: null,
    scanned: queue.length,
    discovered: newlyQueued.length,
    reconciled: Number(bankReconciliation.checked || 0),
    bankSettled: Number(bankReconciliation.settled || 0),
    bankAlreadySettled: Number(bankReconciliation.alreadySettled || 0),
    bankPending: Number(bankReconciliation.pending || 0),
    processed: 0,
    sent: 0,
    alreadySent: 0,
    pendingDoccob: 0,
    waitingContacts: 0,
    settledInvoices: Number(bankReconciliation.settled || 0) +
      Number(bankReconciliation.alreadySettled || 0),
    skippedBankSlipCutoff: 0,
    blocked: queue.length - unblockedQueue.length,
    alreadyCompleted: unblockedQueue.length - activeQueue.length,
    deferredHistorical: 0,
    scanFailures: scanErrors.length,
    remaining: 0,
    review: 0,
    retryable: 0,
    errors: [...reconciliationErrors, ...scanErrors],
    stoppedByLimit: false
  };

  const emailConfig = dependencies.emailConfig || zohoConfig();
  const transport = dependencies.transport || createZohoTransport(emailConfig);
  const context = createProcessorContext({
    summary,
    pendingByInvoice,
    emailConfig,
    transport,
    nowFactory,
    dependencies: { ...dependencies, blockedInvoiceIds }
  });

  let examined = 0;
  try {
    for (const item of processingQueue) {
      if (summary.processed >= config.maxInvoices || Date.now() >= deadline) {
        summary.stoppedByLimit = true;
        break;
      }
      examined += 1;
      try {
        if (item.event !== EVENT_TYPES.initial && context.sentInvoiceIds.has(String(item.invoice.id))) {
          summary.processed += 1;
          continue;
        }
        const outcome = await processInvoiceEvent({ ...item, context });
        if (
          outcome?.skipped !== 'blocked'
          && !context.pendingByInvoice.has(String(item.invoice.id))
        ) {
          await context.markBillingEventCompleted(item.event, item.invoice.id, {
            completedAt: context.now().toISOString(),
            clientCnpj: String(item.invoice.clientDocument || '').replace(/\D/g, '')
          });
        }
      } catch (error) {
        const failure = {
          event: item.event,
          invoiceId: String(item.invoice.id),
          message: String(error.message || error).slice(0, 300)
        };
        summary.errors.push(failure);
        if (isTerminalBillingFailure(failure)) {
          try {
            await context.removePending(item.invoice.id);
            context.pendingByInvoice.delete(String(item.invoice.id));
            await context.markBillingEventCompleted(item.event, item.invoice.id, {
              completedAt: context.now().toISOString(),
              terminalFailure: failure.message
            });
          } catch {
            // O log preserva o diagnóstico mesmo se a limpeza do estado antigo falhar.
          }
        } else {
          try {
            const current = context.pendingByInvoice.get(String(item.invoice.id));
            const record = pendingRecord(
              item.invoice,
              current,
              context.now().toISOString(),
              'processing_error',
              failure.message,
              {
                source: context.source,
                runId: context.runId
              }
            );
            await context.savePending(record);
            context.pendingByInvoice.set(String(item.invoice.id), record);
          } catch {
            // O erro original continua disponível no log mesmo se a fila não puder ser atualizada.
          }
        }
        await context.addLog({
          event: item.event,
          status: 'error',
          invoiceId: failure.invoiceId,
          clientCnpj: item.invoice.clientDocument,
          clientName: item.invoice.client,
          message: failure.message
        });
      }
      summary.processed += 1;
    }
  } finally {
    summary.remaining = summary.stoppedByLimit
      ? Math.max(0, activeQueue.length - examined)
      : 0;
    if (!dependencies.transport && typeof transport.close === 'function') transport.close();
  }
  summary.completedAt = nowFactory().toISOString();
  return summary;
};

module.exports = {
  PAGE_SIZE,
  PLACEHOLDER_EMAIL,
  saoPauloDate,
  addDays,
  billingEventForInvoice,
  automaticBillingEventForInvoice,
  shouldDeferHistoricalInvoice,
  buildBillingQueue,
  rotateBillingQueue,
  isTransientNetworkError,
  enrichLegacyReviewLogs,
  retryTransientNetworkRequest,
  processorConfig,
  fetchInvoiceScanPage,
  scanInvoices,
  pendingRecord,
  queuedRecord,
  buildDslDacteAttachment,
  buildTwtNfseAttachment,
  initialDeliveryAlreadyCoveredEvent,
  existingDeliveryPlan,
  isTerminalBillingFailure,
  processInvoiceEvent,
  createProcessorContext,
  resendBillingInvoice,
  refreshBillingPending,
  runBillingCollection
};
