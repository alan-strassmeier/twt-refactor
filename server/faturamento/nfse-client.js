const https = require('node:https');
const { gzipSync, gunzipSync } = require('node:zlib');
const { responseTiming } = require('./nfse-timing');

const RESPONSE_MAX_BYTES = 4 * 1024 * 1024;
const XML_MAX_BYTES = 2 * 1024 * 1024;

const endpointUrl = (config, path) =>
  new URL(String(path || '').replace(/^\/+/, ''), `${config.baseUrl}/`).toString();

const httpsRequest = ({ url, method = 'GET', headers = {}, body = null, config }) =>
  new Promise((resolve, reject) => {
    const payload = body === null || body === undefined
      ? null
      : (Buffer.isBuffer(body) ? body : Buffer.from(String(body)));
    const request = https.request(new URL(url), {
      method,
      cert: config.certificateChainPem || config.certificatePem,
      key: config.privateKeyPem,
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
        if (size > RESPONSE_MAX_BYTES) {
          request.destroy(Object.assign(new Error('Resposta da NFS-e excedeu o limite permitido.'), {
            statusCode: 502,
            receivedResponse: true,
            ambiguousNfseState: Number(response.statusCode) >= 200 && Number(response.statusCode) < 300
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
    request.setTimeout(config.requestTimeoutMs, () => {
      request.destroy(Object.assign(new Error('Tempo esgotado ao acessar a NFS-e Nacional.'), {
        statusCode: 504,
        ambiguousNfseState: method === 'POST'
      }));
    });
    request.on('error', (error) => {
      if (!error.statusCode) error.statusCode = 502;
      if (method === 'POST' && error.receivedResponse !== true) error.ambiguousNfseState = true;
      reject(error);
    });
    if (payload) request.write(payload);
    request.end();
  });

const parseJsonResponse = (result) => {
  try {
    return JSON.parse(result.body.toString('utf8') || '{}');
  } catch {
    throw Object.assign(new Error('A NFS-e Nacional retornou uma resposta inválida.'), {
      statusCode: 502,
      receivedResponse: true,
      upstreamStatus: result.statusCode
    });
  }
};

const responseMessages = (payload) => {
  const valueFor = (object, names) => {
    if (!object || typeof object !== 'object') return undefined;
    const values = Object.fromEntries(Object.entries(object).map(([key, value]) => [
      key.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase(), value
    ]));
    return names.map(name => values[name]).find(value => value !== undefined && value !== null && value !== '');
  };
  const list = value => value === undefined ? [] : Array.isArray(value) ? value : [value];
  const entries = [
    ...list(valueFor(payload, ['erros'])),
    ...list(valueFor(payload, ['errors'])),
    valueFor(payload, ['mensagem', 'message', 'detail', 'descricao'])
  ];
  const messages = entries.slice(0, 20).flatMap((entry) => {
    if (typeof entry === 'string') return [entry];
    if (!entry || typeof entry !== 'object') return [];
    const text = value => typeof value === 'string' || typeof value === 'number' ? String(value) : '';
    const code = text(valueFor(entry, ['codigo', 'code']));
    const description = text(valueFor(entry, ['descricao', 'mensagem', 'message', 'detail']));
    const complement = text(valueFor(entry, ['complemento', 'complement']));
    const detail = [description, complement].filter(Boolean).join(' — ');
    return detail ? [`${code ? `${code}: ` : ''}${detail}`] : code ? [code] : [];
  }).map((message) => String(message).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 500));
  return [...new Set(messages.filter(Boolean))];
};

const upstreamError = (result, payload, fallback) => {
  const messages = responseMessages(payload);
  return Object.assign(new Error(messages.length
    ? messages.join(' | ').slice(0, 1500)
    : `${fallback} (HTTP ${result.statusCode}; resposta sem descrição do erro.)`), {
    statusCode: result.statusCode === 429 ? 503 : 422,
    upstreamStatus: result.statusCode,
    upstreamMessages: messages,
    receivedResponse: true,
    expose: true
  });
};

const decodeAuthorizedXml = (payload) => {
  const encoded = String(
    payload?.nfseXmlGZipB64 ||
    payload?.NFSeXmlGZipB64 ||
    payload?.xmlGZipB64 ||
    ''
  ).replace(/\s/g, '');
  if (!encoded || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
    throw Object.assign(new Error('A NFS-e Nacional não retornou o XML autorizado.'), {
      statusCode: 502,
      receivedResponse: true
    });
  }
  let xml;
  try {
    xml = gunzipSync(Buffer.from(encoded, 'base64'), { maxOutputLength: XML_MAX_BYTES })
      .toString('utf8')
      .replace(/^\uFEFF/, '')
      .trim();
  } catch {
    throw Object.assign(new Error('O XML autorizado retornado pela NFS-e está corrompido.'), {
      statusCode: 502,
      receivedResponse: true
    });
  }
  if (!/^<\?xml[^>]*>\s*<(?:\w+:)?NFSe\b|^<(?:\w+:)?NFSe\b/i.test(xml) ||
      /<!DOCTYPE|<!ENTITY/i.test(xml)) {
    throw Object.assign(new Error('Conteúdo inesperado no XML autorizado da NFS-e.'), {
      statusCode: 502,
      receivedResponse: true
    });
  }
  return xml;
};

// Read-only request to the same HTTPS origin. HTTP Date is a clock reference,
// not proof of the fiscal backend's processing time (recorded separately).
const getSefinClock = async (options = {}) => {
  const request = options.request || httpsRequest;
  const started = Date.now();
  let result;
  try {
    result = await request({ url: endpointUrl(options.config, '/nfse'), method: 'HEAD',
      headers: { 'Cache-Control': 'no-cache' },
      config: { ...options.config, requestTimeoutMs: 5000 } });
  } catch {
    throw Object.assign(new Error('Não foi possível conferir o relógio da SEFIN. Nenhuma DPS foi enviada; tente novamente.'),
      { statusCode: 503, expose: true });
  }
  const date = Date.parse(result.headers?.date);
  const age = Number(result.headers?.age || 0);
  if (result.statusCode >= 500 || (result.statusCode >= 300 && result.statusCode < 400) ||
      !Number.isFinite(date) || !Number.isFinite(age) || age < 0 || age > 0 || Date.now() - started > 10000) {
    throw Object.assign(new Error('Referência de horário da SEFIN ausente ou desatualizada. Nenhuma DPS foi enviada.'),
      { statusCode: 503, expose: true });
  }
  return new Date(date);
};

const postDps = async (signedXml, options = {}) => {
  const config = options.config;
  const request = options.request || httpsRequest;
  const payload = JSON.stringify({
    dpsXmlGZipB64: gzipSync(Buffer.from(signedXml, 'utf8')).toString('base64')
  });
  const requestStartedAt = new Date().toISOString();
  let result;
  try { result = await request({
    url: endpointUrl(config, '/nfse'),
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json'
    },
    body: payload,
    config
  }); } catch (error) {
    error.timing = responseTiming(signedXml, null, null, requestStartedAt, new Date().toISOString());
    throw error;
  }
  const responseReceivedAt = new Date().toISOString();
  let response;
  try { response = parseJsonResponse(result); } catch (error) {
    error.timing = responseTiming(signedXml, result, null, requestStartedAt, responseReceivedAt);
    if (result.statusCode === 408 || result.statusCode >= 500 ||
        (result.statusCode >= 200 && result.statusCode < 300)) error.ambiguousNfseState = true;
    throw error;
  }
  const timing = responseTiming(signedXml, result, response, requestStartedAt, responseReceivedAt);
  if (result.statusCode !== 201 && result.statusCode !== 200) {
    const error = upstreamError(result, response, 'A DPS foi recusada pela NFS-e Nacional.');
    error.timing = timing;
    if (result.statusCode === 408 || result.statusCode >= 500) {
      error.ambiguousNfseState = true;
    }
    throw error;
  }
  try {
    return { ...response, xml: decodeAuthorizedXml(response), timing };
  } catch (error) {
    error.timing = timing;
    error.ambiguousNfseState = true;
    throw error;
  }
};

const getDps = async (dpsId, options = {}) => {
  const config = options.config;
  const request = options.request || httpsRequest;
  const result = await request({
    url: endpointUrl(config, `/dps/${encodeURIComponent(dpsId)}`),
    headers: { Accept: 'application/json' },
    config
  });
  const response = parseJsonResponse(result);
  if (result.statusCode === 404) return null;
  if (result.statusCode < 200 || result.statusCode >= 300) {
    throw upstreamError(result, response, 'Não foi possível consultar a DPS na NFS-e Nacional.');
  }
  return { ...response, xml: decodeAuthorizedXml(response) };
};

module.exports = {
  RESPONSE_MAX_BYTES,
  XML_MAX_BYTES,
  endpointUrl,
  httpsRequest,
  parseJsonResponse,
  responseMessages,
  decodeAuthorizedXml,
  postDps,
  getSefinClock,
  getDps
};
