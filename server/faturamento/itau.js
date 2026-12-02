const https = require('node:https');
const { createHash, randomUUID } = require('node:crypto');
const { TWT_ISSUER_CNPJ } = require('./billing-rules');

const REQUEST_TIMEOUT_MS = 20000;
const JSON_MAX_BYTES = 1024 * 1024;
const TOKEN_URL = 'https://sts.itau.com.br/api/oauth/token';
const API_BASE_URL = 'https://api.gateway.itau.com.br/cash_management/v2';
const QUERY_API_BASE_URL = 'https://boleto.api.itau.com/boleto/v1';
const DETAIL_API_BASE_URL = 'https://secure.api.cloud.itau.com.br/boletoscash/v2';
const BOLETO_PATH = 'boletos';
const ITAU_ISSUER_CNPJ = '97434690000129';
const ITAU_ISSUER_NAME = 'DSL DO BRASIL TRANSPORTE E LOGISTICA LTDA';
const BOLETO_STAGES = new Set(['validacao', 'efetivacao']);

let cachedToken = '';
let cachedTokenExpiresAt = 0;
let cachedTokenConfigKey = '';

const configurationError = (message) =>
  Object.assign(new Error(message), { statusCode: 503, expose: true });

const decodeBase64Pem = (value, label, acceptedMarkers) => {
  const normalized = String(value || '').replace(/\s/g, '');
  if (!normalized || !/^[A-Za-z0-9+/]+={0,2}$/.test(normalized)) {
    throw configurationError(`${label} do Itaú não configurado.`);
  }
  const decoded = Buffer.from(normalized, 'base64');
  const pem = decoded.toString('utf8');
  if (!decoded.length || !acceptedMarkers.some((marker) => pem.includes(marker))) {
    throw configurationError(`${label} do Itaú inválido.`);
  }
  return decoded;
};

const normalizedHttpsUrl = (value, fallback, label) => {
  let url;
  try {
    url = new URL(String(value || fallback).trim());
  } catch {
    throw configurationError(`${label} do Itaú inválida.`);
  }
  if (url.protocol !== 'https:') throw configurationError(`${label} do Itaú deve utilizar HTTPS.`);
  return url.toString().replace(/\/$/, '');
};

const itauConfig = (env = process.env) => {
  const clientId = String(env.ITAU_CLIENT_ID || '').trim();
  const clientSecret = String(env.ITAU_CLIENT_SECRET || '').trim();
  if (!clientId || !clientSecret) {
    throw configurationError('Credenciais da API Itaú não configuradas.');
  }

  const cert = decodeBase64Pem(
    env.ITAU_MTLS_CERT_BASE64,
    'Certificado mTLS',
    ['-----BEGIN CERTIFICATE-----']
  );
  const key = decodeBase64Pem(
    env.ITAU_MTLS_KEY_BASE64,
    'Chave privada mTLS',
    ['-----BEGIN PRIVATE KEY-----', '-----BEGIN RSA PRIVATE KEY-----']
  );
  const passphrase = String(env.ITAU_MTLS_KEY_PASSPHRASE || '');
  const tokenUrl = normalizedHttpsUrl(env.ITAU_TOKEN_URL, TOKEN_URL, 'URL de autenticação');
  const apiBaseUrl = normalizedHttpsUrl(env.ITAU_API_BASE_URL, API_BASE_URL, 'URL da API');
  const queryApiBaseUrl = String(env.ITAU_QUERY_API_BASE_URL || QUERY_API_BASE_URL).trim();
  const detailApiBaseUrl = normalizedHttpsUrl(
    env.ITAU_DETAIL_API_BASE_URL,
    DETAIL_API_BASE_URL,
    'URL da consulta detalhada'
  );
  const apiKey = String(env.ITAU_API_KEY || clientId).trim();
  const tokenConfigKey = createHash('sha256')
    .update(`${tokenUrl}:${clientId}:${clientSecret}:`)
    .update(cert)
    .update(key)
    .digest('hex');

  return {
    clientId,
    clientSecret,
    cert,
    key,
    passphrase,
    tokenUrl,
    apiBaseUrl,
    queryApiBaseUrl,
    detailApiBaseUrl,
    apiKey,
    tokenConfigKey
  };
};

