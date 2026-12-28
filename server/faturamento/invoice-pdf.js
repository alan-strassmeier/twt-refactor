const fs = require('node:fs');
const path = require('node:path');
const PDFDocument = require('pdfkit');
const bwipjs = require('bwip-js');
const {
  authenticatedGet,
  companyRecordsFromPayload,
  companyLookupPath,
  invoiceListFromPayload,
  normalizeInvoice
} = require('./brudam');
const { findDoccobForInvoice } = require('./r2-doccob');
const {
  BILLING_METHODS,
  DSL_TED_DOC_ACCOUNT,
  isDslIssuer,
  isTedDocPaymentMethod
} = require('./billing-rules');

const COMPANY = {
  name: 'DSL DO BRASIL TRANSPORTE E LOGISTICA LTDA',
  address: 'AV SERTORIO, 4455',
  district: 'JARDIM SAO PEDRO',
  city: 'PORTO ALEGRE',
  state: 'RS',
  cep: '91040-621',
  document: '97.434.690/0001-29',
  phone: '(51) 3342-4425',
  stateRegistration: '0963199668'
};
const MAX_LINKED_DOCUMENTS = 100;
const DETAIL_CONCURRENCY = 6;
const DOCCOB_DETAIL_CONCURRENCY = 4;
const PAGE = { width: 595.28, height: 841.89, margin: 14 };
const CONTENT_WIDTH = PAGE.width - (PAGE.margin * 2);
const ISSUER_DISPLAY_NAMES = new Map([
  ['09123137000108', 'TWT AIRPACK SERVICOS AUX. DE TRANSP. AEREO LTDA']
]);
const legalTextFor = (companyName) => [
  'Reconheço (emos) a exatidão desta fatura de PRESTAÇÃO DE SERVIÇOS, na importância acima pagarei (emos)',
  `à ${safeText(companyName, COMPANY.name)}, ou à sua ordem, na Praça e vencimento indicados.`,
  'Na falta de pagamento no vencimento serão cobrados juros legais e atualização conforme indicadores fixados pelo Governo.'
].join(' ');

const firstValue = (object, keys) => {
  for (const key of keys) {
    const value = object?.[key];
    if (value !== undefined && value !== null && String(value).trim() !== '') return value;
  }
  return null;
};

const numberValue = (value) => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || !value.trim()) return null;
  const normalized = value.includes(',')
    ? value.replace(/\./g, '').replace(',', '.')
    : value;
  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? parsed : null;
};

const safeText = (value, fallback = '-') => {
  const text = String(value ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .replace(/\r\n?/g, '\n')
    .replace(/[^\S\r\n]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return text || fallback;
};

const digits = (value) => String(value || '').replace(/\D/g, '');

const formatCnpj = (value) => {
  const normalized = digits(value);
  if (normalized.length === 11) return normalized.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, '$1.$2.$3-$4');
  return normalized.length === 14
    ? normalized.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, '$1.$2.$3/$4-$5')
    : safeText(value);
};

const formatCep = (value) => {
  const normalized = digits(value);
  if (normalized === '00000000') return '';
  return normalized.length === 8
    ? normalized.replace(/^(\d{5})(\d{3})$/, '$1-$2')
    : safeText(value);
};

