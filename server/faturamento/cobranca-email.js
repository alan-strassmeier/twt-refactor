const nodemailer = require('nodemailer');
const { PDFDocument } = require('pdf-lib');
const freightNoticeConfig = require('./cobranca-aviso.json');

const EVENT_TYPES = Object.freeze({
  initial: 'initial',
  reminder: 'reminder',
  overdue: 'overdue'
});

const DEFAULT_ALERT_EMAIL = 'adrianoldepaula@gmail.com';
const LEGACY_ALERT_EMAIL = 'adriano@twt.com.br';

const freightNoticeText = [
  `*${freightNoticeConfig.title}*`, ...freightNoticeConfig.paragraphs,
  `*${freightNoticeConfig.signature}*`
].join('\n\n');

const normalizeCompanyName = (value) => String(value || '')
  .normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase();

const freightNoticeApplies = (companyNames, now = new Date(), config = freightNoticeConfig) => {
  if (!config.enabled) return false;
  const dateParts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(now);
  const part = (type) => dateParts.find((entry) => entry.type === type)?.value;
  const date = `${part('year')}-${part('month')}-${part('day')}`;
  if (date < config.startDate) return false;
  return [companyNames].flat().some((value) => {
    const name = normalizeCompanyName(value);
    return config.companyNameContains.some((part) => name.includes(normalizeCompanyName(part)))
      || config.companyNameWords.some((word) => name.split(/[^A-Z0-9]+/).includes(normalizeCompanyName(word)));
  });
};

const htmlEscape = (value) => String(value ?? '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&#39;');

const noticeMarkup = (value) => htmlEscape(value).replace(/\*([^*]+)\*/g, '<strong>$1</strong>');
const freightNoticeHtml = `<section style="margin-top:24px;padding-top:20px;border-top:1px solid #d8e3ec">
<p><strong>${htmlEscape(freightNoticeConfig.title)}</strong></p>
${freightNoticeConfig.paragraphs.map((paragraph) => `<p>${noticeMarkup(paragraph)}</p>`).join('\n')}
<p><strong>${htmlEscape(freightNoticeConfig.signature)}</strong></p>
</section>`;

const formatDate = (value) => {
  const match = String(value || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  return match ? `${match[3]}/${match[2]}/${match[1]}` : String(value || '—');
};

const formatCurrency = (value) => new Intl.NumberFormat('pt-BR', {
  style: 'currency',
  currency: 'BRL'
}).format(Number(value) || 0);

const formatCnpj = (value) => {
  const number = String(value || '').replace(/\D/g, '');
  return number.length === 14
    ? number.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, '$1.$2.$3/$4-$5')
    : String(value || '');
};

const zohoConfig = (env = process.env) => {
  const host = String(env.ZOHO_SMTP_HOST || 'smtppro.zoho.com').trim();
  const port = Number(env.ZOHO_SMTP_PORT || 465);
  const user = String(env.ZOHO_SMTP_USER || '').trim();
  const password = String(env.ZOHO_SMTP_PASSWORD || '').trim();
  const fromEmail = String(env.ZOHO_SMTP_FROM_EMAIL || user).trim();
  const fromName = String(env.ZOHO_SMTP_FROM_NAME || 'TWT LOG').trim();
  const configuredAlertEmail = String(
    env.BILLING_ALERT_EMAIL || env.BILLING_ALERT_COPY || DEFAULT_ALERT_EMAIL
  ).trim();
  const alertEmail = configuredAlertEmail.toLocaleLowerCase('pt-BR') === LEGACY_ALERT_EMAIL
    ? DEFAULT_ALERT_EMAIL
    : configuredAlertEmail;
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535 || !user || !password || !fromEmail) {
    throw Object.assign(new Error('Envio de cobrança pelo Zoho não configurado.'), {
      statusCode: 503,
      expose: true
    });
  }
  return {
    host,
    port,
    secure: String(env.ZOHO_SMTP_SECURE ?? (port === 465)).toLocaleLowerCase('pt-BR') !== 'false',
    user,
    password,
    fromEmail,
    fromName: fromName || 'TWT LOG',
    alertEmail,
    // Mantido para instalações que ainda usam o nome anterior da variável.
    alertCopy: alertEmail
  };
};