const digits = (value) => String(value || '').replace(/\D/g, '');
const enabledFlag = (value) => ['1', 'true', 'yes', 'sim'].includes(
  String(value || '').trim().toLowerCase()
);

const itauBoletoConfig = (env = process.env) => {
  const config = itauConfig(env);
  const beneficiaryId = digits(env.ITAU_BENEFICIARY_ID);
  const wallet = digits(env.ITAU_BOLETO_WALLET);
  const stage = String(env.ITAU_BOLETO_STAGE || 'validacao').trim().toLowerCase();
  const species = digits(env.ITAU_BOLETO_SPECIES || '01');
  const acceptance = String(env.ITAU_BOLETO_ACCEPTANCE || 'N').trim().toUpperCase();

  if (beneficiaryId.length !== 12) {
    throw configurationError(
      'ITAU_BENEFICIARY_ID deve conter agência (4), conta (7) e DAC (1), totalizando 12 dígitos.'
    );
  }
  if (wallet.length !== 3) {
    throw configurationError('ITAU_BOLETO_WALLET deve conter os 3 dígitos da carteira Itaú.');
  }
  if (!BOLETO_STAGES.has(stage)) {
    throw configurationError('ITAU_BOLETO_STAGE deve ser validacao ou efetivacao.');
  }
  if (species.length !== 2) {
    throw configurationError('ITAU_BOLETO_SPECIES deve conter 2 dígitos.');
  }
  if (!['S', 'N'].includes(acceptance)) {
    throw configurationError('ITAU_BOLETO_ACCEPTANCE deve ser S ou N.');
  }

  return {
    ...config,
    beneficiaryId,
    beneficiaryName: String(env.ITAU_BENEFICIARY_NAME || ITAU_ISSUER_NAME).trim(),
    beneficiaryTaxId: digits(env.ITAU_BENEFICIARY_CNPJ || ITAU_ISSUER_CNPJ),
    wallet,
    stage,
    skipPrecheck: enabledFlag(env.ITAU_BOLETO_SKIP_PRECHECK),
    species,
    acceptance
  };
};

const itauBoletoConfigForIssuer = (issuerCnpj, env = process.env) => {
  if (digits(issuerCnpj) !== TWT_ISSUER_CNPJ) return itauBoletoConfig(env);
  const twtEnv = {
    ITAU_CLIENT_ID: env.ITAU_TWT_CLIENT_ID,
    ITAU_CLIENT_SECRET: env.ITAU_TWT_CLIENT_SECRET,
    ITAU_MTLS_CERT_BASE64: env.ITAU_TWT_MTLS_CERT_BASE64,
    ITAU_MTLS_KEY_BASE64: env.ITAU_TWT_MTLS_KEY_BASE64,
    ITAU_MTLS_KEY_PASSPHRASE: env.ITAU_TWT_MTLS_KEY_PASSPHRASE,
    ITAU_TOKEN_URL: env.ITAU_TWT_TOKEN_URL,
    ITAU_API_BASE_URL: env.ITAU_TWT_API_BASE_URL,
    ITAU_QUERY_API_BASE_URL: env.ITAU_TWT_QUERY_API_BASE_URL,
    ITAU_DETAIL_API_BASE_URL: env.ITAU_TWT_DETAIL_API_BASE_URL,
    ITAU_API_KEY: env.ITAU_TWT_API_KEY,
    ITAU_BENEFICIARY_ID: env.ITAU_TWT_BENEFICIARY_ID,
    ITAU_BOLETO_WALLET: env.ITAU_TWT_BOLETO_WALLET,
    ITAU_BOLETO_STAGE: env.ITAU_TWT_BOLETO_STAGE,
    ITAU_BOLETO_SPECIES: env.ITAU_TWT_BOLETO_SPECIES,
    ITAU_BOLETO_ACCEPTANCE: env.ITAU_TWT_BOLETO_ACCEPTANCE,
    ITAU_BENEFICIARY_NAME: env.ITAU_TWT_BENEFICIARY_NAME || 'TWT AIRPACK SERVICOS AUXILIARES DE TRANSPORTE AEREO LTDA',
    ITAU_BENEFICIARY_CNPJ: TWT_ISSUER_CNPJ,
    ITAU_BOLETO_SKIP_PRECHECK: env.ITAU_TWT_BOLETO_SKIP_PRECHECK
  };
  return itauBoletoConfig(twtEnv);
};

