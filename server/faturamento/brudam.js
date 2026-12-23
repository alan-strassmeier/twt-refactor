const BASE_URL = String(process.env.BRUDAM_API_URL || 'https://twt.brudam.com.br/api/v1').replace(/\/$/, '');
const { createRequestPacer, singleFlight } = require('./brudam-request-control');
const paceRequest = createRequestPacer();
const REQUEST_TIMEOUT_MS = 20000;
const COMPANY_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const COMPANY_LOOKUP_CONCURRENCY = 3;
const COMPANY_LOOKUP_ATTEMPTS = 3;
const COMPANY_INVOICES_CACHE_TTL_MS = 5 * 60 * 1000;
const DEBTOR_SUMMARY_CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_COMPANY_INVOICE_PAGES = 50;
const INVOICE_PAGE_CONCURRENCY = 4;
const STATUS_LABELS = {
  0: 'Em aberto',
  1: 'Liquidada',
  2: 'Cancelada'
};

let cachedToken = '';
let cachedTokenExpiresAt = 0;
const companyNameCache = new Map();
const companyInvoicesCache = new Map();
const debtorSummaryCache = new Map();

const brudamRequest = async (path, options = {}) => {
  await paceRequest();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(`${BASE_URL}${path}`, {
      ...options,
      signal: controller.signal
    });
    const contentType = response.headers.get('content-type') || '';
    const payload = contentType.includes('application/json')
      ? await response.json()
      : { status: 0, message: 'Resposta inválida da Brudam.' };
    return { response, payload };
  } finally {
    clearTimeout(timeout);
  }
};

const tokenExpiration = (token) => {
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
    return Number(payload.exp) * 1000;
  } catch {
    return Date.now() + 240000;
  }
};

const getAccessToken = singleFlight(async (forceRefresh = false) => {
  if (!forceRefresh && cachedToken && Date.now() < cachedTokenExpiresAt - 30000) return cachedToken;
  const usuario = String(process.env.BRUDAM_API_USER || '');
  const senha = String(process.env.BRUDAM_API_PASSWORD || '');
  if (!/^[A-Fa-f0-9]{32}$/.test(usuario) || !/^[A-Fa-f0-9]{64}$/.test(senha)) {
    throw Object.assign(new Error('Integração Brudam não configurada.'), { statusCode: 503 });
  }

  const { response, payload } = await brudamRequest('/acesso/auth/login', {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ usuario, senha })
  });
  const token = payload?.data?.access_key;
  if (!response.ok || typeof token !== 'string' || !token) {
    const limited = response.status === 429 || /limite de requisições/i.test(payload?.message || '');
    throw Object.assign(new Error(payload?.message || 'Falha de autenticação na Brudam.'), {
      statusCode: limited ? 429 : 502, upstreamStatus: response.status, expose: limited
    });
  }
  cachedToken = token;
  cachedTokenExpiresAt = tokenExpiration(token);
  return token;
});

const authenticatedRequest = async (path, options = {}) => {
  let token = await getAccessToken();
  let result = await brudamRequest(path, {
    ...options,
    headers: {
      Accept: 'application/json',
      ...(options.headers || {}),
      Authorization: `Bearer ${token}`
    }
  });
  if (result.response.status !== 401) return result;

  // Outra chamada pode já ter renovado o token enquanto esta aguardava o 401.
  if (cachedToken === token) {
    cachedToken = '';
    cachedTokenExpiresAt = 0;
  }
  token = await getAccessToken();
  return brudamRequest(path, {
    ...options,
    headers: {
      Accept: 'application/json',
      ...(options.headers || {}),
      Authorization: `Bearer ${token}`
    }
  });
};

const authenticatedGet = (path) => authenticatedRequest(path);

const authenticatedPatch = (path, body) => authenticatedRequest(path, {
  method: 'PATCH',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body)
});

const authenticatedPost = (path, body) => authenticatedRequest(path, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body)
});

const requestInvoices = async (query) =>
  authenticatedGet(`/financeiro/faturas?${query}`);

const validDate = (value) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
};