const createZohoTransport = (config = zohoConfig()) => nodemailer.createTransport({
  host: config.host,
  port: config.port,
  secure: config.secure,
  pool: true,
  maxConnections: 2,
  maxMessages: 40,
  auth: {
    user: config.user,
    pass: config.password
  },
  tls: { servername: config.host }
});

const clientDisplay = (data) => {
  const name = data.client?.tradeName || data.client?.name || 'Não informado';
  return `${name} — ${formatCnpj(data.client?.document)}`;
};

const paymentDisplay = (data) => data.invoice?.payment?.type === 'ted_doc'
  ? 'Transferência TED/DOC'
  : 'Boleto bancário';

const { whiteMartinsData, cteReference, usesWhiteMartinsCtes } = require('./billing-cte-reference');
const billingSubject = (event, data) => whiteMartinsData(data)
  ? `${event === EVENT_TYPES.overdue ? 'Aviso de vencimento — ' : ''}${cteReference(data)} Vecto: ${formatDate(data.invoice.dueAt)} - TWT LOG`
  : event === EVENT_TYPES.overdue
  ? 'Aviso de Fatura Vencida - TWT LOG'
  : `Fatura : ${data.invoice.id} Vecto: ${formatDate(data.invoice.dueAt)} - TWT LOG`;

const billingText = (event, data, contact, now = new Date()) => {
  const lines = ['Aviso de Faturamento'];
  const cte = whiteMartinsData(data) ? cteReference(data) : '';
  if (event === EVENT_TYPES.reminder) lines.push('Perto do vencimento');
  lines.push('', `Prezado(a), ${contact.firstName}`);
  if (event === EVENT_TYPES.overdue) {
    lines.push(cte ? `A cobrança referente a ${cte} anexada neste e-mail encontra-se vencida.`
      : `A fatura ${data.invoice.id} anexada neste e-mail encontra-se vencida.`);
  } else {
    lines.push(cte ? `Segue fatura referente a ${cte} em anexo.` : 'Segue fatura em anexo.');
    lines.push(`Vencimento: ${formatDate(data.invoice.dueAt)}`);
  }
  lines.push(
    `Forma de pagamento: ${paymentDisplay(data)}`,
    `Valor: ${formatCurrency(data.invoice.total)}`,
    `Cliente: ${clientDisplay(data)}.`
  );
  if (freightNoticeApplies([data.client?.tradeName, data.client?.name], now)) lines.push('', freightNoticeText);
  return lines.join('\n');
};