const cleanUpstreamText = (value) => typeof value === 'string'
  ? value.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 240)
  : '';

const issueFromValue = (value, fieldHint = '') => {
  if (typeof value === 'string') {
    const message = cleanUpstreamText(value);
    return message && fieldHint ? `${fieldHint}: ${message}` : message;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return '';

  const field = cleanUpstreamText(
    value.field || value.campo || value.path || value.parametro || value.parameter ||
    value.property || value.nome_campo || fieldHint
  );
  const message = cleanUpstreamText(
    value.message || value.mensagem || value.detail || value.detalhe ||
    value.description || value.descricao || value.reason || value.motivo || value.title
  );
  if (!message) return '';
  return field && !message.toLowerCase().includes(field.toLowerCase())
    ? `${field}: ${message}`
    : message;
};

const validationIssues = (payload) => {
  const containers = [
    payload,
    payload?.data,
    payload?.value,
    payload?.value?.data,
    payload?.error
  ].filter((value) => value && typeof value === 'object');
  const keys = [
    'errors', 'erros', 'violations', 'violacoes', 'campos', 'fields',
    'details', 'detalhes', 'issues', 'problemas'
  ];
  const issues = [];

  for (const container of containers) {
    for (const key of keys) {
      const collection = container[key];
      if (Array.isArray(collection)) {
        for (const value of collection) {
          const issue = issueFromValue(value);
          if (issue) issues.push(issue);
        }
      } else if (collection && typeof collection === 'object') {
        for (const [field, value] of Object.entries(collection)) {
          const values = Array.isArray(value) ? value : [value];
          for (const item of values) {
            const issue = issueFromValue(item, field);
            if (issue) issues.push(issue);
          }
        }
      } else {
        const issue = issueFromValue(collection);
        if (issue) issues.push(issue);
      }
    }
  }

  return [...new Set(issues)].slice(0, 5);
};

const safeUpstreamMessage = (payload, fallback) => {
  const generalCandidates = [
    payload?.message,
    payload?.mensagem,
    payload?.data?.message,
    payload?.data?.mensagem,
    payload?.error_description,
    typeof payload?.error === 'string' ? payload.error : '',
    payload?.detail,
    payload?.title
  ];
  const general = generalCandidates.map(cleanUpstreamText).find(Boolean) || '';
  const issues = validationIssues(payload);
  const genericValidationMessage = /(?:erro|error).*(?:valida|validat).*(?:campo|field)/i.test(general);
  const message = genericValidationMessage && issues.length
    ? `${general}: ${issues.join('; ')}`
    : (general || issues[0] || fallback);
  return cleanUpstreamText(message).slice(0, 300);
};

const httpsRequest = ({
  url,
  method = 'GET',
  headers = {},
  body = null,
  maxBytes = JSON_MAX_BYTES,
  config
}) => new Promise((resolve, reject) => {
  const target = new URL(url);
  const payload = body === null || body === undefined
    ? null
    : (Buffer.isBuffer(body) ? body : Buffer.from(String(body)));
  const request = https.request(target, {
    method,
    cert: config.cert,
    key: config.key,
    passphrase: config.passphrase || undefined,
    minVersion: 'TLSv1.2',
    headers: {
      ...headers,
      ...(payload ? { 'Content-Length': String(payload.length) } : {})
    }
  }, (response) => {
    const chunks = [];
    let size = 0;
    response.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        request.destroy(Object.assign(new Error('Resposta do Itaú excedeu o limite permitido.'), {
          statusCode: 502,
          receivedResponse: true
        }));
        return;
      }
      chunks.push(chunk);
    });
    response.on('end', () => resolve({
      statusCode: Number(response.statusCode) || 0,
      headers: response.headers,
      body: Buffer.concat(chunks)
    }));
  });
  request.setTimeout(REQUEST_TIMEOUT_MS, () => {
    request.destroy(Object.assign(new Error('Tempo esgotado ao acessar o Itaú.'), {
      statusCode: 504
    }));
  });
  request.on('error', (error) => {
    if (!error.statusCode) error.statusCode = 502;
    reject(error);
  });
  if (payload) request.write(payload);
  request.end();
});

