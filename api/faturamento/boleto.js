const { sessionFromRequest } = require('../../server/faturamento/auth');
const {
  parseJsonBody,
  hasSameOrigin,
  sendJson
} = require('../../server/faturamento/http');
const { generateInvoiceBankSlip, validateTwtItauInvoice } = require('../../server/faturamento/boleto');

module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    sendJson(res, 405, { message: 'Método não permitido.' });
    return;
  }
  if (!sessionFromRequest(req)) {
    sendJson(res, 401, { message: 'Faça login para gerar o boleto.' });
    return;
  }
  if (!hasSameOrigin(req)) {
    sendJson(res, 403, { message: 'Origem da solicitação inválida.' });
    return;
  }

  try {
    const body = await parseJsonBody(req, 1024);
    if (body.action !== undefined && body.action !== 'validate-twt-itau') {
      sendJson(res, 422, { message: 'Ação de boleto inválida.' });
      return;
    }
    const result = body.action === 'validate-twt-itau'
      ? await validateTwtItauInvoice(body.id)
      : await generateInvoiceBankSlip(body.id);
    sendJson(res, result.created ? 201 : 200, {
      ...result,
      ...(result.status === 'ready'
        ? { pdfUrl: `/api/faturamento/boleto-pdf?id=${encodeURIComponent(result.invoiceId)}` }
        : {})
    });
  } catch (error) {
    const statusCode = Number(error.statusCode) || (error.name === 'AbortError' ? 504 : 502);
    if (statusCode >= 500) console.error('[faturamento:boleto]', error);
    else if (statusCode === 422 && Number.isInteger(error.upstreamStatus)) {
      console.warn('[faturamento:boleto]', {
        message: error.message,
        upstreamStatus: error.upstreamStatus,
        ...(Array.isArray(error.validationDetails)
          ? { details: error.validationDetails }
          : {}),
        ...(error.upstreamDiagnostic ? { diagnostic: error.upstreamDiagnostic } : {})
      });
    }
    sendJson(res, statusCode, {
      message: statusCode >= 500
        ? (error.expose ? error.message : 'Não foi possível gerar o boleto no banco configurado.')
        : error.message,
      ...(statusCode === 422 && Array.isArray(error.validationDetails)
        ? { details: error.validationDetails }
        : {}),
      ...(Number.isInteger(error.upstreamStatus)
        ? { upstreamStatus: error.upstreamStatus }
        : {}),
      ...(statusCode === 422 && error.upstreamDiagnostic
        ? { diagnostic: error.upstreamDiagnostic }
        : {})
    });
  }
};