const billingHtml = (event, data, contact, now = new Date()) => {
  const overdue = event === EVENT_TYPES.overdue;
  const reminder = event === EVENT_TYPES.reminder;
  const cte = whiteMartinsData(data) ? cteReference(data) : '';
  return `<!doctype html>
<html lang="pt-BR">
<body style="margin:0;padding:24px;background:#f2f6f9;color:#1a3145;font-family:Arial,sans-serif">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr><td align="center">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:620px;background:#fff;border:1px solid #d8e3ec;border-radius:12px">
      <tr><td style="padding:26px 30px 14px;border-bottom:4px solid #267fca">
        <div style="font-size:12px;font-weight:700;letter-spacing:.08em;color:#267fca;text-transform:uppercase">TWT LOG</div>
        <h1 style="margin:7px 0 0;font-size:24px;color:#112a40">Aviso de Faturamento</h1>
        ${reminder ? '<p style="margin:10px 0 0;color:#a96512;font-weight:700">Perto do vencimento</p>' : ''}
      </td></tr>
      <tr><td style="padding:24px 30px 30px">
        <p style="margin:0 0 18px">Prezado(a), ${htmlEscape(contact.firstName)}</p>
        <p style="margin:0 0 20px">${overdue
          ? cte ? `A cobrança referente a <strong>${htmlEscape(cte)}</strong> anexada neste e-mail encontra-se vencida.`
            : `A fatura <strong>${htmlEscape(data.invoice.id)}</strong> anexada neste e-mail encontra-se vencida.`
          : cte ? `Segue fatura referente a <strong>${htmlEscape(cte)}</strong> em anexo.` : 'Segue fatura em anexo.'}</p>
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse">
          ${overdue ? '' : `<tr><td style="padding:9px 0;color:#66798a">Vencimento</td><td style="padding:9px 0;text-align:right;font-weight:700">${htmlEscape(formatDate(data.invoice.dueAt))}</td></tr>`}
          <tr><td style="padding:9px 0;border-top:1px solid #e6edf2;color:#66798a">Forma de pagamento</td><td style="padding:9px 0;border-top:1px solid #e6edf2;text-align:right;font-weight:700">${htmlEscape(paymentDisplay(data))}</td></tr>
          <tr><td style="padding:9px 0;border-top:1px solid #e6edf2;color:#66798a">Valor</td><td style="padding:9px 0;border-top:1px solid #e6edf2;text-align:right;font-weight:700">${htmlEscape(formatCurrency(data.invoice.total))}</td></tr>
          <tr><td style="padding:9px 0;border-top:1px solid #e6edf2;color:#66798a">Cliente</td><td style="padding:9px 0;border-top:1px solid #e6edf2;text-align:right;font-weight:700">${htmlEscape(clientDisplay(data))}</td></tr>
        </table>
        ${freightNoticeApplies([data.client?.tradeName, data.client?.name], now) ? freightNoticeHtml : ''}
      </td></tr>
    </table>
  </td></tr></table>
</body>
</html>`;
};

const billingAttachments = ({ invoiceId, invoicePdf, dactePdf, nfsePdf, bankSlipPdf }) => [
  {
    filename: `fatura-${invoiceId}.pdf`,
    content: invoicePdf,
    contentType: 'application/pdf'
  },
  ...(dactePdf ? [{
    filename: `dactes-fatura-${invoiceId}.pdf`,
    content: dactePdf,
    contentType: 'application/pdf'
  }] : []),
  ...(nfsePdf ? [{
    filename: `nota-fiscal-fatura-${invoiceId}.pdf`,
    content: nfsePdf,
    contentType: 'application/pdf'
  }] : []),
  ...(bankSlipPdf ? [{
    filename: `boleto-fatura-${invoiceId}.pdf`,
    content: bankSlipPdf,
    contentType: 'application/pdf'
  }] : [])
];

const mergeBillingAttachments = async (attachments, filename) => {
  if (!attachments.length) throw new Error('Nenhum PDF disponível para a cobrança.');
  if (attachments.length === 1) return [{ ...attachments[0], filename }];
  const merged = await PDFDocument.create();
  for (const attachment of attachments) {
    if (!Buffer.isBuffer(attachment.content) || !attachment.content.length) {
      throw new Error(`PDF de cobrança vazio: ${attachment.filename}.`);
    }
    let source;
    try {
      source = await PDFDocument.load(attachment.content, { updateMetadata: false });
    } catch (error) {
      throw new Error(`PDF de cobrança inválido: ${attachment.filename}.`, { cause: error });
    }
    const pages = await merged.copyPages(source, source.getPageIndices());
    for (const page of pages) merged.addPage(page);
  }
  return [{ filename, content: Buffer.from(await merged.save()), contentType: 'application/pdf' }];
};