const jsonFromResponse = (result) => {
  try {
    return JSON.parse(result.body.toString('utf8') || '{}');
  } catch {
    throw Object.assign(new Error('O Itaú retornou uma resposta inválida.'), {
      statusCode: 502,
      receivedResponse: true,
      upstreamStatus: result.statusCode
    });
  }
};

const itauHttpError = (result, payload, fallback) => {
  const issues = validationIssues(payload);
  return Object.assign(new Error(safeUpstreamMessage(payload, fallback)), {
    statusCode: [400, 404, 405, 422, 428].includes(result.statusCode)
      ? 422
      : (result.statusCode === 429 ? 503 : 502),
    upstreamStatus: result.statusCode,
    receivedResponse: true,
    expose: [400, 404, 405, 422, 428].includes(result.statusCode),
    ...(issues.length ? { validationDetails: issues } : {})
  });
};

const requestAccessToken = async (config, request = httpsRequest) => {
  const body = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: config.clientId,
    client_secret: config.clientSecret
  }).toString();
  const result = await request({
    url: config.tokenUrl,
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded',
      'x-itau-correlationID': randomUUID(),
      'x-itau-flowID': randomUUID()
    },
    body,
    config
  });
  const payload = jsonFromResponse(result);
  if (result.statusCode < 200 || result.statusCode >= 300) {
    throw itauHttpError(result, payload, 'Falha de autenticação no Itaú.');
  }
  if (typeof payload.access_token !== 'string' || !payload.access_token) {
    throw Object.assign(new Error('O Itaú não retornou um token de acesso.'), {
      statusCode: 502,
      receivedResponse: true
    });
  }
  const expiresIn = Number(payload.expires_in);
  return {
    token: payload.access_token,
    expiresIn: Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 300
  };
};

const getAccessToken = async (config, forceRefresh = false, request = httpsRequest) => {
  if (
    !forceRefresh &&
    cachedToken &&
    cachedTokenConfigKey === config.tokenConfigKey &&
    Date.now() < cachedTokenExpiresAt
  ) return cachedToken;

  const result = await requestAccessToken(config, request);
  cachedToken = result.token;
  cachedTokenConfigKey = config.tokenConfigKey;
  cachedTokenExpiresAt = Date.now() + Math.max((result.expiresIn * 1000) - 30000, 15000);
  return cachedToken;
};

const authenticatedRequest = async ({
  path = '',
  method = 'GET',
  headers = {},
  body = null,
  maxBytes = JSON_MAX_BYTES,
  config = itauConfig(),
  apiBaseUrl = config.apiBaseUrl,
  request = httpsRequest
}) => {
  const execute = async (forceRefresh = false) => {
    const token = await getAccessToken(config, forceRefresh, request);
    try {
      return await request({
        url: new URL(path, `${apiBaseUrl}/`).toString(),
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          'x-itau-apikey': config.apiKey,
          'x-itau-correlationID': randomUUID(),
          'x-itau-flowID': randomUUID(),
          ...headers
        },
        body,
        maxBytes,
        config
      });
    } catch (error) {
      error.bankRequestStarted = true;
      throw error;
    }
  };

  let result = await execute(false);
  if (result.statusCode === 401) result = await execute(true);
  return result;
};

