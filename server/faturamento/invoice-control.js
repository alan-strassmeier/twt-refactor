const { requiresTedDocForCategory } = require('./billing-rules');
const boletoStore = require('./boleto-store');
const cobrancaStore = require('./cobranca-store');
const { isTerminalBillingFailure } = require('./billing-failures');
const { resolveDoccobPendingStatus } = require('./doccob-pending-status');

const digits = (value) => String(value || '').replace(/\D/g, '');

const controlState = (code, label, tone = 'neutral', detail = '') => ({
  code,
  label,
  tone,
  ...(detail ? { detail } : {})
});

const saoPauloToday = (now = new Date()) => {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(now).map(({ type, value }) => [type, value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
};

const billingWhatsappText = (invoice, now = new Date()) => {
  const invoiceId = String(invoice?.id || '').trim() || 'não informada';
  const dueAt = String(invoice?.dueAt || '').slice(0, 10);
  const formattedDueAt = /^\d{4}-\d{2}-\d{2}$/.test(dueAt)
    ? dueAt.split('-').reverse().join('/')
    : 'não informado';
  const amount = new Intl.NumberFormat('pt-BR', {
    style: 'currency',
    currency: 'BRL'
  }).format(Number(invoice?.balance) > 0 ? Number(invoice.balance) : Number(invoice?.total) || 0);
  const client = String(invoice?.client || '').trim();
  const overdue = dueAt && dueAt < saoPauloToday(now);
  const lines = [
    'Olá! Tudo bem?',
    '',
    overdue
      ? `A fatura ${invoiceId}, com vencimento em ${formattedDueAt}, no valor de ${amount}, encontra-se em aberto.`
      : `Segue um lembrete sobre a fatura ${invoiceId}, com vencimento em ${formattedDueAt}, no valor de ${amount}.`,
    ...(client ? [`Cliente: ${client}.`] : []),
    overdue
      ? 'Poderia nos informar a previsão de pagamento?'
      : 'Os documentos foram encaminhados por e-mail.',
    '',
    'Em caso de dúvidas, estamos à disposição.',
    'TWT LOG'
  ];
  return lines.join('\n');
};

const financialState = (invoice, now = new Date()) => {
  const label = String(invoice?.statusLabel || '').toLocaleLowerCase('pt-BR');
  if (Number(invoice?.status) === 2 || label.includes('cancel')) {
    return controlState('cancelled', 'Cancelada', 'neutral');
  }
  if (Number(invoice?.status) === 1 || ['liquid', 'pago', 'quitad'].some((term) => label.includes(term))) {
    return controlState('paid', 'Liquidada', 'success');
  }
  const dueAt = String(invoice?.dueAt || '').slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}$/.test(dueAt) && dueAt < saoPauloToday(now)) {
    return controlState('overdue', 'Vencida', 'danger');
  }
  return controlState('open', 'Em aberto', 'warning');
};

const documentState = (pending, logs = []) => {
  if (pending?.doccobLocated) {
    return controlState('doccob_located', 'DOCCOB localizado', 'success',
      'Documento localizado; demais documentos e envio ainda dependem do processamento.');
  }
  if (pending?.reason === 'queued' && !logs.length) {
    return controlState('queued', 'Aguardando processamento', 'neutral');
  }
  if (pending?.reason === 'doccob') {
    return controlState('awaiting_doccob', 'Aguardando DOCCOB', 'warning', pending.message || '');
  }
  if (
    pending?.reason === 'processing_error' &&
    /dacte|ct-?e|xml|document/i.test(String(pending.message || ''))
  ) {
    return controlState('dacte_unavailable', 'DACTE indisponível', 'danger', pending.message || '');
  }
  if (logs.length || pending?.reason === 'contacts') {
    return controlState('complete', 'Documentos prontos', 'success');
  }
  return controlState('unchecked', 'A conferir', 'neutral');
};

const failedDeliveryStatuses = new Set([
  'soft_bounce', 'hard_bounce', 'bounced', 'review', 'error'
]);
const pendingDeliveryStatuses = new Set(['accepted', 'submitted']);

const collectionLogTime = log => {
  const time = Date.parse(log?.createdAt || '');
  return Number.isFinite(time) ? time : 0;
};