const formatDate = (value) => {
  const match = String(value || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (match) return `${match[3]}/${match[2]}/${match[1]}`;
  const brazilian = String(value || '').match(/^(\d{2})\/(\d{2})\/(\d{4})/);
  return brazilian ? brazilian[0] : safeText(value);
};

const formatDateForQuery = (value) => {
  const iso = String(value || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const brazilian = String(value || '').match(/^(\d{2})\/(\d{2})\/(\d{4})/);
  return brazilian ? `${brazilian[3]}-${brazilian[2]}-${brazilian[1]}` : '';
};

const formatNumber = (value, decimals = 2) => {
  const number = numberValue(value);
  return number === null
    ? '-'
    : new Intl.NumberFormat('pt-BR', {
      minimumFractionDigits: decimals,
      maximumFractionDigits: decimals
    }).format(number);
};

const displayAuthorization = (value) => {
  const text = safeText(value, '');
  return text && text.length <= 20 && digits(text).length !== 44 ? text : '-';
};

const exactInvoiceRecord = (invoices, invoiceId) => invoices.find((invoice) => {
  const publicId = firstValue(invoice, ['fatura', 'numero']);
  return String(publicId ?? invoice?.id ?? '') === String(invoiceId);
});

const companyFromPayload = (payload, cnpj, clientId = null) => {
  const expected = digits(cnpj);
  if (![11, 14].includes(expected.length)) return null;
  const hasId = clientId !== null && clientId !== undefined && clientId !== '';
  const matches = companyRecordsFromPayload(payload).filter((company) =>
    digits(firstValue(company, ['cnpj', 'cpf', 'cpf_cnpj', 'documento'])) === expected &&
    (!hasId || String(firstValue(company, ['id', 'id_cliente', 'codigo'])) === String(clientId)));
  // Não usar o primeiro cadastro quando a origem devolve mais de um vínculo.
  return matches.length === 1 ? matches[0] : null;
};

const normalizedCompany = (company, fallback = {}) => {
  const street = firstValue(company, ['endereco', 'logradouro', 'xLgr']) || '';
  const number = firstValue(company, ['numero', 'nro']) || '';
  const complement = firstValue(company, ['complemento', 'xCpl']) || '';
  const address = [street, number, complement].filter(Boolean).join(', ') || fallback.address || '';
  const district = firstValue(company, ['bairro', 'xBairro']) || fallback.district || '';
  const city = firstValue(company, ['cidade', 'municipio', 'xMun']) || fallback.city || '';
  const state = firstValue(company, ['uf', 'UF', 'estado']) || fallback.state || '';
  const cep = firstValue(company, ['cep', 'CEP']) || fallback.cep || '';

  return {
    name: safeText(
      firstValue(company, ['razao', 'razao_social', 'xNome', 'fantasia', 'xFant']) ||
      fallback.name
    ),
    tradeName: safeText(firstValue(company, ['fantasia', 'xFant']) || fallback.tradeName || '', ''),
    document: firstValue(company, ['cnpj', 'cpf', 'cpf_cnpj', 'nDoc']) || fallback.document || '',
    stateRegistration: firstValue(company, ['ie', 'inscricao_estadual', 'IE']) ||
      fallback.stateRegistration || '',
    phone: firstValue(company, ['telefone', 'fone', 'nFone']) || fallback.phone || '',
    address: safeText(address, ''),
    district: safeText(district, ''),
    city: safeText(city, ''),
    state: safeText(state, ''),
    cep: cep ? formatCep(cep) : ''
  };
};

const invoicePaymentMethod = (invoice) => firstValue(invoice, [
  'forma_pagamento', 'forma_pgto', 'forma_pagto', 'meio_pagamento',
  'descricao_forma_pagamento', 'tipo_pagamento'
]);

const invoiceTedDocPayment = ({ invoice, normalizedInvoice, client, issuerDocument }) => {
  const paymentMethod = invoicePaymentMethod(invoice);
  const tedDoc = isTedDocPaymentMethod(paymentMethod);
  if (!tedDoc || !isDslIssuer(issuerDocument)) return null;

  const installment = firstValue(invoice, ['parcela', 'numero_parcela']) || 1;
  const installmentCount = firstValue(invoice, ['nparcela', 'quantidade_parcelas', 'total_parcelas']) || 1;
  return {
    type: 'ted_doc',
    number: normalizedInvoice?.internalId || firstValue(invoice, ['id', 'numero_lancamento']) || '-',
    dueAt: normalizedInvoice?.dueAt,
    installment: `${installment}/${installmentCount}`,
    value: normalizedInvoice?.total,
    method: DSL_TED_DOC_ACCOUNT.method,
    account: DSL_TED_DOC_ACCOUNT
  };
};

const applyCategoryBillingMethod = (data, category) => {
  if (data && (category?.whiteMartins === true || /white\s*martins/i.test(String(category?.name || '')))) {
    data = { ...data, billingWhiteMartins: true };
  }
  const billingMethod = category?.billingMethod;
  if (!Object.values(BILLING_METHODS).includes(billingMethod) || !data?.invoice) return data;
  if (billingMethod === BILLING_METHODS.bankSlip) {
    return {
      ...data,
      invoice: { ...data.invoice, payment: null }
    };
  }
  const current = data.invoice.payment || {};
  return {
    ...data,
    invoice: {
      ...data.invoice,
      payment: {
        ...current,
        type: 'ted_doc',
        number: current.number || data.invoice.internalId || data.invoice.id || '-',
        dueAt: current.dueAt || data.invoice.dueAt,
        installment: current.installment || '1/1',
        value: current.value || data.invoice.total,
        method: DSL_TED_DOC_ACCOUNT.method,
        account: DSL_TED_DOC_ACCOUNT
      }
    }
  };
};

const linkedDocumentsFromInvoice = (invoice) =>
  (Array.isArray(invoice?.documentos) ? invoice.documentos : [])
    .filter((document) => document && typeof document === 'object')
    .slice(0, MAX_LINKED_DOCUMENTS);

const linkedDocumentsFromDoccob = (doccob) =>
  (Array.isArray(doccob?.transports) ? doccob.transports : [])
    .slice(0, MAX_LINKED_DOCUMENTS)
    .map((transport) => ({
      chave: transport.accessKey,
      id_minuta: transport.minuteHint,
      numero: transport.cteNumber,
      tipo: transport.accessKey ? 'CTE' : 'MINUTA',
      valor: transport.freight,
      doccob: transport
    }));

const minuteDataFromPayload = (payload) => {
  if (!payload || Number(payload.status) !== 1 || !Array.isArray(payload.data)) return null;
  return payload.data.find((item) => item && typeof item === 'object') || null;
};

const detailIdentifiers = (document) => {
  const values = [
    document?.chave,
    document?.chave_cte,
    document?.id_minuta,
    document?.minuta_id,
    typeof document?.minuta === 'object' ? null : document?.minuta,
    document?.doccob?.minuteHint
  ];
  return [...new Set(values
    .map((value) => String(value ?? '').trim())
    // `id` e `numero` genéricos não são documentados como identificadores de minuta.
    .filter((value) => value && value.length <= 64))];
};

const fetchMinuteDetail = async (document, get = authenticatedGet) => {
  for (const identifier of detailIdentifiers(document)) {
    try {
      const result = await get(
        `/operacional/consulta/minuta/${encodeURIComponent(identifier)}`
      );
      const detail = result.response.ok ? minuteDataFromPayload(result.payload) : null;
      if (detail) return detail;
    } catch {
      // Tenta o próximo identificador documentado para o mesmo vínculo.
    }
  }
  return null;
};

const issuerDisplayName = (issuer) =>
  ISSUER_DISPLAY_NAMES.get(digits(issuer?.document)) || safeText(issuer?.name, COMPANY.name);

const normalizedLookupText = (value) => String(value || '')
  .trim()
  .normalize('NFD')
  .replace(/[\u0300-\u036f]/g, '')
  .toUpperCase();

const comparableNumber = (value) => {
  const normalized = digits(value).replace(/^0+(?=\d)/, '');
  return normalized || '';
};

const occurrenceEventsFromPayload = (payload) => {
  if (!payload || Number(payload.status) !== 1 || !Array.isArray(payload.data)) return [];
  return payload.data.flatMap((item) => Array.isArray(item?.dados) ? item.dados : []);
};

const occurrenceMinuteIdentifiers = (payload) => {
  const identifiers = [];
  occurrenceEventsFromPayload(payload).forEach((event) => {
    [event?.minuta, event?.id_minuta, event?.minuta_id, event?.numero_minuta]
      .forEach((value) => {
        const identifier = comparableNumber(value);
        if (identifier) identifiers.push(identifier);
      });
    if (normalizedLookupText(event?.tipo).includes('MINUTA')) {
      const identifier = comparableNumber(event?.numero);
      if (identifier) identifiers.push(identifier);
    }
    [event?.chave, event?.chave_cte, event?.cte_chave].forEach((value) => {
      const identifier = digits(value);
      if (identifier.length === 44) identifiers.push(identifier);
    });
  });
  return [...new Set(identifiers)];
};

const occurrenceCteNumbers = (payload) => [...new Set(
  occurrenceEventsFromPayload(payload)
    .flatMap((event) => [event?.cte_numero, event?.numero_cte, event?.xDocCTe])
    .map((value) => String(value || '').trim())
    .filter(Boolean)
)];

const minuteIdsFromCostsPayload = (payload) => {
  if (!payload || Number(payload.status) !== 1 || !Array.isArray(payload.data)) return [];
  return [...new Set(payload.data
    .map((item) => comparableNumber(item?.id))
    .filter(Boolean))];
};

const minuteDetailMatchesNote = (detail, note) => {
  if (!detail || !note) return false;
  const expectedNumber = comparableNumber(note.number);
  const expectedCnpj = digits(note.partyCnpj);
  const documentNumbers = (Array.isArray(detail.documentos) ? detail.documentos : [])
    .flatMap((document) => [document?.nDoc, document?.numero, document?.numero_nf])
    .map(comparableNumber)
    .filter(Boolean);
  if (documentNumbers.length && expectedNumber && !documentNumbers.includes(expectedNumber)) {
    return false;
  }
  const partyDocuments = [detail.rem, detail.dest, detail.toma, detail.exped, detail.receb]
    .flatMap((party) => [party?.nDoc, party?.cnpj, party?.documento])
    .map(digits)
    .filter((document) => document.length === 14);
  return !(partyDocuments.length && expectedCnpj.length === 14 &&
    !partyDocuments.includes(expectedCnpj));
};

const minuteIdentity = (detail) => comparableNumber(
  detail?.minuta?.id || detail?.minuta?.codigo || detail?.id_minuta
);

const fetchMinuteDetailsForNote = async (note, get = authenticatedGet, context = {}) => {
  const documents = [...new Set([
    digits(note?.partyCnpj),
    digits(context?.clientCnpj)
  ].filter((document) => document.length === 14))];
  const number = comparableNumber(note?.number);
  if (!documents.length || !number) return [];
  const transportIssuedAt = formatDateForQuery(
    context?.transportIssuedAt || note?.transportIssuedAt || note?.issuedAt
  );
  const identifiers = [];
  for (const document of documents) {
    try {
      const query = new URLSearchParams({ documento: document, numero: number });
      const occurrenceResult = await get(`/tracking/ocorrencias/cnpj/nf?${query}`);
      if (!occurrenceResult.response.ok || Number(occurrenceResult.payload?.status) !== 1) continue;
      identifiers.push(...occurrenceMinuteIdentifiers(occurrenceResult.payload));
      for (const cteNumber of occurrenceCteNumbers(occurrenceResult.payload)) {
        try {
          const costsQuery = new URLSearchParams({
            numero: comparableNumber(String(cteNumber).split('-')[0]),
            limit: '10'
          });
          if (transportIssuedAt) costsQuery.set('emissao[eq]', transportIssuedAt);
          const costsResult = await get(`/operacional/custos?${costsQuery}`);
          if (costsResult.response.ok) {
            identifiers.push(...minuteIdsFromCostsPayload(costsResult.payload));
          }
        } catch {
          // A própria ocorrência ainda pode ter fornecido a minuta ou a chave do CT-e.
        }
      }
    } catch {
      // Tenta o próximo CNPJ relacionado ao mesmo transporte.
    }
  }

  const uniqueIdentifiers = [...new Set(identifiers)];
  const details = [];
  for (const identifier of uniqueIdentifiers) {
    try {
      const detail = await fetchMinuteDetail({ id_minuta: identifier }, get);
      if (detail && minuteDetailMatchesNote(detail, note)) details.push(detail);
    } catch {
      // Um candidato inválido não deve impedir a validação dos demais.
    }
  }
  const byMinute = new Map();
  details.forEach((detail) => {
    const identity = minuteIdentity(detail);
    if (identity) byMinute.set(identity, detail);
  });
  return [...byMinute.values()];
};

const resolveDoccobTransportDetail = async (transport, get = authenticatedGet) => {
  const primaryDocument = {
    chave: transport?.accessKey,
    id_minuta: transport?.minuteHint
  };
  const primary = await fetchMinuteDetail(primaryDocument, get);
  if (primary) return primary;

  const matches = new Map();
  for (const note of transport?.notes || []) {
    const details = await fetchMinuteDetailsForNote(note, get, {
      clientCnpj: transport?.clientCnpj,
      transportIssuedAt: transport?.issuedAt
    });
    details.forEach((detail) => {
      const identity = minuteIdentity(detail);
      if (identity) matches.set(identity, detail);
    });
  }
  return matches.size === 1 ? matches.values().next().value : null;
};

const fetchCompany = async (cnpj, { clientId = null, get = authenticatedGet } = {}) => {
  const normalized = digits(cnpj);
  if (![11, 14].includes(normalized.length)) return null;
  const hasId = clientId !== null && clientId !== undefined && clientId !== '';
  const path = companyLookupPath(hasId ? { id: clientId } : { cnpj: normalized });
  if (!path) throw Object.assign(new Error('ID do cadastro vinculado à fatura inválido.'), {
    statusCode: 422
  });
  const result = await get(path);
  if (!result.response.ok) {
    throw Object.assign(new Error('Não foi possível consultar o cadastro do cliente na Brudam.'), {
      statusCode: result.response.status === 429 ? 429 : 503,
      upstreamStatus: result.response.status,
      expose: true
    });
  }
  const company = companyFromPayload(result.payload, normalized, hasId ? clientId : null);
  if (hasId && !company) {
    throw Object.assign(new Error(
      'A Brudam não retornou um cadastro único com o ID e CPF/CNPJ vinculados à fatura.'
    ), { statusCode: 422 });
  }
  return company;
};

const mapWithConcurrency = async (items, concurrency, mapper) => {
  const results = new Array(items.length);
  let nextIndex = 0;
  const workers = Array.from(
    { length: Math.min(concurrency, items.length) },
    async () => {
      while (nextIndex < items.length) {
        const index = nextIndex;
        nextIndex += 1;
        results[index] = await mapper(items[index], index);
      }
    }
  );
  await Promise.all(workers);
  return results;
};

const sumDocumentValues = (documents, key) => documents.reduce((total, document) =>
  total + (numberValue(document?.[key]) || 0), 0);

const shipmentFromDetail = (linkedDocument, detail, parties = {}) => {
  const transport = linkedDocument?.doccob || null;
  const doccobNotes = Array.isArray(transport?.notes) ? transport.notes : [];
  const doccobNoteNumbers = doccobNotes
    .map((note) => note.number)
    .filter(Boolean)
    .join(', ');
  if (!detail) {
    const type = safeText(firstValue(linkedDocument, ['tipo', 'tpDoc']), '');
    return {
      minute: safeText(
        transport?.minuteHint ||
        (type.toLowerCase().includes('minuta')
          ? firstValue(linkedDocument, ['id_minuta', 'minuta', 'numero', 'id'])
          : null)
      ),
      cte: safeText(
        transport?.cteNumber ||
        (type.toLowerCase().includes('cte')
          ? firstValue(linkedDocument, ['numero'])
          : null)
      ),
      collection: '-',
      date: formatDate(transport?.issuedAt),
      note: safeText(doccobNoteNumbers),
      noteValue: null,
      authorization: '-',
      origin: '-',
      destination: '-',
      destinationState: '-',
      taxedWeight: numberValue(transport?.taxedWeight),
      volumes: numberValue(transport?.volumes),
      freight: numberValue(transport?.freight) ?? numberValue(linkedDocument?.valor),
      observation: '',
      service: type || 'Não informado'
    };
  }

  const minute = detail.minuta || {};
  const cargo = minute.carga || {};
  const documents = Array.isArray(detail.documentos) ? detail.documentos : [];
  const noteNumbers = documents
    .map((document) => firstValue(document, ['nDoc', 'numero']))
    .filter(Boolean)
    .join(', ') || doccobNoteNumbers;
  const origin = normalizedCompany(parties.origin || detail.rem, {
    name: firstValue(detail.rem, ['xFant', 'xNome'])
  });
  const destination = normalizedCompany(parties.destination || detail.dest, {
    name: firstValue(detail.dest, ['xFant', 'xNome'])
  });
  const originLocation = [origin.city, origin.state].filter(Boolean).join(', ');
  const destinationLocation = [destination.city, destination.state].filter(Boolean).join(', ');
  const grossWeight = numberValue(cargo.pBru);
  const cubedWeight = numberValue(cargo.pCub);

  return {
    minute: safeText(
      firstValue(minute, ['id']) ||
      transport?.minuteHint ||
      firstValue(linkedDocument, ['id_minuta', 'id'])
    ),
    cte: safeText(
      firstValue(minute, ['xDocCTe', 'numero_cte']) ||
      transport?.cteNumber ||
      (String(linkedDocument?.tipo || '').toLowerCase().includes('cte')
        ? firstValue(linkedDocument, ['numero'])
        : null)
    ),
    collection: safeText(firstValue(minute, ['coleta', 'id_coleta', 'cColeta'])),
    date: formatDate(
      firstValue(minute, ['dEmi']) ||
      firstValue(documents[0], ['dEmi']) ||
      transport?.issuedAt
    ),
    note: safeText(noteNumbers),
    noteValue: documents.length ? sumDocumentValues(documents, 'vNF') : null,
    authorization: displayAuthorization(firstValue(minute, ['cAut', 'nAver'])),
    origin: safeText([
      origin.tradeName || origin.name,
      originLocation
    ].filter(Boolean).join('\n')),
    destination: safeText([
      destination.tradeName || destination.name,
      destinationLocation
    ].filter(Boolean).join('\n')),
    destinationState: destination.state || '-',
    taxedWeight: grossWeight === null && cubedWeight === null
      ? numberValue(transport?.taxedWeight)
      : Math.max(grossWeight || 0, cubedWeight || 0),
    volumes: numberValue(firstValue(cargo, ['qVol'])) ??
      (documents.length ? sumDocumentValues(documents, 'qVol') : numberValue(transport?.volumes)),
    freight: numberValue(detail?.valores?.vFrete) ??
      numberValue(transport?.freight) ??
      numberValue(linkedDocument?.valor),
    observation: safeText(detail?.compl?.xObs, ''),
    service: safeText(firstValue(minute, ['xServico', 'servico', 'cServ']))
  };
};

const requestExactInvoice = async (invoiceId) => {
  const queries = [
    new URLSearchParams({ 'id[eq]': String(invoiceId), limit: '100', skip: '0' }),
    new URLSearchParams({ id: String(invoiceId), limit: '100', skip: '0' })
  ];
  let lastResult = null;
  for (const query of queries) {
    const result = await authenticatedGet(`/financeiro/faturas?${query}`);
    lastResult = result;
    if (Number(result.response?.status) === 429) {
      throw Object.assign(new Error('A Brudam limitou a consulta dos dados da fatura (HTTP 429).'), {
        statusCode: 429, upstreamStatus: 429
      });
    }
    const invoices = invoiceListFromPayload(result.payload);
    const invoice = Array.isArray(invoices) ? exactInvoiceRecord(invoices, invoiceId) : null;
    if (result.response.ok && Number(result.payload?.status) === 1 && invoice) {
      return { invoice, payload: result.payload };
    }
  }

  const upstreamStatus = Number(lastResult?.response?.status);
  throw Object.assign(new Error('Fatura não encontrada na Brudam.'), {
    statusCode: upstreamStatus >= 500 ? 502 : 404,
    upstreamStatus: upstreamStatus || null
  });
};

const ensureDoccobForPdf = (doccob) => {
  if (doccob) return doccob;
  throw Object.assign(new Error(
    'O DOCCOB desta fatura ainda não foi localizado. Aguarde o recebimento antes de gerar o PDF.'
  ), { statusCode: 409, code: 'DOCCOB_NOT_FOUND' });
};

const fetchInvoicePdfData = async (invoiceId, options = {}) => {
  if (!/^\d{1,20}$/.test(String(invoiceId || '')) || Number(invoiceId) < 1) {
    throw Object.assign(new Error('Número da fatura inválido.'), { statusCode: 422 });
  }

  const { invoice } = await requestExactInvoice(invoiceId);
  const normalizedInvoice = normalizeInvoice(invoice);
  const clientDocument = digits(normalizedInvoice.clientDocument);
  let clientRecord = null;
  try {
    clientRecord = await fetchCompany(clientDocument, { clientId: normalizedInvoice.clientId });
  } catch (error) {
    if (error.statusCode === 422) throw error;
    // O PDF ainda pode ser gerado com os dados resumidos da fatura.
  }
  const client = normalizedCompany(clientRecord, {
    name: normalizedInvoice.client,
    document: clientDocument
  });
  let doccob = null;
  try {
    doccob = await findDoccobForInvoice({
      invoiceId: normalizedInvoice.id || invoiceId,
      clientCnpj: clientDocument,
      issuedAt: normalizedInvoice.issuedAt
    });
  } catch (error) {
    console.warn('[faturamento:doccob]', {
      invoiceId,
      clientCnpj: clientDocument,
      error: error.message
    });
  }
  if (options.requireDoccob) ensureDoccobForPdf(doccob);

  const issuerDocument = digits(doccob?.invoice?.issuerCnpj || COMPANY.document);
  let issuerRecord = null;
  try {
    issuerRecord = await fetchCompany(issuerDocument);
  } catch {
    // Mantém os dados conhecidos da transportadora se o cadastro estiver indisponível.
  }
  const issuer = normalizedCompany(issuerRecord, {
    ...COMPANY,
    document: issuerDocument || COMPANY.document
  });
  const payment = invoiceTedDocPayment({
    invoice,
    normalizedInvoice,
    client,
    issuerDocument
  });

  const doccobDocuments = linkedDocumentsFromDoccob(doccob);
  const linkedDocuments = doccobDocuments.length
    ? doccobDocuments
    : linkedDocumentsFromInvoice(invoice);
  const details = await mapWithConcurrency(
    linkedDocuments,
    doccobDocuments.length ? DOCCOB_DETAIL_CONCURRENCY : DETAIL_CONCURRENCY,
    doccobDocuments.length
      ? (document) => resolveDoccobTransportDetail(document.doccob)
      : fetchMinuteDetail
  );

  const partyDocuments = [...new Set(details.flatMap((detail) => [
    digits(detail?.rem?.nDoc),
    digits(detail?.dest?.nDoc)
  ]).filter((document) => document.length === 14))];
  const partyRecords = new Map();
  await mapWithConcurrency(partyDocuments, DETAIL_CONCURRENCY, async (document) => {
    try {
      partyRecords.set(document, await fetchCompany(document));
    } catch {
      partyRecords.set(document, null);
    }
  });

  const shipments = linkedDocuments.map((document, index) =>
    shipmentFromDetail(document, details[index], {
      origin: partyRecords.get(digits(details[index]?.rem?.nDoc)),
      destination: partyRecords.get(digits(details[index]?.dest?.nDoc))
    })
  );

  return {
    invoice: {
      id: normalizedInvoice.id,
      issuedAt: normalizedInvoice.issuedAt || doccob?.invoice?.issuedAt,
      dueAt: normalizedInvoice.dueAt || doccob?.invoice?.dueAt,
      total: normalizedInvoice.total ?? doccob?.invoice?.total,
      paid: normalizedInvoice.paid,
      balance: normalizedInvoice.balance,
      status: normalizedInvoice.status,
      statusLabel: normalizedInvoice.statusLabel,
      surcharge: numberValue(firstValue(invoice, ['acrescimo', 'valor_acrescimo', 'vAcre'])) || 0,
      discount: numberValue(firstValue(invoice, ['desconto', 'valor_desconto', 'vDesc'])) || 0,
      nfs: safeText(firstValue(invoice, ['nfs', 'numero_nfs']), ''),
      payment
    },
    client,
    issuer,
    shipments,
    doccobFound: Boolean(doccob),
    detailAvailable: shipments.some((shipment) => shipment.minute !== '-' || shipment.cte !== '-'),
    source: doccobDocuments.length ? 'doccob' : 'brudam'
  };
};

const drawBox = (doc, x, y, width, height, options = {}) => {
  doc.save()
    .lineWidth(options.lineWidth || 0.65)
    .strokeColor(options.stroke || '#111111')
    .rect(x, y, width, height)
    .stroke()
    .restore();
};

const singleLineFontSize = (doc, text, width, preferred = 6.7, minimum = 4.8) => {
  let size = preferred;
  while (size > minimum) {
    doc.fontSize(size);
    if (doc.widthOfString(text) <= width) return size;
    size -= 0.2;
  }
  return minimum;
};

const drawCellText = (doc, text, x, y, width, options = {}) => {
  doc.font(options.bold ? 'Helvetica-Bold' : 'Helvetica')
    .fontSize(options.size || 6.5)
    .fillColor(options.color || '#111111')
    .text(safeText(text), x + (options.padding ?? 3), y + (options.topPadding ?? 3), {
      width: Math.max(1, width - ((options.padding ?? 3) * 2)),
      height: options.height,
      align: options.align || 'left',
      ellipsis: options.ellipsis !== false,
      lineGap: options.lineGap || 0
    });
};

const drawLogo = (doc) => {
  const logoPath = path.join(process.cwd(), 'assets', 'twtlogo.png');
  try {
    const logo = fs.readFileSync(logoPath);
    doc.image(logo, 27, 17, { fit: [95, 42], align: 'center', valign: 'center' });
  } catch {
    doc.font('Helvetica-Bold').fontSize(18).fillColor('#12394f').text('TWT AIRPACK', 24, 28);
  }
};

const drawInvoiceHeader = (doc, data, barcode) => {
  const issuer = data.issuer || normalizedCompany(null, COMPANY);
  const displayName = issuerDisplayName(issuer);
  const issuerCityLine = [
    issuer.district,
    [issuer.city, issuer.state].filter(Boolean).join('-'),
    issuer.cep ? `CEP: ${issuer.cep}` : ''
  ].filter(Boolean).join(', ');
  const x = PAGE.margin;
  const y = 12;
  const h = 60;
  const companyWidth = 340;
  const titleWidth = 112;
  const numberWidth = CONTENT_WIDTH - companyWidth - titleWidth;
  drawBox(doc, x, y, CONTENT_WIDTH, h);
  doc.moveTo(x + companyWidth, y).lineTo(x + companyWidth, y + h).stroke();
  doc.moveTo(x + companyWidth + titleWidth, y).lineTo(x + companyWidth + titleWidth, y + h).stroke();
  drawLogo(doc);
  doc.font('Helvetica-Bold').fillColor('#111111');
  doc.fontSize(singleLineFontSize(doc, displayName, 205))
    .text(displayName, 130, 18, { width: 205, height: 9, lineBreak: false });
  doc.font('Helvetica').fontSize(5.3)
    .text(issuer.address, 130, 30, { width: 205 })
    .text(issuerCityLine, 130, 40, { width: 205 })
    .text(`CNPJ: ${formatCnpj(issuer.document)}`, 130, 50, { width: 130 })
    .text(`Fone: ${safeText(issuer.phone)}`, 130, 60, { width: 110 })
    .text(`IE: ${safeText(issuer.stateRegistration)}`, 240, 60, { width: 95 });
  doc.font('Helvetica-Bold').fontSize(17)
    .text('Fatura', x + companyWidth, y + 20, { width: titleWidth, align: 'center' });
  doc.font('Helvetica-Bold').fontSize(16)
    .text(safeText(data.invoice.id), x + companyWidth + titleWidth, y + 8, {
      width: numberWidth,
      align: 'center'
    });
  if (barcode) {
    doc.image(barcode, x + companyWidth + titleWidth + 7, y + 30, {
      fit: [numberWidth - 14, 24],
      align: 'center'
    });
  }
};

const clientAddressLines = (client) => {
  const location = [
    client.district,
    [client.city, client.state].filter(Boolean).join('-'),
    client.cep ? `CEP: ${client.cep}` : ''
  ].filter(Boolean).join(', ');
  return [
    client.name,
    client.address,
    location,
    [
      client.document ? `${digits(client.document).length === 11 ? 'CPF' : 'CNPJ'}: ${formatCnpj(client.document)}` : '',
      client.phone ? `Fone: ${client.phone}` : ''
    ].filter(Boolean).join('     ')
  ].filter(Boolean);
};

const drawClientBlock = (doc, data) => {
  const x = PAGE.margin;
  const y = 76;
  const h = 62;
  const clientWidth = 340;
  const valueWidth = (CONTENT_WIDTH - clientWidth) / 2;
  drawBox(doc, x, y, CONTENT_WIDTH, h);
  doc.moveTo(x + clientWidth, y).lineTo(x + clientWidth, y + h).stroke();
  doc.moveTo(x + clientWidth + valueWidth, y).lineTo(x + clientWidth + valueWidth, y + h).stroke();
  doc.moveTo(x + clientWidth, y + 20).lineTo(x + CONTENT_WIDTH, y + 20).stroke();
  doc.moveTo(x + clientWidth, y + 40).lineTo(x + CONTENT_WIDTH, y + 40).stroke();
  drawCellText(doc, 'Dados do sacado', x, y, clientWidth, { bold: true, size: 8 });
  doc.font('Helvetica').fontSize(6.8).fillColor('#111111')
    .text(clientAddressLines(data.client).join('\n'), x + 3, y + 14, {
      width: clientWidth - 6,
      height: h - 16,
      lineGap: 1,
      ellipsis: true
    });

  const values = [
    ['Valor Doc.', formatNumber(data.invoice.total), 'Vencimento', formatDate(data.invoice.dueAt)],
    ['Acréscimo', formatNumber(data.invoice.surcharge), 'NFS', data.invoice.nfs || '-'],
    ['Desconto', formatNumber(data.invoice.discount), 'Emissão', formatDate(data.invoice.issuedAt)]
  ];
  values.forEach((row, index) => {
    const rowY = y + (index * 20);
    drawCellText(doc, `${row[0]}\n${row[1]}`, x + clientWidth, rowY, valueWidth, {
      size: 5.8,
      height: 18,
      lineGap: 1
    });
    drawCellText(doc, `${row[2]}\n${row[3]}`, x + clientWidth + valueWidth, rowY, valueWidth, {
      size: 5.8,
      height: 18,
      lineGap: 1
    });
  });
};

const drawPaymentBlock = (doc, data, y) => {
  const payment = data?.invoice?.payment;
  if (!payment || payment.type !== 'ted_doc') return y;
  const account = payment.account || DSL_TED_DOC_ACCOUNT;
  const columns = [
    ['Número', 80, safeText(payment.number)],
    ['Vencimento', 90, formatDate(payment.dueAt)],
    ['Parcela', 70, safeText(payment.installment, '1/1')],
    ['Valor', 90, formatNumber(payment.value)],
    ['Forma Pagto.', 125, safeText(payment.method, DSL_TED_DOC_ACCOUNT.method)],
    ['Conta', CONTENT_WIDTH - 455,
      `${safeText(account.label, 'ITAU- DSL')}\nAg.:${safeText(account.agency, '0602-0')} / C.c.:${safeText(account.account, '16666-2')}`]
  ];
  const height = 34;
  const headerHeight = 13;
  let x = PAGE.margin;
  columns.forEach(([label, width, value]) => {
    drawBox(doc, x, y, width, height);
    doc.moveTo(x, y + headerHeight).lineTo(x + width, y + headerHeight).stroke();
    drawCellText(doc, label, x, y, width, {
      bold: true,
      size: 6,
      align: 'center',
      topPadding: 3,
      height: headerHeight - 3
    });
    drawCellText(doc, value, x, y + headerHeight, width, {
      size: label === 'Forma Pagto.' ? 5.5 : 6,
      align: 'center',
      topPadding: 4,
      height: height - headerHeight - 4,
      lineGap: 0.5
    });
    x += width;
  });
  return y + height;
};

const TABLE_COLUMNS = [
  ['Minuta', 29, 'minute', 'left'],
  ['CTE/NFSE', 42, 'cte', 'left'],
  ['Coleta', 30, 'collection', 'left'],
  ['Data', 42, 'date', 'left'],
  ['Nota', 41, 'note', 'left'],
  ['NF. valor', 43, 'noteValue', 'right'],
  ['Aut.', 44, 'authorization', 'left'],
  ['Origem / Cidade', 93, 'origin', 'left'],
  ['Destino / Cidade', 93, 'destination', 'left'],
  ['Taxado', 34, 'taxedWeight', 'right'],
  ['Volumes', 34, 'volumes', 'right'],
  ['Frete', 42, 'freight', 'right']
];

const TABLE_COLUMN_GEOMETRY = Object.freeze(TABLE_COLUMNS.reduce((geometry, column) => {
  const [, width, key] = column;
  const previous = Object.values(geometry).at(-1);
  const x = previous ? previous.x + previous.width : PAGE.margin;
  geometry[key] = Object.freeze({ x, width });
  return geometry;
}, {}));

const displayShipmentValue = (shipment, key) => {
  if (['noteValue', 'taxedWeight', 'freight'].includes(key)) return formatNumber(shipment[key]);
  if (key === 'volumes') {
    const value = numberValue(shipment[key]);
    return value === null ? '-' : formatNumber(value, 0);
  }
  return shipment[key];
};

const drawTableHeader = (doc, y) => {
  let x = PAGE.margin;
  const h = 16;
  TABLE_COLUMNS.forEach(([label, width]) => {
    drawBox(doc, x, y, width, h);
    drawCellText(doc, label, x, y, width, {
      bold: true,
      size: 5.7,
      align: 'center',
      topPadding: 5,
      height: 10
    });
    x += width;
  });
  return y + h;
};

const observationHeight = (doc, observation) => {
  if (!observation) return 0;
  doc.font('Helvetica').fontSize(5.2);
  const textHeight = doc.heightOfString(`Obs.: ${safeText(observation)}`, {
    width: CONTENT_WIDTH - 6,
    lineGap: 0.5
  });
  return Math.max(12, Math.ceil(textHeight) + 4);
};

const shipmentLayout = (doc, shipment) => {
  doc.font('Helvetica').fontSize(5.4);
  const originHeight = doc.heightOfString(safeText(shipment.origin), {
    width: TABLE_COLUMN_GEOMETRY.origin.width - 6
  });
  const destinationHeight = doc.heightOfString(safeText(shipment.destination), {
    width: TABLE_COLUMN_GEOMETRY.destination.width - 6
  });
  const mainHeight = Math.max(22, Math.ceil(originHeight) + 8, Math.ceil(destinationHeight) + 8);
  const observationRowHeight = observationHeight(doc, shipment.observation);
  return {
    mainHeight,
    observationHeight: observationRowHeight,
    totalHeight: mainHeight + observationRowHeight
  };
};

const shipmentHeight = (doc, shipment) => shipmentLayout(doc, shipment).totalHeight;

const drawShipment = (doc, shipment, y) => {
  const layout = shipmentLayout(doc, shipment);
  const { mainHeight } = layout;
  let x = PAGE.margin;
  TABLE_COLUMNS.forEach(([, width, key, align]) => {
    drawBox(doc, x, y, width, mainHeight);
    drawCellText(doc, displayShipmentValue(shipment, key), x, y, width, {
      size: 5.4,
      align,
      height: mainHeight - 4,
      topPadding: 4
    });
    x += width;
  });
  if (layout.observationHeight) {
    drawBox(doc, PAGE.margin, y + mainHeight, CONTENT_WIDTH, layout.observationHeight);
    drawCellText(doc, `Obs.: ${shipment.observation}`, PAGE.margin, y + mainHeight, CONTENT_WIDTH, {
      size: 5.2,
      height: layout.observationHeight - 4,
      topPadding: 2,
      lineGap: 0.5,
      ellipsis: false
    });
  }
  return y + layout.totalHeight;
};

const shipmentTotals = (shipments) => ({
  noteValue: shipments.reduce((sum, item) => sum + (numberValue(item.noteValue) || 0), 0),
  taxedWeight: shipments.reduce((sum, item) => sum + (numberValue(item.taxedWeight) || 0), 0),
  volumes: shipments.reduce((sum, item) => sum + (numberValue(item.volumes) || 0), 0),
  freight: shipments.reduce((sum, item) => sum + (numberValue(item.freight) || 0), 0)
});

const drawTotals = (doc, shipments, y) => {
  const totals = shipmentTotals(shipments);
  const h = 15;
  const minute = TABLE_COLUMN_GEOMETRY.minute;
  const cte = TABLE_COLUMN_GEOMETRY.cte;
  const collection = TABLE_COLUMN_GEOMETRY.collection;
  const date = TABLE_COLUMN_GEOMETRY.date;
  const noteValue = TABLE_COLUMN_GEOMETRY.noteValue;
  const taxedWeight = TABLE_COLUMN_GEOMETRY.taxedWeight;
  const volumes = TABLE_COLUMN_GEOMETRY.volumes;
  const freight = TABLE_COLUMN_GEOMETRY.freight;
  drawBox(doc, PAGE.margin, y, CONTENT_WIDTH, h);
  [collection.x, date.x, date.x + date.width, noteValue.x, noteValue.x + noteValue.width,
    taxedWeight.x, volumes.x, freight.x].forEach((lineX) => {
    doc.moveTo(lineX, y).lineTo(lineX, y + h).stroke();
  });
  drawCellText(doc, 'Qtd. Remessas', minute.x, y, minute.width + cte.width, {
    bold: true,
    size: 6.2,
    topPadding: 4
  });
  drawCellText(doc, shipments.length, collection.x, y, collection.width, {
    bold: true,
    size: 6.2,
    align: 'center',
    topPadding: 4
  });
  drawCellText(doc, 'Totais', date.x, y, date.width, {
    bold: true,
    size: 6.2,
    align: 'center',
    topPadding: 4
  });
  drawCellText(doc, formatNumber(totals.noteValue), noteValue.x, y, noteValue.width, {
    bold: true,
    size: 6.2,
    align: 'right',
    topPadding: 4
  });
  drawCellText(doc, formatNumber(totals.taxedWeight), taxedWeight.x, y, taxedWeight.width, {
    bold: true,
    size: 6.2,
    align: 'right',
    topPadding: 4
  });
  drawCellText(doc, formatNumber(totals.volumes, 0), volumes.x, y, volumes.width, {
    bold: true,
    size: 6.2,
    align: 'right',
    topPadding: 4
  });
  drawCellText(doc, formatNumber(totals.freight), freight.x, y, freight.width, {
    bold: true,
    size: 6.2,
    align: 'right',
    topPadding: 4
  });
  return y + h;
};

const drawLegalFooter = (doc, data) => {
  const y = PAGE.height - 72;
  doc.font('Helvetica').fontSize(5.3).fillColor('#111111')
    .text(legalTextFor(issuerDisplayName(data?.issuer)), PAGE.margin, y, {
      width: CONTENT_WIDTH,
      align: 'justify',
      lineGap: 0.5
    });
  doc.fontSize(7).text(`Total: ${formatNumber(data?.invoice?.total)}`, PAGE.margin, y + 28, {
    width: 150
  });
  doc.text('Em ______/______/______', 205, y + 28, { width: 125, align: 'center' });
  doc.text('_________________________________________', 390, y + 28, { width: 190, align: 'center' });
  doc.fontSize(8).text('Data do aceite', 205, y + 42, { width: 125, align: 'center' });
  doc.text('Assinatura', 390, y + 42, { width: 190, align: 'center' });
};

const drawDetailPages = (doc, data, barcode) => {
  const shipments = data.shipments.length ? data.shipments : [{
    minute: '-',
    cte: '-',
    collection: '-',
    date: '-',
    note: '-',
    noteValue: null,
    authorization: '-',
    origin: 'Detalhamento não disponibilizado pela API da Brudam',
    destination: '-',
    destinationState: '-',
    taxedWeight: null,
    volumes: null,
    freight: data.invoice.total,
    observation: '',
    service: 'Não informado'
  }];
  let pageShipments = [];
  let y = 0;

  const startPage = () => {
    doc.addPage({ size: 'A4', margin: 0 });
    drawInvoiceHeader(doc, data, barcode);
    drawClientBlock(doc, data);
    const paymentEnd = drawPaymentBlock(doc, data, 143);
    y = drawTableHeader(doc, paymentEnd + (paymentEnd > 143 ? 5 : 0));
    pageShipments = [];
  };

  startPage();
  shipments.forEach((shipment) => {
    const height = shipmentHeight(doc.font('Helvetica').fontSize(5.6), shipment);
    if (y + height + 18 > PAGE.height - 90) {
      drawTotals(doc, pageShipments, y);
      drawLegalFooter(doc, data);
      startPage();
    }
    y = drawShipment(doc, shipment, y);
    pageShipments.push(shipment);
  });
  drawTotals(doc, pageShipments, y);
  drawLegalFooter(doc, data);
};

const buildInvoicePdf = async (data) => {
  const barcodeText = safeText(data?.invoice?.id, '0');
  let barcode = null;
  try {
    barcode = await bwipjs.toBuffer({
      bcid: 'code128',
      text: barcodeText,
      scale: 2,
      height: 10,
      includetext: false,
      padding: 0
    });
  } catch {
    // O número textual permanece visível se o código de barras não puder ser gerado.
  }

  return new Promise((resolve, reject) => {
    const chunks = [];
    const doc = new PDFDocument({
      autoFirstPage: false,
      size: 'A4',
      margin: 0,
      compress: true,
      info: {
        Title: `Fatura ${safeText(data.invoice.id)}`,
        Author: issuerDisplayName(data?.issuer),
        Subject: 'Fatura de prestação de serviços'
      }
    });
    doc.on('data', (chunk) => chunks.push(chunk));
    doc.on('error', reject);
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    drawDetailPages(doc, data, barcode);
    doc.end();
  });
};

module.exports = {
  COMPANY,
  issuerDisplayName,
  displayAuthorization,
  TABLE_COLUMN_GEOMETRY,
  shipmentLayout,
  exactInvoiceRecord,
  companyFromPayload,
  normalizedCompany,
  invoicePaymentMethod,
  invoiceTedDocPayment,
  applyCategoryBillingMethod,
  fetchCompany,
  linkedDocumentsFromInvoice,
  linkedDocumentsFromDoccob,
  minuteDataFromPayload,
  detailIdentifiers,
  occurrenceMinuteIdentifiers,
  occurrenceCteNumbers,
  minuteIdsFromCostsPayload,
  minuteDetailMatchesNote,
  fetchMinuteDetailsForNote,
  resolveDoccobTransportDetail,
  shipmentFromDetail,
  requestExactInvoice,
  ensureDoccobForPdf,
  fetchInvoicePdfData,
  buildInvoicePdf
};