const boletoFromPayload = (payload) => {
  const candidates = [
    payload?.data,
    payload?.value?.data,
    payload?.value?.value?.data,
    payload
  ];
  for (const candidate of candidates) {
    if (Array.isArray(candidate)) {
      const item = candidate.find((value) => value && typeof value === 'object');
      if (item) return item;
    }
    if (candidate && typeof candidate === 'object' && (
      candidate.id_boleto || candidate.dado_boleto || candidate.beneficiario
    )) return candidate;
  }
  return null;
};

const itauAmount = (value) => {
  const text = String(value ?? '').trim();
  if (!text) return NaN;
  if (/[.,]/.test(text)) return Number(text.replace(',', '.'));
  return /^\d+$/.test(text) ? Number(text) / 100 : NaN;
};

const dateOnly = (value) => {
  const text = String(value || '').trim();
  let match = text.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (match) return `${match[1]}-${match[2]}-${match[3]}`;
  match = text.match(/^(\d{2})[/.\-](\d{2})[/.\-](\d{4})$/);
  return match ? `${match[3]}-${match[2]}-${match[1]}` : '';
};

const normalizeItauBankSlip = (payload, requestedStage = '') => {
  const boleto = boletoFromPayload(payload);
  if (!boleto) return null;
  const details = Array.isArray(boleto?.dado_boleto?.dados_individuais_boleto)
    ? boleto.dado_boleto.dados_individuais_boleto[0]
    : null;
  const payerType = boleto?.dado_boleto?.pagador?.pessoa?.tipo_pessoa || {};
  const payments = (Array.isArray(boleto?.dado_boleto?.pagamentos_cobranca)
    ? boleto.dado_boleto.pagamentos_cobranca
    : []).map((payment) => ({
    paidAt: dateOnly(payment?.data_inclusao_pagamento || payment?.data_pagamento),
    amount: itauAmount(
      payment?.valor_pago_total_cobranca ?? payment?.valor_pagamento ?? payment?.valor_pago
    ),
    channel: String(payment?.descricao_canal_pagamento || '').trim(),
    method: String(payment?.descricao_meio_pagamento || '').trim()
  })).filter((payment) => payment.paidAt && Number.isFinite(payment.amount) && payment.amount > 0);
  const paidAmount = payments.reduce((total, payment) => total + payment.amount, 0);
  const stage = String(boleto.etapa_processo_boleto || requestedStage || '').toLowerCase();
  return {
    id: String(boleto.id_boleto || '').trim(),
    stage,
    registered: stage === 'efetivacao',
    beneficiaryId: String(boleto?.beneficiario?.id_beneficiario || '').trim(),
    wallet: String(boleto?.dado_boleto?.codigo_carteira || '').trim(),
    ourNumber: String(details?.numero_nosso_numero || '').trim(),
    yourNumber: String(details?.texto_seu_numero || '').trim(),
    payerTaxId: digits(
      payerType.numero_cadastro_nacional_pessoa_juridica ||
      payerType.numero_cadastro_pessoa_fisica
    ),
    amount: itauAmount(details?.valor_titulo || boleto?.dado_boleto?.valor_total_titulo),
    dueDate: String(details?.data_vencimento || '').trim(),
    generalStatus: String(details?.situacao_geral_boleto || '').trim(),
    payments,
    paidAmount: Math.round(paidAmount * 100) / 100,
    paidAt: payments.map((payment) => payment.paidAt).sort().at(-1) || '',
    digitableLine: String(details?.numero_linha_digitavel || '').trim(),
    barCode: String(details?.codigo_barras || '').trim(),
    raw: payload
  };
};