const currentCollectionLogs = logs => {
  // History stays intact. The summary only uses the latest state per recipient.
  // In an ambiguous timestamp tie, keep failures visible rather than infer delivery.
  const rank = log => failedDeliveryStatuses.has(log.status) ? 5
    : log.status === 'waiting_contacts' ? 4 : log.status === 'resolved' ? 3
      : log.status === 'delivered' ? 2 : pendingDeliveryStatuses.has(log.status) ? 1 : 0;
  const latest = new Map();
  const ordered = [...logs].sort((left, right) =>
    collectionLogTime(right) - collectionLogTime(left) || rank(right) - rank(left));
  for (const log of ordered) {
    const email = String(log.email || '').trim().toLowerCase();
    const key = email ? `email:${email}` : log.clientReference ? `reference:${log.clientReference}` : 'processing';
    if (!latest.has(key)) latest.set(key, log);
  }
  const deliveries = [...latest.entries()].filter(([key]) => key !== 'processing').map(([, log]) => log);
  const general = latest.get('processing');
  const newestDelivery = Math.max(-1, ...deliveries.map(collectionLogTime));
  // A later actual send supersedes an old pre-send failure (e.g. rejected NFS-e).
  if (general && collectionLogTime(general) >= newestDelivery) deliveries.push(general);
  return deliveries;
};

const collectionState = (logs = []) => {
  if (!logs.length) return controlState('not_sent', 'Não enviada', 'neutral');
  logs = currentCollectionLogs(logs);
  const deliveryLogs = logs.filter((log) => log.email || log.clientReference);
  const hasDelivered = deliveryLogs.some((log) => log.status === 'delivered');
  if (hasDelivered && logs.every((log) => log.status === 'delivered')) {
    return controlState('delivered', 'Entregue', 'success');
  }
  if (hasDelivered) {
    return controlState('partial', 'Entrega parcial', 'warning');
  }
  if (logs.some((log) => failedDeliveryStatuses.has(log.status))) {
    return controlState('failed', 'Falha no envio', 'danger');
  }
  if (logs.some((log) => log.status === 'waiting_contacts')) {
    return controlState('no_contacts', 'Sem destinatário', 'warning');
  }
  if (logs.some((log) => log.status === 'resolved')) {
    return controlState('resolved', 'Ocorrência encerrada', 'neutral',
      'Encerrar um alerta não confirma a entrega nem reenvia o e-mail.');
  }
  if (logs.some((log) => pendingDeliveryStatuses.has(log.status))) {
    return controlState('sent', 'Enviada', 'info', 'Aguardando confirmação de entrega.');
  }
  return controlState('not_sent', 'Não enviada', 'neutral');
};

const paymentState = (invoice, bankRecord, category) => {
  if (requiresTedDocForCategory(category)) {
    return controlState('ted_doc', 'TED/DOC', 'info');
  }
  if (bankRecord?.state === 'ready' && bankRecord.bankSlipId) {
    const bank = bankRecord.bank === 'itau' ? 'Itaú' : bankRecord.bank === 'bradesco' ? 'Bradesco' : 'banco';
    return controlState('registered', `Boleto ${bank}`, 'success');
  }
  if (bankRecord?.state === 'review') {
    return controlState('bank_error', 'Conferir no banco', 'danger');
  }
  if (bankRecord?.state === 'processing') {
    return controlState('processing', 'Em processamento', 'warning');
  }
  if (bankRecord?.state === 'validated') {
    return controlState('validated', 'Somente validado', 'warning');
  }
  return controlState('not_generated', 'Não gerado', 'neutral');
};

const invoiceControl = (invoice, {
  pending = null,
  logs = [],
  bankRecord = null,
  category = null,
  now = new Date()
} = {}) => ({
  financial: financialState(invoice, now),
  documents: documentState(pending, logs),
  collection: collectionState(logs),
  payment: paymentState(invoice, bankRecord, category)
});

const groupByInvoice = (records) => {
  const groups = new Map();
  for (const record of Array.isArray(records) ? records : []) {
    const id = digits(record?.invoiceId);
    if (!id) continue;
    const current = groups.get(id) || [];
    current.push(record);
    groups.set(id, current);
  }
  return groups;
};