const saoPauloDate = (now = new Date()) => {
  const parts = new Intl.DateTimeFormat('pt-BR', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(now);
  const part = (type) => parts.find((item) => item.type === type)?.value;
  return `${part('year')}-${part('month')}-${part('day')}`;
};

const previousIsoDate = (value) => {
  const date = new Date(`${value}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() - 1);
  return date.toISOString().slice(0, 10);
};

const integer = (value, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) => {
  if (value === undefined || value === null || value === '') return null;
  if (!/^\d+$/.test(String(value))) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= min && number <= max ? number : null;
};

const buildInvoiceQuery = (input = {}, options = {}) => {
  const params = new URLSearchParams();
  const dateFilters = [
    'emissao[gt]', 'emissao[gte]', 'emissao[lt]', 'emissao[lte]', 'emissao[eq]',
    'vencimento[gt]', 'vencimento[gte]', 'vencimento[lt]', 'vencimento[lte]', 'vencimento[eq]'
  ];
  for (const key of dateFilters) {
    const value = String(input[key] || '').trim();
    if (value) {
      if (!validDate(value)) throw Object.assign(new Error(`Data inválida em ${key}.`), { statusCode: 422 });
      params.set(key, value);
    }
  }

  const status = String(input.status ?? '').trim();
  if (status) {
    if (!['0', '1', '2', 'overdue'].includes(status)) {
      throw Object.assign(new Error('Status inválido.'), { statusCode: 422 });
    }
    if (status === 'overdue') {
      const searchDate = String(options.searchDate || saoPauloDate(options.now)).trim();
      const overdueUntil = previousIsoDate(searchDate);
      const requestedDueUntil = params.get('vencimento[lte]');
      params.set('status', '0');
      if (!requestedDueUntil || requestedDueUntil > overdueUntil) {
        params.set('vencimento[lte]', overdueUntil);
      }
    } else {
      params.set('status', status);
    }
  }

  const cnpj = String(input.cnpj || '').replace(/\D/g, '');
  let exactCnpj = null;
  if (cnpj) {
    if (![11, 14].includes(cnpj.length)) throw Object.assign(new Error('CPF ou CNPJ inválido.'), { statusCode: 422 });
    exactCnpj = cnpj;
    params.set('cnpj', cnpj);
  }

  const idValue = input.id;
  let exactId = null;
  if (idValue !== undefined && idValue !== null && String(idValue).trim() !== '') {
    const id = integer(idValue, { min: 1 });
    if (id === null) throw Object.assign(new Error('Número da fatura inválido.'), { statusCode: 422 });
    exactId = id;
    params.set('id[eq]', String(id));
  }

  const limit = integer(input.limit, { min: 1, max: 100 }) ?? 100;
  const skip = exactId === null
    ? integer(input.skip, { min: 0, max: 1000000 }) ?? 0
    : 0;
  params.set('limit', String(limit));
  params.set('skip', String(skip));
  return { query: params.toString(), limit, skip, exactId, exactCnpj };
};

const numberValue = (value) => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || !value.trim()) return null;
  const normalized = value.includes(',')
    ? value.replace(/\./g, '').replace(',', '.')
    : value;
  const number = Number(normalized);
  return Number.isFinite(number) ? number : null;
};

const firstValue = (object, keys) => {
  for (const key of keys) {
    const value = object?.[key];
    if (value !== undefined && value !== null && String(value).trim() !== '') return value;
  }
  return null;
};

const normalizeInvoice = (invoice) => {
  const status = integer(invoice?.status, { min: 0, max: 2 });
  const total = numberValue(firstValue(invoice, ['valor_total', 'valorTotal', 'valor']));
  const explicitPaid = numberValue(firstValue(invoice, ['valor_pago', 'valorPago', 'pago', 'valor_liquidado']));
  const paid = explicitPaid ?? (status === 1 && total !== null ? total : 0);
  const explicitBalance = numberValue(firstValue(invoice, ['saldo', 'valor_saldo', 'saldo_devedor']));
  const balance = explicitBalance ?? (total !== null ? Math.max(total - paid, 0) : null);
  const client = invoice?.cliente && typeof invoice.cliente === 'object' ? invoice.cliente : {};
  const issuerDocument = firstValue(invoice, [
    'cnpj_emitente', 'cnpj_empresa', 'emitente_cnpj'
  ]) || firstValue(invoice?.emitente, ['cnpj', 'documento']) || '';

  return {
    id: firstValue(invoice, ['fatura', 'numero', 'id']),
    internalId: firstValue(invoice, ['id']),
    clientId: firstValue(client, ['id', 'id_cliente', 'codigo']) ||
      firstValue(invoice, ['id_cliente', 'cliente_id']),
    issuedAt: firstValue(invoice, ['emissao', 'data_emissao']),
    dueAt: firstValue(invoice, ['vencimento', 'data_vencimento']),
    paidAt: firstValue(invoice, ['data_pagamento', 'data_pgto', 'pagamento', 'data_liquidacao']),
    client: firstValue(client, ['fantasia', 'razao', 'nome']) ||
      firstValue(invoice, ['cliente_nome', 'nome_cliente', 'razao_social_cliente', 'empresa']) || '',
    clientDocument: firstValue(client, ['cnpj', 'cpf', 'cpf_cnpj', 'documento']) ||
      firstValue(invoice, ['cnpj_cliente', 'cpf_cliente', 'cpf_cnpj_cliente']) || '',
    ...(issuerDocument ? { issuerDocument: String(issuerDocument) } : {}),
    total,
    paid,
    balance,
    status,
    statusLabel: String(
      firstValue(invoice, ['situacao', 'status_descricao']) ||
      STATUS_LABELS[status] ||
      'Não informado'
    )
  };
};

const hasPublicInvoiceNumber = (invoice) => {
  if (!invoice || typeof invoice !== 'object') return false;
  const value = Object.prototype.hasOwnProperty.call(invoice, 'fatura')
    ? invoice.fatura
    : firstValue(invoice, ['numero', 'id']);
  return integer(value, { min: 1 }) !== null;
};

const normalizeVisibleInvoices = (invoices) =>
  invoices.filter(hasPublicInvoiceNumber).map(normalizeInvoice);

const normalizedName = (value) => String(value || '')
  .trim()
  .normalize('NFD')
  .replace(/[\u0300-\u036f]/g, '')
  .toLowerCase();

const isMissingClientName = (value) => [
  '',
  '-',
  'null',
  'undefined',
  'nao informado',
  'nao informada'
].includes(normalizedName(value));

const validCnpj = (value) => {
  const digits = String(value || '').replace(/\D/g, '');
  if (digits.length !== 14 || /^(\d)\1{13}$/.test(digits)) return false;
  const calculateDigit = (base, weights) => {
    const sum = base.reduce((total, digit, index) => total + (digit * weights[index]), 0);
    const remainder = sum % 11;
    return remainder < 2 ? 0 : 11 - remainder;
  };
  const numbers = [...digits].map(Number);
  const firstDigit = calculateDigit(numbers.slice(0, 12), [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]);
  const secondDigit = calculateDigit(
    [...numbers.slice(0, 12), firstDigit],
    [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]
  );
  return firstDigit === numbers[12] && secondDigit === numbers[13];
};

const isCompanyRecord = (value) =>
  value &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  (firstValue(value, ['cnpj', 'cpf', 'cpf_cnpj', 'documento']) !== null ||
    firstValue(value, ['id', 'id_cliente', 'codigo']) !== null) &&
  firstValue(value, ['fantasia', 'nome_fantasia', 'razao', 'razao_social', 'nome']) !== null;

const companyRecordsFromPayload = (payload) => {
  if (!payload || Number(payload.status) !== 1) return [];
  const records = [];
  const visited = new Set();
  const visit = (value, depth = 0) => {
    if (depth > 5 || value === null || value === undefined) return;
    if (Array.isArray(value)) {
      value.forEach((item) => visit(item, depth + 1));
      return;
    }
    if (typeof value !== 'object' || visited.has(value)) return;
    visited.add(value);
    if (isCompanyRecord(value)) {
      records.push(value);
      return;
    }
    Object.values(value).forEach((item) => visit(item, depth + 1));
  };
  visit(payload.data);
  return records;
};

const companyTradeNameFromPayload = (payload, cnpj, clientId = null) => {
  const expectedCnpj = String(cnpj || '').replace(/\D/g, '');
  const expectedId = integer(clientId, { min: 1 });
  const records = companyRecordsFromPayload(payload);
  const company = records.find((item) =>
    expectedCnpj &&
    String(firstValue(item, ['cnpj', 'cpf_cnpj', 'documento']) || '').replace(/\D/g, '') ===
      expectedCnpj
  ) || records.find((item) =>
    expectedId !== null &&
    integer(firstValue(item, ['id', 'id_cliente', 'codigo']), { min: 1 }) === expectedId
  );
  const names = [
    firstValue(company, ['fantasia', 'nome_fantasia']),
    firstValue(company, ['razao', 'razao_social', 'nome'])
  ];
  return String(names.find((name) => !isMissingClientName(name)) || '').trim();
};

const companyLookupPath = (filter = {}) => {
  const params = new URLSearchParams();
  if (filter.cnpj !== undefined && filter.cnpj !== null) {
    const cnpj = String(filter.cnpj).replace(/\D/g, '');
    if (![11, 14].includes(cnpj.length)) return '';
    params.set('cnpj', cnpj);
  } else {
    const id = integer(filter.id, { min: 1 });
    if (id === null) return '';
    params.set('id', String(id));
  }
  return `/cadastro/empresas?${params}`;
};

const shouldRetryCompanyLookup = (result, error = null) => {
  if (error) return true;
  const status = Number(result?.response?.status);
  return status === 408 || status === 429 || status >= 500;
};

const retryDelay = (attempt) => new Promise((resolve) => {
  setTimeout(resolve, attempt * 150);
});

const fetchCompanyTradeName = async (cnpj, clientId = null) => {
  const normalizedCnpj = String(cnpj || '').replace(/\D/g, '');
  const normalizedClientId = integer(clientId, { min: 1 });
  const cacheKeys = [
    normalizedCnpj.length === 14 ? `cnpj:${normalizedCnpj}` : '',
    normalizedClientId !== null ? `id:${normalizedClientId}` : ''
  ].filter(Boolean);
  for (const cacheKey of cacheKeys) {
    const cached = companyNameCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) return cached.name;
    if (cached) companyNameCache.delete(cacheKey);
  }

  const filters = [];
  if (normalizedCnpj.length === 14) filters.push({ cnpj: normalizedCnpj });
  if (normalizedClientId !== null) filters.push({ id: String(normalizedClientId) });
  if (!filters.length) return '';

  const attempts = [];
  for (const filter of filters) {
    for (let attempt = 1; attempt <= COMPANY_LOOKUP_ATTEMPTS; attempt += 1) {
      try {
        const result = await authenticatedGet(companyLookupPath(filter));
        const name = result.response.ok
          ? companyTradeNameFromPayload(result.payload, normalizedCnpj, normalizedClientId)
          : '';
        if (name) {
          cacheKeys.forEach((cacheKey) => companyNameCache.set(cacheKey, {
            name,
            expiresAt: Date.now() + COMPANY_CACHE_TTL_MS
          }));
          return name;
        }
        attempts.push({
          filter: Object.keys(filter)[0],
          attempt,
          httpStatus: result.response.status,
          apiStatus: result.payload?.status,
          records: companyRecordsFromPayload(result.payload).length,
          message: String(result.payload?.message || '').slice(0, 120)
        });
        if (!shouldRetryCompanyLookup(result) || attempt === COMPANY_LOOKUP_ATTEMPTS) break;
      } catch (error) {
        attempts.push({
          filter: Object.keys(filter)[0],
          attempt,
          error: String(error?.message || error).slice(0, 120)
        });
        if (attempt === COMPANY_LOOKUP_ATTEMPTS) break;
      }
      await retryDelay(attempt);
    }
  }

  console.warn('[faturamento:empresa-nao-encontrada]', {
    cnpj: normalizedCnpj || null,
    clientId: normalizedClientId,
    attempts
  });
  return '';
};

const enrichInvoicesWithCompanies = async (invoices, lookup = fetchCompanyTradeName) => {
  const targets = new Map();
  invoices.filter((invoice) => isMissingClientName(invoice.client)).forEach((invoice) => {
    const cnpj = String(invoice.clientDocument || '').replace(/\D/g, '');
    const clientId = integer(invoice.clientId, { min: 1 });
    if (cnpj.length !== 14 && clientId === null) return;
    const key = cnpj.length === 14 ? `cnpj:${cnpj}` : `id:${clientId}`;
    if (!targets.has(key)) targets.set(key, { cnpj, clientId });
  });
  const lookups = [...targets.entries()];
  const namesByTarget = new Map();
  let nextIndex = 0;
  const workers = Array.from(
    { length: Math.min(COMPANY_LOOKUP_CONCURRENCY, lookups.length) },
    async () => {
      while (nextIndex < lookups.length) {
        const [key, target] = lookups[nextIndex];
        nextIndex += 1;
        let name = '';
        try {
          name = await lookup(target.cnpj, target.clientId);
        } catch {
          // A fatura continua disponível mesmo se o cadastro da empresa falhar.
        }
        namesByTarget.set(key, name);
      }
    }
  );
  await Promise.all(workers);

  return invoices.map((invoice) => {
    if (!isMissingClientName(invoice.client)) return invoice;
    const cnpj = String(invoice.clientDocument || '').replace(/\D/g, '');
    const clientId = integer(invoice.clientId, { min: 1 });
    const key = cnpj.length === 14 ? `cnpj:${cnpj}` : `id:${clientId}`;
    const client = namesByTarget.get(key) || '';
    return client ? { ...invoice, client } : invoice;
  });
};

const isInvoiceObject = (value) =>
  value &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  ['id', 'fatura', 'numero', 'valor', 'valor_total', 'emissao', 'vencimento', 'cliente']
    .some((key) => value[key] !== undefined);

const findInvoiceList = (value, depth = 0, visited = new Set()) => {
  if (depth > 5 || value === null || value === undefined) return null;
  if (Array.isArray(value)) {
    if (value.length === 0) return [];
    const invoices = value.filter(isInvoiceObject);
    if (invoices.length > 0) return invoices;
    let foundEmptyList = false;
    for (const item of value) {
      const nested = findInvoiceList(item, depth + 1, visited);
      if (Array.isArray(nested) && nested.length > 0) return nested;
      if (Array.isArray(nested)) foundEmptyList = true;
    }
    return foundEmptyList ? [] : null;
  }
  if (typeof value !== 'object' || visited.has(value)) return null;
  if (isInvoiceObject(value)) return [value];
  visited.add(value);

  const keys = Object.keys(value);
  if (keys.length === 0) return [];
  const preferredKeys = [
    'faturas', 'items', 'registros', 'resultados', 'dados', 'rows', 'records', 'data'
  ];
  let foundEmptyList = false;
  for (const key of preferredKeys) {
    if (!(key in value)) continue;
    const nested = findInvoiceList(value[key], depth + 1, visited);
    if (Array.isArray(nested) && nested.length > 0) return nested;
    if (Array.isArray(nested)) foundEmptyList = true;
  }
  for (const nestedValue of Object.values(value)) {
    const nested = findInvoiceList(nestedValue, depth + 1, visited);
    if (Array.isArray(nested) && nested.length > 0) return nested;
    if (Array.isArray(nested)) foundEmptyList = true;
  }
  return foundEmptyList ? [] : null;
};

const invoiceListFromPayload = (payload) => {
  if (!payload || typeof payload !== 'object') return null;
  if (isInvoiceObject(payload.data)) return [payload.data];
  if (Array.isArray(payload?.data?.documentos)) return payload.data.documentos;
  const invoices = findInvoiceList(payload.data);
  if (invoices !== null) return invoices;

  // A Brudam pode responder uma consulta sem resultados com message "OK" e
  // data nulo ou somente com o contador zerado. Isso é uma página vazia, não
  // uma falha de formato.
  if (Number(payload.status) === 1) {
    if (payload.data === null || payload.data === undefined || payload.data === '') return [];
    const reportedCount = integer(firstValue(payload.data, [
      'qtd_lancamentos', 'quantidade', 'total', 'count'
    ]), { min: 0 });
    if (reportedCount === 0) return [];
  }
  return null;
};

const invoicePageFingerprint = (invoices) => invoices
  .map((invoice) => String(firstValue(invoice, ['fatura', 'numero', 'id']) || ''))
  .join('|');

const collectAllInvoicePages = async (
  initialQuery,
  firstInvoices,
  requestPage = requestInvoices
) => {
  const params = new URLSearchParams(initialQuery);
  const pageSize = integer(params.get('limit'), { min: 1, max: 100 }) ?? 100;
  const invoices = [...firstInvoices];
  const fingerprints = new Set();
  if (firstInvoices.length) fingerprints.add(invoicePageFingerprint(firstInvoices));
  let pagesLoaded = 1;

  if (firstInvoices.length < pageSize) return { invoices, pagesLoaded };

  for (
    let firstPage = 1;
    firstPage < MAX_COMPANY_INVOICE_PAGES;
    firstPage += INVOICE_PAGE_CONCURRENCY
  ) {
    const pageNumbers = Array.from(
      { length: Math.min(INVOICE_PAGE_CONCURRENCY, MAX_COMPANY_INVOICE_PAGES - firstPage) },
      (_, index) => firstPage + index
    );
    const results = await Promise.all(pageNumbers.map(async (page) => {
      const pageParams = new URLSearchParams(params);
      pageParams.set('skip', String(page * pageSize));
      try {
        return { result: await requestPage(pageParams.toString()) };
      } catch (error) {
        return { error };
      }
    }));

    for (const entry of results) {
      if (entry.error) throw entry.error;
      const { result } = entry;
      const pageInvoices = invoiceListFromPayload(result.payload);
      if (
        !result.response.ok ||
        Number(result.payload?.status) !== 1 ||
        pageInvoices === null
      ) {
        throw Object.assign(
          new Error('Não foi possível carregar todas as páginas de faturas.'),
          { statusCode: 502 }
        );
      }
      pagesLoaded += 1;
      if (pageInvoices.length === 0) return { invoices, pagesLoaded };

      const fingerprint = invoicePageFingerprint(pageInvoices);
      if (fingerprints.has(fingerprint)) {
        throw Object.assign(
          new Error('A Brudam repetiu uma página durante a consulta paginada.'),
          { statusCode: 502 }
        );
      }
      fingerprints.add(fingerprint);
      invoices.push(...pageInvoices);
      if (pageInvoices.length < pageSize) return { invoices, pagesLoaded };
    }
  }

  throw Object.assign(
    new Error('A consulta por CNPJ ultrapassou o limite seguro de páginas.'),
    { statusCode: 502 }
  );
};

const filterInvoicesById = (invoices, exactId) => {
  if (exactId === null || exactId === undefined) return invoices;
  return invoices.filter((invoice) => String(invoice?.id ?? '') === String(exactId));
};

const filterAndSortCompanyInvoices = (invoices, exactCnpj) => {
  const normalizedCnpj = String(exactCnpj || '').replace(/\D/g, '');
  return invoices.filter((invoice) =>
    String(invoice.clientDocument || '').replace(/\D/g, '') === normalizedCnpj
  ).sort((left, right) => {
    const leftDate = Date.parse(String(left.issuedAt || '')) || 0;
    const rightDate = Date.parse(String(right.issuedAt || '')) || 0;
    if (leftDate !== rightDate) return rightDate - leftDate;
    return Number(right.id || 0) - Number(left.id || 0);
  });
};

const companyInvoicesCacheKey = (query) => {
  const params = new URLSearchParams(query);
  params.delete('limit');
  params.delete('skip');
  params.sort();
  return params.toString();
};

const plainInvoiceIdQuery = (query, exactId) => {
  const params = new URLSearchParams(query);
  params.delete('id[eq]');
  params.set('id', String(exactId));
  return params.toString();
};

const invoiceMatchesQuery = (invoice, query) => {
  const params = query instanceof URLSearchParams ? query : new URLSearchParams(query);
  const exactId = params.get('id[eq]') || params.get('id');
  if (exactId && String(invoice.id ?? '') !== String(exactId)) return false;

  const exactCnpj = String(params.get('cnpj') || '').replace(/\D/g, '');
  if (
    exactCnpj &&
    String(invoice.clientDocument || '').replace(/\D/g, '') !== exactCnpj
  ) return false;

  const status = params.get('status');
  if (status !== null && status !== '' && String(invoice.status) !== status) return false;

  const issuedAt = String(invoice.issuedAt || '').slice(0, 10);
  const dueAt = String(invoice.dueAt || '').slice(0, 10);
  const comparisons = [
    [issuedAt, params.get('emissao[gt]'), (left, right) => left > right],
    [issuedAt, params.get('emissao[gte]'), (left, right) => left >= right],
    [issuedAt, params.get('emissao[lt]'), (left, right) => left < right],
    [issuedAt, params.get('emissao[lte]'), (left, right) => left <= right],
    [issuedAt, params.get('emissao[eq]'), (left, right) => left === right],
    [dueAt, params.get('vencimento[gt]'), (left, right) => left > right],
    [dueAt, params.get('vencimento[gte]'), (left, right) => left >= right],
    [dueAt, params.get('vencimento[lt]'), (left, right) => left < right],
    [dueAt, params.get('vencimento[lte]'), (left, right) => left <= right],
    [dueAt, params.get('vencimento[eq]'), (left, right) => left === right]
  ];
  return comparisons.every(([value, expected, compare]) =>
    !expected || (value && compare(value, expected))
  );
};

const isPendingInvoice = (invoice) => {
  const balance = Number(invoice?.balance);
  if (!Number.isFinite(balance) || balance <= 0) return false;
  const status = Number(invoice?.status);
  if (status === 1 || status === 2) return false;
  const label = normalizedName(invoice.statusLabel);
  return ![
    'liquid',
    'pago',
    'pagamento confirmado',
    'quitad',
    'baixad',
    'encerrad',
    'cancel'
  ].some((term) => label.includes(term));
};

const AGING_BUCKETS = [
  { key: 'current', label: 'A vencer' },
  { key: 'overdue_1_7', label: '1–7 dias' },
  { key: 'overdue_8_15', label: '8–15 dias' },
  { key: 'overdue_16_30', label: '16–30 dias' },
  { key: 'overdue_31_60', label: '31–60 dias' },
  { key: 'overdue_61_plus', label: 'Mais de 60 dias' },
  { key: 'unknown', label: 'Sem vencimento' }
];

const isoDayNumber = (value) => {
  const normalized = String(value || '').slice(0, 10);
  if (!validDate(normalized)) return null;
  return Math.floor(Date.parse(`${normalized}T00:00:00Z`) / 86400000);
};

const agingBucketKey = (dueAt, today) => {
  const dueDay = isoDayNumber(dueAt);
  const todayDay = isoDayNumber(today);
  if (dueDay === null || todayDay === null) return 'unknown';
  const overdueDays = todayDay - dueDay;
  if (overdueDays <= 0) return 'current';
  if (overdueDays <= 7) return 'overdue_1_7';
  if (overdueDays <= 15) return 'overdue_8_15';
  if (overdueDays <= 30) return 'overdue_16_30';
  if (overdueDays <= 60) return 'overdue_31_60';
  return 'overdue_61_plus';
};

const buildAgingBuckets = (invoices, today = saoPauloDate()) => {
  const buckets = new Map(AGING_BUCKETS.map((bucket) => [bucket.key, {
    ...bucket,
    valueInCents: 0,
    invoiceCount: 0
  }]));
  invoices.filter(isPendingInvoice).forEach((invoice) => {
    const valueInCents = Math.round(Number(invoice.balance) * 100);
    if (valueInCents <= 0) return;
    const bucket = buckets.get(agingBucketKey(invoice.dueAt, today));
    bucket.valueInCents += valueInCents;
    bucket.invoiceCount += 1;
  });
  return [...buckets.values()]
    .filter((bucket) => bucket.key !== 'unknown' || bucket.invoiceCount > 0)
    .map(({ valueInCents, ...bucket }) => ({
      ...bucket,
      value: valueInCents / 100
    }));
};

const buildDebtorSummary = (invoices, options = {}) => {
  const groups = new Map();
  let invoiceCount = 0;
  invoices.filter(isPendingInvoice).forEach((invoice) => {
    const valueInCents = Math.round(Number(invoice.balance) * 100);
    if (valueInCents <= 0) return;
    invoiceCount += 1;
    const cnpj = String(invoice.clientDocument || '').replace(/\D/g, '');
    const clientId = integer(invoice.clientId, { min: 1 });
    const name = isMissingClientName(invoice.client) ? 'Não informado' : String(invoice.client);
    const key = cnpj || (clientId !== null ? `id:${clientId}` : `nome:${normalizedName(name)}`);
    const current = groups.get(key) || {
      key,
      name,
      cnpj,
      valueInCents: 0,
      invoiceCount: 0
    };
    if (isMissingClientName(current.name) && !isMissingClientName(name)) current.name = name;
    current.valueInCents += valueInCents;
    current.invoiceCount += 1;
    groups.set(key, current);
  });

  const totalInCents = [...groups.values()].reduce(
    (total, debtor) => total + debtor.valueInCents,
    0
  );
  const debtors = [...groups.values()]
    .sort((left, right) => right.valueInCents - left.valueInCents)
    .map((debtor) => ({
      key: debtor.key,
      name: debtor.name,
      cnpj: debtor.cnpj,
      value: debtor.valueInCents / 100,
      percentage: totalInCents ? (debtor.valueInCents / totalInCents) * 100 : 0,
      invoiceCount: debtor.invoiceCount
    }));

  const agingBuckets = buildAgingBuckets(invoices, options.today || saoPauloDate(options.now));
  const totalOverdue = agingBuckets
    .filter((bucket) => bucket.key.startsWith('overdue_'))
    .reduce((total, bucket) => total + bucket.value, 0);
  return {
    view: 'debtors',
    totalPending: totalInCents / 100,
    totalOverdue,
    invoiceCount,
    companyCount: debtors.length,
    largestDebtor: debtors[0] || null,
    debtors,
    agingBuckets
  };
};

const debtorSummaryCacheKey = (query, today) => {
  const params = new URLSearchParams(query);
  params.delete('limit');
  params.delete('skip');
  params.sort();
  return `${today}:${params.toString()}`;
};

const debtorInvoiceInput = (input = {}) => {
  const requestedStatus = String(input.status ?? '').trim();
  if (requestedStatus && !['0', 'overdue'].includes(requestedStatus)) return null;
  return { ...input, status: requestedStatus || '0', limit: 100, skip: 0 };
};

const fetchDebtorSummary = async (input) => {
  const today = saoPauloDate();
  const debtorInput = debtorInvoiceInput(input);
  if (!debtorInput) {
    return {
      ...buildDebtorSummary([], { today }),
      pagesLoaded: 0,
      recordsRead: 0
    };
  }
  const { query, exactId } = buildInvoiceQuery(debtorInput);
  let params = new URLSearchParams(query);
  params.set('limit', '100');
  params.set('skip', '0');
  const cacheKey = debtorSummaryCacheKey(params, today);
  const cached = debtorSummaryCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.summary;
  if (cached) debtorSummaryCache.delete(cacheKey);

  let activeQuery = params.toString();
  let result = await requestInvoices(activeQuery);
  let rawInvoices = invoiceListFromPayload(result.payload);
  if (!result.response.ok || Number(result.payload?.status) !== 1 || rawInvoices === null) {
    const upstreamMessage = String(result.payload?.message || '').trim();
    throw Object.assign(new Error(
      upstreamMessage && upstreamMessage.toUpperCase() !== 'OK'
        ? upstreamMessage
        : 'Formato inesperado no retorno de faturas da Brudam.'
    ), { statusCode: result.response.status >= 400 ? result.response.status : 502 });
  }

  if (
    exactId !== null &&
    filterInvoicesById(normalizeVisibleInvoices(rawInvoices), exactId).length === 0
  ) {
    const fallbackQuery = plainInvoiceIdQuery(activeQuery, exactId);
    const fallbackResult = await requestInvoices(fallbackQuery);
    const fallbackInvoices = invoiceListFromPayload(fallbackResult.payload);
    if (
      fallbackResult.response.ok &&
      Number(fallbackResult.payload?.status) === 1 &&
      fallbackInvoices !== null
    ) {
      activeQuery = fallbackQuery;
      result = fallbackResult;
      rawInvoices = fallbackInvoices;
    }
  }

  const collected = await collectAllInvoicePages(activeQuery, rawInvoices);
  const queryParams = new URLSearchParams(activeQuery);
  let invoices = normalizeVisibleInvoices(collected.invoices)
    .filter((invoice) => invoiceMatchesQuery(invoice, queryParams))
    .filter(isPendingInvoice);
  invoices = await enrichInvoicesWithCompanies(invoices);
  const summary = {
    ...buildDebtorSummary(invoices, { today }),
    pagesLoaded: collected.pagesLoaded,
    recordsRead: collected.invoices.length
  };

  if (debtorSummaryCache.size >= 20) {
    debtorSummaryCache.delete(debtorSummaryCache.keys().next().value);
  }
  debtorSummaryCache.set(cacheKey, {
    summary,
    expiresAt: Date.now() + DEBTOR_SUMMARY_CACHE_TTL_MS
  });
  return summary;
};

const fetchInvoices = async (input, { requestPage = requestInvoices } = {}) => {
  const view = String(input?.view || 'list').trim().toLowerCase();
  if (view === 'debtors') return fetchDebtorSummary(input);
  if (view !== 'list') {
    throw Object.assign(new Error('Modo de visualização inválido.'), { statusCode: 422 });
  }
  const { query, limit, skip, exactId, exactCnpj } = buildInvoiceQuery(input);
  let response;
  let payload;
  let rawInvoices;
  let requestError;
  let fallbackAttempted = false;
  let upstreamFilter = exactId !== null ? 'id[eq]' : (exactCnpj ? 'cnpj' : 'none');
  try {
    ({ response, payload } = await requestPage(query));
    rawInvoices = invoiceListFromPayload(payload);
  } catch (error) {
    requestError = error;
  }
  const validPage = () => response?.ok && Number(payload?.status) === 1 && rawInvoices !== null;
  // Uma falha de transporte já será repetida pelo chamador; tentar outro filtro aqui
  // duplicaria o tempo de espera. Respostas HTTP inválidas ainda admitem o filtro alternativo.
  if (!validPage() && exactId !== null && !requestError) {
    fallbackAttempted = true;
    try {
      const fallback = await requestPage(plainInvoiceIdQuery(query, exactId));
      const fallbackInvoices = invoiceListFromPayload(fallback.payload);
      if (fallback.response?.ok && Number(fallback.payload?.status) === 1 && fallbackInvoices !== null) {
        ({ response, payload } = fallback);
        rawInvoices = fallbackInvoices;
        requestError = null;
        upstreamFilter = 'id';
      } else if (Number(fallback.response?.status) >= 500 && Number(response?.status) < 500) {
        // Preserve uma falha transitória para o chamador repetir a consulta.
        response = fallback.response;
        payload = fallback.payload;
        rawInvoices = fallbackInvoices;
      }
    } catch (error) {
      requestError = error;
    }
  }
  if (!validPage()) {
    console.error('[faturamento:brudam-response]', {
      httpStatus: response?.status,
      apiStatus: payload?.status,
      dataType: Array.isArray(payload?.data) ? 'array' : typeof payload?.data,
      dataKeys: payload?.data && typeof payload.data === 'object'
        ? Object.keys(payload.data).slice(0, 20)
        : [],
      fallbackAttempted,
      errorCode: requestError?.code || requestError?.name || ''
    });
    if (requestError) throw requestError;
    const upstreamMessage = String(payload?.message || '').trim();
    const error = new Error(
      upstreamMessage && upstreamMessage.toUpperCase() !== 'OK'
        ? upstreamMessage
        : 'Formato inesperado no retorno de faturas da Brudam.'
    );
    error.statusCode = response?.status >= 400 ? response.status : 502;
    throw error;
  }
  let normalizedInvoices = normalizeVisibleInvoices(rawInvoices);
  let invoices = filterInvoicesById(normalizedInvoices, exactId);
  let upstreamCount = rawInvoices.length;
  let upstreamReportedCount = integer(payload?.data?.qtd_lancamentos, { min: 0 });
  let allCompanyInvoicesLoaded = false;
  let pagesLoaded = 1;

  if (exactId !== null && invoices.length === 0 && !fallbackAttempted) {
    fallbackAttempted = true;
    const fallbackQuery = plainInvoiceIdQuery(query, exactId);
    try {
      const fallbackResult = await requestPage(fallbackQuery);
      const fallbackRawInvoices = invoiceListFromPayload(fallbackResult.payload);
      if (
        fallbackResult.response.ok &&
        Number(fallbackResult.payload?.status) === 1 &&
        fallbackRawInvoices !== null
      ) {
        const fallbackNormalizedInvoices = normalizeVisibleInvoices(fallbackRawInvoices);
        const fallbackInvoices = filterInvoicesById(fallbackNormalizedInvoices, exactId);
        if (fallbackInvoices.length > 0 || fallbackRawInvoices.length < rawInvoices.length) {
          response = fallbackResult.response;
          payload = fallbackResult.payload;
          rawInvoices = fallbackRawInvoices;
          normalizedInvoices = fallbackNormalizedInvoices;
          invoices = fallbackInvoices;
          upstreamFilter = 'id';
          upstreamCount = rawInvoices.length;
          upstreamReportedCount = integer(payload?.data?.qtd_lancamentos, { min: 0 });
        }
      }
    } catch {
      // A primeira consulta válida continua disponível; o chamador decide se a ausência é transitória.
    }
  }

  if (exactCnpj && exactId === null) {
    const cacheKey = companyInvoicesCacheKey(query);
    const cached = companyInvoicesCache.get(cacheKey);
    if (!input?.fresh && cached && cached.expiresAt > Date.now()) {
      invoices = cached.invoices;
      upstreamCount = cached.upstreamCount;
      upstreamReportedCount = cached.upstreamCount;
      pagesLoaded = cached.pagesLoaded;
    } else {
      if (cached) companyInvoicesCache.delete(cacheKey);
      const collected = await collectAllInvoicePages(query, rawInvoices);
      rawInvoices = collected.invoices;
      normalizedInvoices = normalizeVisibleInvoices(rawInvoices);
      invoices = filterAndSortCompanyInvoices(normalizedInvoices, exactCnpj);
      upstreamCount = rawInvoices.length;
      upstreamReportedCount = rawInvoices.length;
      pagesLoaded = collected.pagesLoaded;
      if (companyInvoicesCache.size >= 20) {
        companyInvoicesCache.delete(companyInvoicesCache.keys().next().value);
      }
      companyInvoicesCache.set(cacheKey, {
        invoices,
        upstreamCount,
        pagesLoaded,
        expiresAt: Date.now() + COMPANY_INVOICES_CACHE_TTL_MS
      });
    }
    allCompanyInvoicesLoaded = true;
  }

  invoices = await enrichInvoicesWithCompanies(invoices);

  return {
    invoices,
    pagination: {
      limit: allCompanyInvoicesLoaded ? invoices.length : limit,
      skip: allCompanyInvoicesLoaded ? 0 : skip,
      hasPrevious: allCompanyInvoicesLoaded ? false : skip > 0,
      hasMore: allCompanyInvoicesLoaded ? false : exactId === null && rawInvoices.length === limit,
      upstreamReportedCount,
      upstreamCount,
      upstreamFilter,
      fallbackAttempted,
      allCompanyInvoicesLoaded,
      pagesLoaded
    }
  };
};

module.exports = {
  STATUS_LABELS,
  authenticatedRequest,
  authenticatedGet,
  authenticatedPost,
  authenticatedPatch,
  buildInvoiceQuery,
  normalizeInvoice,
  normalizeVisibleInvoices,
  validCnpj,
  companyRecordsFromPayload,
  companyTradeNameFromPayload,
  companyLookupPath,
  shouldRetryCompanyLookup,
  enrichInvoicesWithCompanies,
  invoiceListFromPayload,
  collectAllInvoicePages,
  filterInvoicesById,
  filterAndSortCompanyInvoices,
  invoiceMatchesQuery,
  isPendingInvoice,
  agingBucketKey,
  buildAgingBuckets,
  buildDebtorSummary,
  debtorInvoiceInput,
  plainInvoiceIdQuery,
  fetchDebtorSummary,
  fetchInvoices
};