const createItauBankSlip = async (payload, options = {}) => {
  const config = options.config || itauBoletoConfig();
  let result;
  try {
    result = await authenticatedRequest({
      method: 'POST',
      path: BOLETO_PATH,
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ data: payload }),
      ...options,
      config
    });
  } catch (error) {
    if (error.bankRequestStarted) error.ambiguousBankState = true;
    throw error;
  }

  let response;
  try {
    response = jsonFromResponse(result);
  } catch (error) {
    if (result.statusCode >= 200 && result.statusCode < 300) error.ambiguousBankState = true;
    throw error;
  }
  if (result.statusCode < 200 || result.statusCode >= 300) {
    const error = itauHttpError(result, response, 'O Itaú recusou a emissão do boleto.');
    if (result.statusCode >= 500) error.ambiguousBankState = true;
    throw error;
  }

  const bankSlip = normalizeItauBankSlip(response, payload?.etapa_processo_boleto);
  if (!bankSlip) {
    throw Object.assign(new Error('O Itaú não retornou os dados do boleto.'), {
      statusCode: 502,
      receivedResponse: true,
      ambiguousBankState: config.stage === 'efetivacao'
    });
  }
  return bankSlip;
};

const normalizeItauQueryBankSlip = (boleto, beneficiaryId) => {
  if (!boleto || typeof boleto !== 'object') return null;
  const amount = itauAmount(boleto.valor);
  const ourNumber = digits(boleto.nossoNumero);
  const payerTaxId = digits(boleto.pagador?.numeroDocumento);
  const dueDate = dateOnly(boleto.dataVencimento);
  if (!boleto.idBoleto || !ourNumber || !payerTaxId || !dueDate || !Number.isFinite(amount)) {
    return null;
  }
  return {
    id: String(boleto.idBoleto),
    stage: 'efetivacao',
    registered: true,
    beneficiaryId,
    wallet: String(boleto.codigoCarteira || '').trim(),
    ourNumber,
    yourNumber: String(boleto.seuNumero || '').trim(),
    payerTaxId,
    amount,
    dueDate,
    generalStatus: String(boleto.situacao || '').trim(),
    payments: [],
    paidAmount: 0,
    paidAt: '',
    digitableLine: '',
    barCode: ''
  };
};

const nonNegativeInteger = (value) => {
  if (typeof value !== 'number' && !(typeof value === 'string' && /^\d+$/.test(value))) {
    return null;
  }
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 0 ? number : null;
};

const itauPageCount = (pageInfo, items, requestedPage) => {
  const returnedPage = nonNegativeInteger(pageInfo?.page);
  const totalPages = nonNegativeInteger(pageInfo?.totalPages);
  if (returnedPage !== requestedPage || totalPages === null) return null;

  const totalElements = nonNegativeInteger(pageInfo?.totalElements);
  const pageSize = nonNegativeInteger(pageInfo?.pageSize);
  if (totalElements !== null && pageSize !== null && pageSize > 0) {
    const expectedPages = Math.ceil(totalElements / pageSize);
    if (totalPages !== expectedPages &&
        totalPages !== Math.max(0, expectedPages - 1)) return null;
    const seen = requestedPage * pageSize + items.length;
    if (items.length > pageSize || seen > totalElements ||
        (requestedPage + 1 < expectedPages && items.length !== pageSize) ||
        (requestedPage + 1 >= expectedPages && seen !== totalElements)) return null;
    return expectedPages;
  }

  if (totalPages === 0 && items.length) return null;
  return totalPages;
};

const itauResponseShape = (result, response, queryApiBaseUrl, requestedPage) => {
  const kind = (value) => Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value;
  const fieldNames = (value) => value && typeof value === 'object' && !Array.isArray(value)
    ? Object.keys(value).filter((key) => /^[a-zA-Z][a-zA-Z0-9_]{0,39}$/.test(key)).slice(0, 12)
    : [];
  const pageInfo = response?.page === undefined ? response?.pagination : response?.page;
  const rawContentType = String(result.headers?.['content-type'] || '').split(';')[0].trim().toLowerCase();
  const contentType = /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(rawContentType)
    ? rawContentType
    : 'não informado';
  return {
    upstreamStatus: result.statusCode,
    queryHost: new URL(queryApiBaseUrl).hostname,
    contentType,
    rootType: kind(response),
    rootFields: fieldNames(response),
    dataType: kind(response?.data),
    dataLength: Array.isArray(response?.data) ? response.data.length : null,
    firstItemFields: fieldNames(response?.data?.[0]),
    pageType: kind(response?.page),
    pageFields: fieldNames(response?.page),
    paginationType: kind(response?.pagination),
    paginationFields: fieldNames(response?.pagination),
    requestedPage,
    returnedPage: nonNegativeInteger(pageInfo?.page),
    totalPages: nonNegativeInteger(pageInfo?.totalPages),
    totalElements: nonNegativeInteger(pageInfo?.totalElements),
    pageSize: nonNegativeInteger(pageInfo?.pageSize)
  };
};