const enrichInvoicesWithControl = async (invoices, dependencies = {}) => {
  if (!Array.isArray(invoices) || !invoices.length) return invoices || [];
  const listPending = dependencies.listPending || cobrancaStore.listPending;
  const listLogs = dependencies.listLogs || cobrancaStore.filteredLogs;
  const getBankSlipRecords = dependencies.getBankSlipRecords || boletoStore.getBankSlipRecords;
  const listCategories = dependencies.listCategories || cobrancaStore.listCategories;
  const [pending, logs, bankRecords, categories] = await Promise.all([
    listPending(),
    listLogs(),
    getBankSlipRecords(invoices.map((invoice) => invoice.id)),
    listCategories()
  ]);
  const invoiceIds = new Set(invoices.map(invoice => digits(invoice.id)));
  const currentPending = await resolveDoccobPendingStatus(
    pending.filter(record => invoiceIds.has(digits(record.invoiceId))),
    { findDoccob: dependencies.findDoccobForInvoice });
  const pendingByInvoice = new Map(currentPending.map((record) => [digits(record.invoiceId), record]));
  const logsByInvoice = groupByInvoice(logs);
  const categoriesByCnpj = new Map(categories.map((category) => [digits(category.cnpj), category]));
  return invoices.map((invoice) => {
    const id = digits(invoice.id);
    return {
      ...invoice,
      control: invoiceControl(invoice, {
        pending: pendingByInvoice.get(id),
        logs: logsByInvoice.get(id) || [],
        bankRecord: bankRecords.get(id),
        category: categoriesByCnpj.get(digits(invoice.clientDocument)),
        now: dependencies.now?.() || new Date()
      })
    };
  });
};

const priorityFor = (record, type, now = new Date()) => {
  const dueAt = String(record?.dueAt || '').slice(0, 10);
  if (dueAt && dueAt < saoPauloToday(now)) return 'critical';
  if (type === 'email' || type === 'payment' || record?.reason === 'processing_error') return 'high';
  return 'medium';
};

const issueFromPending = (record, now) => {
  const message = String(record.message || '');
  const type = record.reason === 'contacts'
    ? 'contacts'
    : record.reason === 'doccob'
      ? 'documents'
      : record.reason === 'email_retry'
        ? 'email'
      : /boleto|banco|ita[uú]|bradesco/i.test(message)
        ? 'payment'
        : /dacte|ct-?e|xml|document/i.test(message)
          ? 'documents'
          : 'processing';
  const labels = {
    contacts: 'Cadastrar destinatário',
    documents: record.reason === 'doccob' ? 'Aguardando DOCCOB' : 'Falha nos documentos',
    payment: 'Falha no boleto',
    email: 'E-mail não enviado; nova tentativa pendente',
    processing: record.reason === 'queued' ? 'Aguardando processamento' : 'Falha no processamento'
  };
  return {
    id: `pending:${digits(record.invoiceId)}`,
    type,
    priority: priorityFor(record, type, now),
    invoiceId: String(record.invoiceId || ''),
    clientName: record.clientName || 'Não informado',
    clientCnpj: digits(record.clientCnpj),
    issuedAt: record.issuedAt || '',
    dueAt: record.dueAt || '',
    updatedAt: record.lastCheckedAt || record.firstSeenAt || '',
    title: labels[type],
    message: message || labels[type],
    action: type === 'contacts'
      ? 'contacts'
      : type === 'documents'
        ? 'documents'
        : type === 'payment'
          ? 'payment'
          : type === 'email'
            ? 'logs'
          : 'invoice'
  };
};

const issueFromLog = (record, now) => ({
  id: `log:${record.id || record.clientReference || `${digits(record.invoiceId)}:${record.email || ''}`}`,
  type: record.status === 'waiting_contacts' ? 'contacts' : 'email',
  priority: priorityFor(record, 'email', now),
  invoiceId: String(record.invoiceId || ''),
  clientName: record.clientName || 'Não informado',
  clientCnpj: digits(record.clientCnpj),
  dueAt: record.dueAt || '',
  updatedAt: record.createdAt || '',
  title: record.status === 'waiting_contacts'
    ? 'Cadastrar destinatário'
    : record.retryable
      ? 'E-mail não aceito; nova tentativa pendente'
      : record.status === 'review'
        ? 'Resultado do envio em conferência'
        : 'Falha na entrega do e-mail',
  message: record.message || 'O envio precisa de conferência.',
  email: record.email || '',
  action: record.status === 'waiting_contacts' ? 'contacts' : 'logs'
});