const billingEmailPreview = ({
  event,
  data,
  contact,
  dactePdf = null,
  nfsePdf = null,
  bankSlipPdf = null,
  config = zohoConfig()
}) => ({
  fromName: String(config.fromName || 'TWT LOG'),
  fromEmail: String(config.fromEmail || ''),
  toName: [contact.firstName, contact.lastName].filter(Boolean).join(' '),
  toEmail: String(contact.email || ''),
  subject: billingSubject(event, data),
  text: billingText(event, data, contact),
  priority: event === EVENT_TYPES.reminder || event === EVENT_TYPES.overdue ? 'high' : 'normal',
  attachments: [
    `fatura-${data.invoice.id}.pdf`,
    ...(dactePdf ? [`dactes-fatura-${data.invoice.id}.pdf`] : []),
    ...(nfsePdf ? [`nota-fiscal-fatura-${data.invoice.id}.pdf`] : []),
    ...(bankSlipPdf ? [`boleto-fatura-${data.invoice.id}.pdf`] : [])
  ]
});

const sendBillingEmail = async ({
  event,
  data,
  contact,
  invoicePdf,
  dactePdf = null,
  nfsePdf = null,
  bankSlipPdf = null,
  clientReference = '',
  transport,
  config = zohoConfig()
}) => {
  const activeTransport = transport || createZohoTransport(config);
  const highPriority = event === EVENT_TYPES.reminder || event === EVENT_TYPES.overdue;
  const info = await activeTransport.sendMail({
    disableFileAccess: true,
    disableUrlAccess: true,
    from: { name: config.fromName, address: config.fromEmail },
    to: { name: [contact.firstName, contact.lastName].filter(Boolean).join(' '), address: contact.email },
    ...(highPriority ? { priority: 'high' } : {}),
    ...(clientReference ? { headers: { 'X-TM-CLIENT-REF': clientReference } } : {}),
    subject: billingSubject(event, data),
    text: billingText(event, data, contact),
    html: billingHtml(event, data, contact),
    attachments: billingAttachments({
      invoiceId: data.invoice.id,
      invoicePdf,
      dactePdf,
      nfsePdf,
      bankSlipPdf
    })
  });
  const accepted = Array.isArray(info.accepted) ? info.accepted.map(String) : [];
  const rejected = Array.isArray(info.rejected) ? info.rejected.map(String) : [];
  if (rejected.some((email) => email.toLocaleLowerCase('pt-BR') === contact.email.toLocaleLowerCase('pt-BR'))) {
    throw Object.assign(new Error('O servidor SMTP rejeitou o destinatário da cobrança.'), {
      statusCode: 502,
      expose: true,
      code: 'BILLING_SMTP_RECIPIENT_REJECTED',
      deliveryAccepted: false
    });
  }
  return {
    messageId: String(info.messageId || ''),
    accepted,
    rejected,
    response: String(info.response || '')
  };
};

const jointBillingSubject = 'Faturas vencidas';
const jointUsesCtes = content => usesWhiteMartinsCtes(content.whiteMartins, content.targetCompanyName || content.companyName);
const jointReference = (invoice, content) => jointUsesCtes(content)
  ? cteReference(invoice) : `Fatura ${invoice.id}`;
const jointBillingSubjectFor = content => jointUsesCtes(content)
  ? `${jointBillingSubject} — ${[...new Set(content.invoices.flatMap(invoice => [cteReference(invoice)]))].join('; ')}`
  : jointBillingSubject;

const jointBillingText = (content, now = new Date()) => {
  const { companyName, targetCompanyName, invoices, paymentMethod, totalBalance } = content;
  return [
  jointUsesCtes(content)
    ? `Aviso de Faturamento referente a ${invoices.map(invoice => jointReference(invoice, content)).join('; ')}`
    : `Aviso de Faturamento das faturas ${invoices.map(({ id }) => id).join(', ')}`,
  '',
  `Prezado(a) ${companyName}`,
  'Seguem as faturas em anexo:',
  ...invoices.map(invoice => `- ${jointReference(invoice, content)}: ${jointUsesCtes(content) ? 'cobrança ' : ''}vencida há ${invoice.overdueDays} ${invoice.overdueDays === 1 ? 'dia' : 'dias'}`),
  '',
  `Forma de pagamento: ${paymentMethod}`,
  `Valor Total: ${formatCurrency(totalBalance)}`,
  ...(freightNoticeApplies(targetCompanyName || companyName, now) ? ['', freightNoticeText] : [])
].join('\n');
};