const queryItauBankSlips = async (criteria = {}, options = {}) => {
  const config = options.config || itauBoletoConfig();
  const queryApiBaseUrl = normalizedHttpsUrl(
    config.queryApiBaseUrl,
    QUERY_API_BASE_URL,
    'URL de consulta de boletos'
  );
  const beneficiaryId = digits(criteria.beneficiaryId || config.beneficiaryId);
  if (beneficiaryId.length !== 12) throw configurationError('Código do beneficiário Itaú inválido.');
  const params = new URLSearchParams({ idBeneficiario: beneficiaryId });
  const wallet = digits(criteria.wallet);
  const ourNumber = digits(criteria.ourNumber);
  const inclusionDate = String(criteria.inclusionDate || '').trim();
  const view = String(criteria.view || 'full').toLowerCase();
  if (wallet && wallet.length !== 3) throw configurationError('Carteira Itaú inválida para consulta.');
  if (ourNumber && ourNumber.length > 8) {
    throw configurationError('Nosso número Itaú inválido para consulta.');
  }
  if (inclusionDate && !/^\d{4}-\d{2}-\d{2}$/.test(inclusionDate)) {
    throw configurationError('Data de inclusão inválida para consulta Itaú.');
  }
  if (!['basic', 'full', 'specific'].includes(view)) {
    throw configurationError('Visão inválida para consulta Itaú.');
  }
  if (wallet) params.set('codigoCarteira', wallet);
  if (ourNumber) params.set('nossoNumero', ourNumber);
  if (inclusionDate) params.set('dataEntrada', `${inclusionDate},${inclusionDate}`);
  params.set('view', 'BASIC');
  params.set('pageSize', '20');

  const list = [];
  for (let page = 0; page < 20; page += 1) {
    params.set('page', String(page));
    let path = `${BOLETO_PATH}?${params}`;
    let result;
    for (let redirects = 0; redirects <= 3; redirects += 1) {
      result = await authenticatedRequest({
        ...options,
        method: 'GET',
        path,
        headers: { Accept: 'application/json', ...options.headers },
        config,
        apiBaseUrl: queryApiBaseUrl
      });
      if (result.statusCode !== 303) break;

      const location = String(result.headers?.location || '').trim();
      if (!location || redirects === 3) {
        throw Object.assign(new Error('O Itaú redirecionou a consulta sem informar um destino válido.'), {
          statusCode: 502,
          receivedResponse: true,
          upstreamStatus: 303
        });
      }
      const redirectUrl = new URL(location, `${queryApiBaseUrl}/`);
      if (redirectUrl.protocol !== 'https:' || redirectUrl.origin !== new URL(queryApiBaseUrl).origin) {
        throw Object.assign(new Error('O Itaú retornou um redirecionamento de consulta inválido.'), {
          statusCode: 502,
          receivedResponse: true,
          upstreamStatus: 303
        });
      }
      path = redirectUrl.toString();
    }
    if (result.statusCode === 204 && page === 0) return [];
    if (result.statusCode < 200 || result.statusCode >= 300) {
      let errorPayload = {};
      try {
        errorPayload = JSON.parse(result.body.toString('utf8') || '{}');
      } catch {
        // O banco também pode devolver erros em texto; preserve o status HTTP.
      }
      throw itauHttpError(result, errorPayload, 'Não foi possível consultar o boleto no Itaú.');
    }
    const response = jsonFromResponse(result);
    const pageInfo = response?.page === undefined ? response?.pagination : response?.page;
    const totalPages = Array.isArray(response?.data)
      ? itauPageCount(pageInfo, response.data, page)
      : null;
    if (totalPages === null) {
      throw Object.assign(new Error('O Itaú retornou a consulta em formato não reconhecido.'), {
        statusCode: 502,
        receivedResponse: true,
        responseShape: itauResponseShape(result, response, queryApiBaseUrl, page)
      });
    }
    const normalized = response.data.map((item) => normalizeItauQueryBankSlip(item, beneficiaryId));
    if (normalized.some((item) => !item)) {
      throw Object.assign(new Error('O Itaú retornou boletos em formato não reconhecido.'), {
        statusCode: 502,
        receivedResponse: true
      });
    }
    list.push(...normalized);
    if (page + 1 >= totalPages) return list;
  }
  throw Object.assign(new Error('A consulta Itaú excedeu o limite de páginas; confira os boletos antes de emitir.'), {
    statusCode: 502,
    receivedResponse: true
  });
};