const buildUnifiedIssues = ({
  pending = [],
  logs = [],
  activeContactCnpjs = [],
  now = new Date()
} = {}) => {
  const activeContacts = new Set([...activeContactCnpjs].map(digits));
  const pendingContactInvoices = new Set(pending
    .filter((record) => record.reason === 'contacts')
    .map((record) => digits(record.invoiceId)));
  const issues = pending
    .filter((record) => record.reason !== 'queued')
    .filter((record) => (
      record.reason !== 'contacts' || !activeContacts.has(digits(record.clientCnpj))
    ))
    .filter((record) => !isTerminalBillingFailure(record))
    .map((record) => issueFromPending(record, now));
  const pendingKeys = new Set(issues.map((issue) => `${digits(issue.invoiceId)}:${issue.type}`));
  for (const log of logs) {
    if (isTerminalBillingFailure(log)) continue;
    if (!failedDeliveryStatuses.has(log.status) && log.status !== 'waiting_contacts') continue;
    if (
      log.status === 'waiting_contacts'
      && !pendingContactInvoices.has(digits(log.invoiceId))
    ) continue;
    if (log.status === 'waiting_contacts' && activeContacts.has(digits(log.clientCnpj))) continue;
    if (log.status === 'error' && !log.email && !log.clientReference) continue;
    const issue = issueFromLog(log, now);
    const key = `${digits(issue.invoiceId)}:${issue.type}`;
    if (pendingKeys.has(key)) continue;
    pendingKeys.add(key);
    issues.push(issue);
  }
  const rank = { critical: 0, high: 1, medium: 2 };
  return issues.sort((left, right) =>
    (rank[left.priority] ?? 9) - (rank[right.priority] ?? 9) ||
    String(left.dueAt || '9999').localeCompare(String(right.dueAt || '9999')) ||
    String(right.updatedAt || '').localeCompare(String(left.updatedAt || ''))
  );
};

const issueSummary = (issues) => ({
  critical: issues.filter((issue) => issue.priority === 'critical').length,
  documents: issues.filter((issue) => issue.type === 'documents').length,
  contacts: issues.filter((issue) => issue.type === 'contacts').length,
  email: issues.filter((issue) => issue.type === 'email').length,
  payment: issues.filter((issue) => issue.type === 'payment').length
});

const buildInvoiceTimeline = ({ invoice, pending = null, logs = [], bankRecord = null } = {}) => {
  const timeline = [];
  if (invoice?.issuedAt) timeline.push({
    at: invoice.issuedAt,
    type: 'invoice',
    title: 'Fatura emitida',
    description: `Fatura ${invoice.id} registrada na Brudam.`
  });
  if (bankRecord?.createdAt || bankRecord?.startedAt || bankRecord?.reviewedAt) timeline.push({
    at: bankRecord.createdAt || bankRecord.reviewedAt || bankRecord.startedAt,
    type: 'payment',
    title: bankRecord.state === 'ready' ? 'Boleto registrado' : 'Tentativa de boleto',
    description: paymentState(invoice, bankRecord).label
  });
  if (pending && !pending.doccobLocated && (pending.reason !== 'queued' || !logs.length)) timeline.push({
    at: pending.lastCheckedAt || pending.firstSeenAt,
    type: 'pending',
    title: issueFromPending(pending, new Date()).title,
    description: pending.message || 'Pendência aguardando resolução.'
  });
  for (const log of logs) timeline.push({
    at: log.createdAt,
    type: 'email',
    title: `${log.event === 'overdue' ? 'Aviso de vencimento' : log.event === 'reminder' ? 'Lembrete' : 'Cobrança'}: ${collectionState([log]).label}`,
    description: [log.contactName, log.email, log.message].filter(Boolean).join(' · ')
  });
  if (invoice?.dueAt) timeline.push({
    at: invoice.dueAt,
    type: 'due',
    title: 'Vencimento',
    description: financialState(invoice).code === 'overdue' ? 'Prazo de pagamento vencido.' : 'Data prevista para pagamento.'
  });
  return timeline.sort((left, right) => String(right.at || '').localeCompare(String(left.at || '')));
};

module.exports = {
  saoPauloToday,
  billingWhatsappText,
  financialState,
  documentState,
  collectionState,
  paymentState,
  invoiceControl,
  enrichInvoicesWithControl,
  buildUnifiedIssues,
  issueSummary,
  buildInvoiceTimeline
};