const jointBillingHtml = (content, now = new Date()) => {
  const { companyName, targetCompanyName, invoices, paymentMethod, totalBalance } = content;
  return `<!doctype html>
<html lang="pt-BR"><body style="font-family:Arial,sans-serif;color:#1a3145">
<h1>${jointUsesCtes(content) ? `Aviso de Faturamento referente a ${htmlEscape(invoices.map(invoice => jointReference(invoice, content)).join('; '))}` : `Aviso de Faturamento das faturas ${htmlEscape(invoices.map(({ id }) => id).join(', '))}`}</h1>
<p>Prezado(a) ${htmlEscape(companyName)}</p>
<p>Seguem as faturas em anexo:</p>
<ul>${invoices.map(invoice => `<li>${htmlEscape(jointReference(invoice, content))}: ${jointUsesCtes(content) ? 'cobrança ' : ''}vencida há ${invoice.overdueDays} ${invoice.overdueDays === 1 ? 'dia' : 'dias'}</li>`).join('')}</ul>
<p>Forma de pagamento: ${htmlEscape(paymentMethod)}<br>Valor Total: ${htmlEscape(formatCurrency(totalBalance))}</p>
${freightNoticeApplies(targetCompanyName || companyName, now) ? freightNoticeHtml : ''}
</body></html>`;
};

const sendJointBillingEmail = async ({
  recipients, companyName, targetCompanyName, whiteMartins, invoices, paymentMethod, totalBalance,
  attachments, clientReference, transport, config = zohoConfig()
}) => {
  const content = { companyName, targetCompanyName, whiteMartins, invoices, paymentMethod, totalBalance };
  const mergedAttachments = await mergeBillingAttachments(attachments,
    `documentos-cobranca-faturas-${invoices[0]?.id}-${invoices.at(-1)?.id}.pdf`);
  if (mergedAttachments[0].content.length > 18 * 1024 * 1024) {
    throw Object.assign(new Error('O PDF consolidado ultrapassa 18 MB. Divida as faturas em mais e-mails.'), {
      statusCode: 413, expose: true, deliveryAccepted: false
    });
  }
  const activeTransport = transport || createZohoTransport(config);
  const info = await activeTransport.sendMail({
    disableFileAccess: true,
    disableUrlAccess: true,
    from: { name: config.fromName, address: config.fromEmail },
    to: recipients.map((contact) => ({
      name: [contact.firstName, contact.lastName].filter(Boolean).join(' '),
      address: contact.email
    })),
    cc: config.alertEmail || DEFAULT_ALERT_EMAIL,
    headers: { 'X-TM-CLIENT-REF': clientReference },
    subject: jointBillingSubjectFor(content),
    text: jointBillingText(content),
    html: jointBillingHtml(content),
    attachments: mergedAttachments
  });
  return {
    messageId: String(info.messageId || ''),
    accepted: Array.isArray(info.accepted) ? info.accepted.map(String) : [],
    rejected: Array.isArray(info.rejected) ? info.rejected.map(String) : [],
    response: String(info.response || '')
  };
};

module.exports = {
  DEFAULT_ALERT_EMAIL,
  LEGACY_ALERT_EMAIL,
  EVENT_TYPES,
  htmlEscape,
  formatDate,
  formatCurrency,
  formatCnpj,
  zohoConfig,
  createZohoTransport,
  clientDisplay,
  paymentDisplay,
  billingSubject,
  billingText,
  billingHtml,
  billingAttachments,
  mergeBillingAttachments,
  billingEmailPreview,
  sendBillingEmail,
  jointBillingSubject,
  jointBillingSubjectFor,
  jointBillingText,
  jointBillingHtml,
  sendJointBillingEmail,
  freightNoticeApplies,
  freightNoticeText
};