const queryItauBankSlipDetail = async (criteria = {}, options = {}) => {
  const config = options.config || itauBoletoConfig();
  const beneficiaryId = digits(criteria.beneficiaryId || config.beneficiaryId);
  const wallet = digits(criteria.wallet || config.wallet);
  const ourNumber = digits(criteria.ourNumber);
  if (beneficiaryId.length !== 12 || wallet.length !== 3 ||
      !ourNumber || ourNumber.length > 8) {
    throw configurationError('Identificadores do boleto Itaú inválidos para consulta detalhada.');
  }
  const detailApiBaseUrl = normalizedHttpsUrl(
    config.detailApiBaseUrl,
    DETAIL_API_BASE_URL,
    'URL da consulta detalhada'
  );
  const params = new URLSearchParams({
    id_beneficiario: beneficiaryId,
    codigo_carteira: wallet,
    nosso_numero: ourNumber,
    view: 'specific'
  });
  const result = await authenticatedRequest({
    ...options,
    method: 'GET',
    path: `${BOLETO_PATH}?${params}`,
    headers: {
      Accept: 'application/json',
      auth: config.apiKey,
      ...options.headers
    },
    config,
    apiBaseUrl: detailApiBaseUrl
  });
  if (result.statusCode < 200 || result.statusCode >= 300) {
    let errorPayload = {};
    try {
      errorPayload = JSON.parse(result.body.toString('utf8') || '{}');
    } catch {
      // Algumas falhas do gateway não são JSON; mantenha o status HTTP original.
    }
    throw itauHttpError(result, errorPayload, 'Não foi possível consultar o detalhe do boleto no Itaú.');
  }
  const response = jsonFromResponse(result);
  if (!Array.isArray(response?.data)) {
    throw Object.assign(new Error('O Itaú retornou a consulta detalhada em formato não reconhecido.'), {
      statusCode: 502,
      receivedResponse: true,
      upstreamStatus: result.statusCode
    });
  }
  return { upstreamStatus: result.statusCode, data: response.data };
};

const resetTokenCache = () => {
  cachedToken = '';
  cachedTokenExpiresAt = 0;
  cachedTokenConfigKey = '';
};

module.exports = {
  TOKEN_URL,
  API_BASE_URL,
  QUERY_API_BASE_URL,
  DETAIL_API_BASE_URL,
  BOLETO_PATH,
  REQUEST_TIMEOUT_MS,
  itauConfig,
  itauBoletoConfig,
  itauBoletoConfigForIssuer,
  httpsRequest,
  jsonFromResponse,
  requestAccessToken,
  authenticatedRequest,
  boletoFromPayload,
  itauAmount,
  normalizeItauBankSlip,
  createItauBankSlip,
  queryItauBankSlips,
  queryItauBankSlipDetail,
  resetTokenCache
};
