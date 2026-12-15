// Allowlisted timing metadata only: never persist the request/response bodies here.
const instantText = value => typeof value === 'string' && value.length <= 40 &&
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,7})?(?:Z|[+-]\d{2}:\d{2})$/.test(value) &&
  Number.isFinite(Date.parse(value)) ? value : '';

const cleanTiming = value => {
  const result = {};
  for (const field of ['dpsIssuedAt', 'processingAt', 'sefinHttpDate', 'requestStartedAt', 'responseReceivedAt']) {
    const text = instantText(value?.[field]);
    if (text) result[field] = text;
  }
  if (result.dpsIssuedAt && result.processingAt) {
    result.emissionAheadOfProcessingMs = Date.parse(result.dpsIssuedAt) - Date.parse(result.processingAt);
  }
  return result;
};

const responseTiming = (signedXml, result, payload, requestStartedAt, responseReceivedAt) => {
  const processingAt = Object.entries(payload || {})
    .find(([key]) => ['datahoraprocessamento', 'dhproc'].includes(key.toLowerCase()))?.[1];
  const date = Date.parse(result?.headers?.date);
  return cleanTiming({
    dpsIssuedAt: String(signedXml).match(/<(?:\w+:)?dhEmi>([^<]+)<\/(?:\w+:)?dhEmi>/)?.[1],
    processingAt,
    sefinHttpDate: Number.isFinite(date) ? new Date(date).toISOString() : '',
    requestStartedAt,
    responseReceivedAt
  });
};

module.exports = { cleanTiming, responseTiming };
