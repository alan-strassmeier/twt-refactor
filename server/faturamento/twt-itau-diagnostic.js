const { TWT_ISSUER_CNPJ } = require('./billing-rules');
const { itauBoletoConfigForIssuer, requestAccessToken, authenticatedRequest } = require('./itau');
const { diagnoseItauQuery, diagnoseItauDetailQuery, saoPauloDate, configuredPositiveInteger } = require('./bank-query-diagnostic');
const bankSlipStore = require('./boleto-store');

const safeFailure = (error) => {
  const status = Number(error?.upstreamStatus);
  const reason = status === 401 ? 'unauthorized' : status === 403 ? 'forbidden'
    : status === 404 ? 'not_found' : status === 429 ? 'rate_limited' : 'request_failed';
  return {
    ok: false, reason,
    ...(Number.isInteger(status) && status >= 100 && status <= 599 ? { upstreamStatus: status } : {}),
    message: {
      unauthorized: 'O Itaú recusou a autenticação da TWT.',
      forbidden: 'A credencial da TWT não foi autorizada para esta consulta.',
      not_found: 'O recurso consultado não foi encontrado.',
      rate_limited: 'O Itaú limitou as consultas; tente novamente mais tarde.',
      request_failed: 'O teste não foi concluído. Verifique certificado, conectividade e acesso ao produto.'
    }[reason]
  };
};

// Etapas independentes mantêm cada teste dentro do tempo da função serverless.
// Nunca retorna token, certificado, chave, saldo, pagador ou resposta bruta do banco.
const diagnoseTwtItau = async ({ step = 'authentication', invoiceId = '' } = {}, dependencies = {}) => {
  if (!['authentication', 'list', 'cash-list', 'detail'].includes(step)) {
    throw Object.assign(new Error('Etapa inválida. Use authentication, list, cash-list ou detail.'), { statusCode: 422 });
  }
  const env = dependencies.env || process.env;
  const now = dependencies.now || new Date();
  const base = { readOnly: true, company: 'TWT', bank: 'itau', step, checkedAt: now.toISOString() };
  let config;
  try {
    config = (dependencies.getConfig || itauBoletoConfigForIssuer)(TWT_ISSUER_CNPJ, env);
  } catch {
    return { ...base, ok: false, reason: 'invalid_configuration',
      message: 'Configuração Itaú da TWT incompleta ou inválida. Confira as variáveis ITAU_TWT_* deste ambiente.' };
  }
  const configuration = {
    stage: config.stage,
    enabled: ['1', 'true', 'yes', 'sim'].includes(String(env.ITAU_TWT_ENABLED || '').trim().toLowerCase()),
    brudamAccountConfigured: configuredPositiveInteger(env.BRUDAM_TWT_ITAU_BANK_ACCOUNT_ID)
  };
  try {
    if (step === 'authentication') {
      await (dependencies.requestAccessToken || requestAccessToken)(config);
      return { ...base, configuration, ok: true,
        message: 'Autenticação OAuth/mTLS da TWT aceita. Isso não confirma autorização para emitir boletos.' };
    }
    if (step === 'list') {
      // Mesmo diagnóstico e mesma função de listagem da DSL, com perfil TWT.
      const result = await diagnoseItauQuery(saoPauloDate(now), {
        itauConfig: config,
        ...(dependencies.queryItauBankSlips ? { queryItauBankSlips: dependencies.queryItauBankSlips } : {})
      });
      return { ...base, configuration, ok: result.ok, operation: result.operation,
        records: result.records, queriedDate: result.queriedDate,
        message: 'Consulta v1 da TWT aceita, usando o mesmo fluxo da DSL. Nenhum boleto emitido.' };
    }
    if (step === 'cash-list') {
      const params = new URLSearchParams({ id_beneficiario: config.beneficiaryId,
        codigo_carteira: config.wallet, data_inclusao: saoPauloDate(now), view: 'basic' });
      const result = await (dependencies.request || authenticatedRequest)({
        method: 'GET', path: `boletos?${params}`, config, apiBaseUrl: config.apiBaseUrl
      });
      if (result.statusCode === 204) return { ...base, configuration, ok: true, upstreamStatus: 204, records: 0 };
      if (result.statusCode !== 200) {
        return { ...base, configuration, ...safeFailure({ upstreamStatus: result.statusCode }) };
      }
      let payload;
      try { payload = JSON.parse(result.body.toString('utf8')); } catch { /* Não exponha a resposta. */ }
      if (!Array.isArray(payload?.data)) return { ...base, configuration, ok: false, reason: 'unexpected_response',
        upstreamStatus: 200, message: 'O Itaú respondeu HTTP 200, mas a lista não está no formato esperado.' };
      return { ...base, configuration, ok: true, upstreamStatus: 200,
        records: payload.data.length, queriedDate: saoPauloDate(now),
        message: 'Consulta Cash Management da TWT aceita. Contagem somente da página recebida; sem emissão.' };
    }
    const belongsToTwt = (record) => record && String(record.issuerCnpj || '').replace(/\D/g, '') === TWT_ISSUER_CNPJ;
    const result = await diagnoseItauDetailQuery({ invoiceId }, {
      itauConfig: config,
      ...(dependencies.queryItauBankSlipDetail ? { queryItauBankSlipDetail: dependencies.queryItauBankSlipDetail } : {}),
      getBankSlipRecord: async (id) => {
        const record = await (dependencies.getBankSlipRecord || bankSlipStore.getBankSlipRecord)(id);
        return belongsToTwt(record) ? record : null;
      },
      listBankSlipRecords: async () => (await (dependencies.listBankSlipRecords || bankSlipStore.listBankSlipRecords)())
        .filter(belongsToTwt)
    });
    return { ...base, configuration, ok: result.ok === true,
      ...(result.reason ? { reason: result.reason } : {}),
      ...(Number.isInteger(result.upstreamStatus) ? { upstreamStatus: result.upstreamStatus } : {}),
      ...(Number.isInteger(result.records) ? { records: result.records } : {}),
      message: result.ok ? 'Consulta de detalhe da TWT aceita. Nenhuma liquidação executada.' : result.message };
  } catch (error) {
    return { ...base, configuration, ...safeFailure(error) };
  }
};

module.exports = { diagnoseTwtItau };
