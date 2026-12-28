const { DOMParser } = require('@xmldom/xmldom');
const { normalizeInvoice } = require('./brudam');
const { requestExactInvoice, fetchCompany } = require('./invoice-pdf');
const { findDoccobForInvoice } = require('./r2-doccob');
const { TWT_ISSUER_CNPJ, isTwtIssuer } = require('./billing-rules');
const { nfseConfig } = require('./nfse-config');
const { buildDpsXml, signDpsXml, dateTimeInZone } = require('./nfse-xml');
const { safeDpsIssuedAt } = require('./nfse-issued-at');
const { postDps, getDps, getSefinClock } = require('./nfse-client');
const { cleanTiming } = require('./nfse-timing');
const { isValidPostalCode } = require('./postal-code');
const store = require('./nfse-store');
const storage = require('./nfse-storage');

const FISCAL_STANDARD = Object.freeze({
  issuerCnpj: TWT_ISSUER_CNPJ,
  municipalityCode: '4314902',
  municipalityName: 'Porto Alegre',
  serviceCode: '150603',
  serviceLabel: 'Coleta e entrega de documentos, bens e valores.',
  nbsCode: '106081000',
  nbsLabel: 'Serviços de coleta e entrega de cargas no transporte multimodal',
  totalTaxPercentage: 5.97,
  issRetention: 'Não retido'
});

const digits = (value) => String(value || '').replace(/\D/g, '');
const firstValue = (object, keys) => {
  for (const key of keys) {
    const value = object?.[key];
    if (value !== undefined && value !== null && String(value).trim() !== '') return value;
  }
  return null;
};
const dateOnly = (value) => String(value || '').match(/^(\d{4}-\d{2}-\d{2})/)?.[1] || '';
const validInvoiceId = (value) => /^\d{1,20}$/.test(String(value || '')) && Number(value) > 0;
const validationError = (message) => Object.assign(new Error(message), { statusCode: 422 });

const invoiceIssuerCnpj = (invoice, doccob) => digits(
  doccob?.invoice?.issuerCnpj ||
  firstValue(invoice, ['cnpj_emitente', 'cnpj_empresa', 'emitente_cnpj']) ||
  invoice?.emitente?.cnpj
);

const clientFromCompany = (company, fallback = {}) => {
  const client = {
    document: digits(firstValue(company, ['cnpj', 'cpf', 'cpf_cnpj', 'documento']) || fallback.document),
    name: String(
      firstValue(company, ['razao', 'razao_social', 'xNome', 'fantasia']) || fallback.name || ''
    ).trim(),
    municipalityCode: digits(firstValue(company, ['codigo_ibge', 'cMun', 'ibge'])),
    zipCode: digits(firstValue(company, ['cep', 'CEP'])),
    street: String(firstValue(company, ['endereco', 'logradouro', 'xLgr']) || '').trim(),
    number: String(firstValue(company, ['numero', 'nro']) || '').trim(),
    complement: String(firstValue(company, ['complemento', 'xCpl']) || '').trim(),
    district: String(firstValue(company, ['bairro', 'xBairro']) || '').trim()
  };
  if (![11, 14].includes(client.document.length)) throw validationError('CPF ou CNPJ do tomador não está completo.');
  if (!client.name) throw validationError('Razão social do tomador não está preenchida.');
  if (!isValidPostalCode(client.zipCode)) {
    throw validationError('O CEP do tomador retornado pela Brudam é inválido ou zerado. Confira o endereço do cadastro vinculado à fatura.');
  }
  if (client.municipalityCode.length !== 7 || client.zipCode.length !== 8 ||
      !client.street || !client.number || !client.district) {
    throw validationError(
      'O cadastro do tomador precisa ter logradouro, número, bairro, CEP e código IBGE do município.'
    );
  }
  return client;
};

const resolveInvoiceNfseData = async (invoiceId, dependencies = {}) => {
  if (!validInvoiceId(invoiceId)) throw validationError('Número da fatura inválido.');
  const requestInvoice = dependencies.requestExactInvoice || requestExactInvoice;
  const findDoccob = dependencies.findDoccobForInvoice || findDoccobForInvoice;
  const getCompany = dependencies.fetchCompany || fetchCompany;
  const { invoice } = await requestInvoice(invoiceId);
  const normalized = normalizeInvoice(invoice);
  const normalizedInvoiceId = String(normalized.id || invoiceId);
  const clientDocument = digits(normalized.clientDocument);
  let doccob = null;
  try {
    doccob = await findDoccob({
      invoiceId: normalizedInvoiceId,
      clientCnpj: clientDocument,
      issuedAt: normalized.issuedAt
    });
  } catch (error) {
    throw Object.assign(new Error('Não foi possível confirmar o emitente da fatura no DOCCOB.'), {
      statusCode: 503,
      expose: true,
      cause: error
    });
  }
  const issuerCnpj = invoiceIssuerCnpj(invoice, doccob);
  if (!isTwtIssuer(issuerCnpj)) {
    throw Object.assign(new Error('A emissão de NFS-e está disponível somente para faturas da TWT.'), {
      statusCode: 403
    });
  }
  if (normalized.status === 2 || String(normalized.statusLabel || '').toLowerCase().startsWith('cancel')) {
    throw validationError('Não é possível emitir NFS-e para uma fatura cancelada.');
  }
  const competence = dateOnly(normalized.issuedAt || doccob?.invoice?.issuedAt);
  if (!competence) throw validationError('A fatura não possui data de emissão válida.');
  const amount = Number(normalized.total ?? doccob?.invoice?.total);
  if (!Number.isFinite(amount) || amount <= 0) throw validationError('A fatura não possui valor total válido.');
  if (![11, 14].includes(clientDocument.length)) throw validationError('CPF ou CNPJ do tomador não está completo.');
  const company = await getCompany(clientDocument, { clientId: normalized.clientId });
  if (!company) throw validationError('Cadastro do tomador não encontrado na Brudam.');
  const client = clientFromCompany(company, {
    document: clientDocument,
    name: normalized.client
  });
  if (client.document !== clientDocument) throw validationError('O CPF ou CNPJ do tomador não corresponde à fatura.');
  return {
    invoice: {
      id: normalizedInvoiceId,
      competence,
      amount: Number(amount.toFixed(2)),
      description: `SERVICOS DE DISTRIBUICAO CONF FAT ${normalizedInvoiceId}`
    },
    client,
    issuerCnpj,
    fiscal: FISCAL_STANDARD
  };
};

const publicPreview = (data, record = null) => ({
  invoiceId: data.invoice.id,
  competence: data.invoice.competence,
  amount: data.invoice.amount,
  description: data.invoice.description,
  client: {
    name: data.client.name,
    document: data.client.document,
    municipalityCode: data.client.municipalityCode
  },
  service: {
    code: FISCAL_STANDARD.serviceCode,
    label: FISCAL_STANDARD.serviceLabel,
    nbsCode: FISCAL_STANDARD.nbsCode,
    nbsLabel: FISCAL_STANDARD.nbsLabel,
    municipalityCode: FISCAL_STANDARD.municipalityCode,
    municipalityName: FISCAL_STANDARD.municipalityName,
    issRetention: FISCAL_STANDARD.issRetention,
    totalTaxPercentage: FISCAL_STANDARD.totalTaxPercentage
  },
  status: record?.state || 'not_issued',
  accessKey: record?.accessKey || '',
  nfseNumber: record?.nfseNumber || '',
  issuedAt: record?.processedAt || '',
  message: record?.lastError || '',
  ...(record?.timing ? { timing: cleanTiming(record.timing) } : {}),
  ...(Number.isInteger(record?.upstreamStatus) ? { upstreamStatus: record.upstreamStatus } : {}),
  ...(Array.isArray(record?.upstreamMessages) ? { details: record.upstreamMessages } : {})
});

const previewInvoiceNfse = async (invoiceId, dependencies = {}) => {
  const data = await resolveInvoiceNfseData(invoiceId, dependencies);
  const config = dependencies.config || nfseConfig(process.env, { requireCertificate: false });
  const getRecord = dependencies.getNfseRecord || store.getNfseRecord;
  const record = await getRecord(data.invoice.id, config.environment);
  return {
    ...publicPreview(data, record),
    environment: config.environment,
    certificateMode: config.certificateMode
  };
};

const textFromElement = (document, name) => {
  const nodes = Array.from(document.getElementsByTagName('*'));
  const node = nodes.find((item) => item.localName === name);
  return node ? String(node.textContent || '').trim() : '';
};

const metadataFromAuthorizedXml = (xml, fallback = {}) => {
  const document = new DOMParser().parseFromString(xml, 'application/xml');
  const root = document.documentElement;
  const info = Array.from(document.getElementsByTagName('*'))
    .find((item) => item.localName === 'infNFSe');
  const identifier = String(info?.getAttribute?.('Id') || '');
  const accessKey = digits(fallback.accessKey || identifier.replace(/^NFS/i, ''));
  if (root?.localName !== 'NFSe' || accessKey.length !== 50) {
    throw Object.assign(new Error('A NFS-e autorizada não contém uma chave de acesso válida.'), {
      statusCode: 502,
      receivedResponse: true
    });
  }
  return {
    accessKey,
    nfseNumber: textFromElement(document, 'nNFSe'),
    processedAt: textFromElement(document, 'dhProc') || new Date().toISOString(),
    dpsNumber: textFromElement(document, 'nDPS'),
    dpsSeries: textFromElement(document, 'serie'),
    environmentType: textFromElement(document, 'tpAmb')
  };
};

const publicResult = (record, created = false, certificateMode = '') => ({
  invoiceId: record.invoiceId,
  status: record.state,
  created,
  accessKey: record.accessKey || '',
  nfseNumber: record.nfseNumber || '',
  competence: record.competence,
  amount: record.amount,
  environment: record.environment || '',
  certificateMode: certificateMode || record.certificateMode || '',
  message: record.lastError || '',
  ...(record.timing ? { timing: cleanTiming(record.timing) } : {}),
  ...(Number.isInteger(record.upstreamStatus) ? { upstreamStatus: record.upstreamStatus } : {}),
  ...(Array.isArray(record.upstreamMessages) ? { details: record.upstreamMessages } : {}),
  pdfUrl: record.state === 'issued'
    ? `/api/faturamento/nfse-pdf?id=${encodeURIComponent(record.invoiceId)}`
    : '',
  xmlUrl: record.state === 'issued'
    ? `/api/faturamento/nfse-xml?id=${encodeURIComponent(record.invoiceId)}`
    : ''
});

const getInvoiceNfseStatus = async (invoiceId, dependencies = {}) => {
  if (!validInvoiceId(invoiceId)) throw validationError('Número da fatura inválido.');
  const config = dependencies.config || nfseConfig(process.env, { requireCertificate: false });
  const getRecord = dependencies.getNfseRecord || store.getNfseRecord;
  const record = await getRecord(String(invoiceId), config.environment);
  return record
    ? publicResult(record, false, config.certificateMode)
    : {
        invoiceId: String(invoiceId),
        status: 'not_issued',
        created: false,
        environment: config.environment,
        certificateMode: config.certificateMode
      };
};

const finalizeAuthorizedDocument = async ({ record, response, xml }, dependencies = {}) => {
  const saveXml = dependencies.saveNfseXml || storage.saveNfseXml;
  const saveRecord = dependencies.saveNfseRecord || store.saveNfseRecord;
  const metadata = metadataFromAuthorizedXml(xml, { accessKey: response?.chaveAcesso });
  const authorizedEnvironment = metadata.environmentType === '1'
    ? 'production'
    : metadata.environmentType === '2' ? 'homologation' : '';
  const expectedEnvironment = record.environment || authorizedEnvironment;
  if (!authorizedEnvironment || authorizedEnvironment !== expectedEnvironment) {
    throw Object.assign(new Error(
      'O XML autorizado pertence a um ambiente diferente da emissão solicitada.'
    ), {
      statusCode: 502,
      receivedResponse: true
    });
  }
  const environmentRecord = { ...record, environment: expectedEnvironment };
  try {
    const xmlObjectKey = await saveXml({
      invoiceId: environmentRecord.invoiceId,
      accessKey: metadata.accessKey,
      processedAt: metadata.processedAt,
      environment: expectedEnvironment,
      xml
    });
    const issuedRecord = {
      ...environmentRecord,
      ...metadata,
      state: 'issued',
      xmlObjectKey,
      alerts: Array.isArray(response?.alertas) ? response.alertas.slice(0, 20) : [],
      issuedAt: new Date().toISOString()
    };
    delete issuedRecord.authorizedXmlBase64;
    await saveRecord(environmentRecord.invoiceId, issuedRecord);
    return issuedRecord;
  } catch (error) {
    const reviewRecord = {
      ...environmentRecord,
      ...metadata,
      state: 'review',
      authorizedXmlBase64: Buffer.from(xml, 'utf8').toString('base64'),
      reviewReason: 'storage',
      reviewedAt: new Date().toISOString()
    };
    try {
      await saveRecord(environmentRecord.invoiceId, reviewRecord);
    } catch { /* mantém o registro anterior */ }
    throw Object.assign(new Error('A NFS-e foi autorizada, mas o XML precisa ser armazenado antes da liberação.'), {
      statusCode: 503,
      expose: true,
      cause: error
    });
  }
};

const recoverExisting = async (record, config, dependencies = {}) => {
  if (record.state === 'issued') return record;
  if (record.authorizedXmlBase64) {
    return finalizeAuthorizedDocument({
      record,
      response: { chaveAcesso: record.accessKey },
      xml: Buffer.from(record.authorizedXmlBase64, 'base64').toString('utf8')
    }, dependencies);
  }
  if (!record.dpsId) return null;
  const queryDps = dependencies.getDps || getDps;
  const recovered = await queryDps(record.dpsId, { config });
  if (!recovered) return null;
  return finalizeAuthorizedDocument({ record, response: recovered, xml: recovered.xml }, dependencies);
};

const generationConflict = () => Object.assign(new Error(
  'Existe uma emissão em conferência para esta fatura. O sistema não criará outra DPS para evitar nota duplicada.'
), { statusCode: 409 });

const unsignedDpsFromRecord = (record) => {
  const encoded = String(record?.unsignedDpsBase64 || '').replace(/\s/g, '');
  if (!encoded || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return '';
  const xml = Buffer.from(encoded, 'base64').toString('utf8').replace(/^\uFEFF/, '').trim();
  if (!/^<\?xml[^>]*>\s*<(?:\w+:)?DPS\b|^<(?:\w+:)?DPS\b/i.test(xml) ||
      /<!DOCTYPE|<!ENTITY|<(?:\w+:)?Signature\b/i.test(xml)) return '';
  return xml;
};

const issueInvoiceNfse = async (invoiceId, dependencies = {}) => {
  if (!validInvoiceId(invoiceId)) throw validationError('Número da fatura inválido.');
  const config = dependencies.config || nfseConfig();
  const getRecord = dependencies.getNfseRecord || store.getNfseRecord;
  const claim = dependencies.claimNfse || store.claimNfse;
  const saveRecord = dependencies.saveNfseRecord || store.saveNfseRecord;
  const release = dependencies.releaseNfseClaim || store.releaseNfseClaim;
  const reserveNumber = dependencies.reserveDpsNumber || store.reserveDpsNumber;
  const enqueueJob = dependencies.enqueueNfseJob || store.enqueueNfseJob;
  const claimQueuedForA1 = dependencies.claimQueuedNfseForA1 || store.claimQueuedNfseForA1;
  const discardRecovery = dependencies.discardStaleNfseRecovery || store.discardStaleNfseRecovery;
  const submitDps = dependencies.postDps || postDps;
  const certificateMode = config.certificateMode || 'a1';
  const saveRejected = async (record, error) => {
    // Somente rejeições confirmadas. Timeouts e respostas incertas continuam
    // em revisão e nunca são liberados para outra emissão automaticamente.
    const failedRecord = {
      ...record,
      state: 'failed',
      failureReason: 'rejected',
      finishedAt: new Date().toISOString(),
      lastError: String(error.message || 'A DPS não foi autorizada.').slice(0, 1500),
      timing: cleanTiming({ ...record.timing, ...error.timing }),
      ...(Number.isInteger(error.upstreamStatus) ? { upstreamStatus: error.upstreamStatus } : {}),
      upstreamMessages: (Array.isArray(error.upstreamMessages) ? error.upstreamMessages : [])
        .filter(message => typeof message === 'string').slice(0, 20).map(message => message.slice(0, 500))
    };
    try { await saveRecord(record.invoiceId, failedRecord); } catch { /* mantém registro anterior */ }
  };
  const data = await resolveInvoiceNfseData(invoiceId, dependencies);
  const existing = await getRecord(data.invoice.id, config.environment);
  if (existing?.state === 'issued') return publicResult(existing, false, certificateMode);
  if (certificateMode === 'agent' &&
      existing && ['queued', 'agent_processing'].includes(existing.state)) {
    return publicResult(existing, false, certificateMode);
  }
  if (certificateMode === 'agent' && existing?.state === 'review') {
    if (existing.authorizedXmlBase64) {
      const recovered = await recoverExisting(existing, config, dependencies);
      if (recovered) return publicResult(recovered, false, certificateMode);
    }
    const recoveryRecord = {
      ...existing,
      state: 'queued',
      jobAction: 'recover',
      queuedAt: new Date().toISOString()
    };
    await saveRecord(data.invoice.id, recoveryRecord);
    await enqueueJob(recoveryRecord);
    return publicResult(recoveryRecord, false, certificateMode);
  }
  if (certificateMode === 'a1' &&
      existing && ['queued', 'agent_processing'].includes(existing.state)) {
    const unsignedXml = existing.jobAction === 'recover' ? '' : unsignedDpsFromRecord(existing);
    if (existing.state === 'agent_processing' || !unsignedXml) {
      const recovered = await recoverExisting(existing, config, dependencies);
      if (recovered) return publicResult(recovered, false, certificateMode);
    }
    if (!unsignedXml) {
      if (!existing.dpsId) throw generationConflict();
      const discarded = await discardRecovery({
        invoiceId: data.invoice.id,
        environment: config.environment,
        dpsId: existing.dpsId,
        now: Date.now()
      });
      if (!discarded) throw generationConflict();
    } else {
      const signedXml = signDpsXml(unsignedXml, config);
      const processingRecord = await claimQueuedForA1({
        invoiceId: data.invoice.id,
        environment: config.environment,
        now: Date.now()
      });
      if (!processingRecord) throw generationConflict();
      try {
        const response = await submitDps(signedXml, { config });
        const issued = await finalizeAuthorizedDocument({
          record: { ...processingRecord, timing: cleanTiming({ ...processingRecord.timing, ...response.timing }) },
          response,
          xml: response.xml
        }, dependencies);
        return publicResult(issued, true, certificateMode);
      } catch (error) {
        if (error.ambiguousNfseState) {
          const reviewRecord = {
            ...processingRecord,
            timing: cleanTiming({ ...processingRecord.timing, ...error.timing }),
            state: 'review',
            reviewReason: 'upstream',
            reviewedAt: new Date().toISOString()
          };
          try { await saveRecord(data.invoice.id, reviewRecord); } catch { /* mantém processing */ }
        } else if (error.receivedResponse === true) {
          await saveRejected(processingRecord, error);
        }
        throw error;
      }
    }
  }
  if (existing && ['processing', 'review'].includes(existing.state)) {
    const recovered = await recoverExisting(existing, config, dependencies);
    if (recovered) return publicResult(recovered, false, certificateMode);
    throw generationConflict();
  }
  // Check only after recovering/reusing existing documents, before any new claim/number.
  const sefinTime = certificateMode === 'a1'
    ? await (dependencies.getSefinClock || getSefinClock)({ config })
    : undefined;
  const issuedAt = safeDpsIssuedAt(data.invoice.competence, dependencies.now ?? new Date(), sefinTime);
  if (existing?.state === 'failed') {
    await release(data.invoice.id, config.environment);
  }

  const claimRecord = {
    state: 'claimed',
    invoiceId: data.invoice.id,
    environment: config.environment,
    certificateMode,
    issuerCnpj: data.issuerCnpj,
    competence: data.invoice.competence,
    amount: data.invoice.amount,
    claimedAt: new Date().toISOString()
  };
  const claimed = await claim(data.invoice.id, claimRecord);
  if (!claimed) {
    const concurrent = await getRecord(data.invoice.id, config.environment);
    if (concurrent?.state === 'issued') return publicResult(concurrent, false, certificateMode);
    throw generationConflict();
  }

  let processingRecord = claimRecord;
  try {
    const dpsNumber = await reserveNumber({
      environment: config.environment,
      issuerCnpj: data.issuerCnpj,
      series: config.series,
      initialNumber: config.initialNumber
    });
    const fiscal = {
      ...FISCAL_STANDARD,
      environmentType: config.environmentType,
      series: config.series,
      applicationVersion: config.applicationVersion,
      providerPhone: config.providerPhone,
      providerEmail: config.providerEmail
    };
    const built = buildDpsXml({
      fiscal,
      client: data.client,
      invoice: data.invoice,
      dpsNumber,
      issuedAt
    });
    if (certificateMode === 'agent') {
      processingRecord = {
        ...claimRecord,
        state: 'queued',
        jobAction: 'issue',
        dpsId: built.dpsId,
        dpsNumber,
        dpsSeries: config.series,
        environment: config.environment,
        unsignedDpsBase64: Buffer.from(built.xml, 'utf8').toString('base64'),
        queuedAt: new Date().toISOString()
      };
      await saveRecord(data.invoice.id, processingRecord);
      await enqueueJob(processingRecord);
      return publicResult(processingRecord, true, certificateMode);
    }
    const signedXml = signDpsXml(built.xml, config);
    processingRecord = {
      ...claimRecord,
      state: 'processing',
      dpsId: built.dpsId,
      dpsNumber,
      dpsSeries: config.series,
      environment: config.environment,
      timing: cleanTiming({ dpsIssuedAt: dateTimeInZone(issuedAt),
        sefinHttpDate: sefinTime?.toISOString() }),
      startedAt: new Date().toISOString()
    };
    await saveRecord(data.invoice.id, processingRecord);
    const response = await submitDps(signedXml, { config });
    processingRecord.timing = cleanTiming({ ...processingRecord.timing, ...response.timing });
    const issued = await finalizeAuthorizedDocument({
      record: processingRecord,
      response,
      xml: response.xml
    }, dependencies);
    return publicResult(issued, true, certificateMode);
  } catch (error) {
    if (error.ambiguousNfseState) {
      const reviewRecord = {
        ...processingRecord,
        timing: cleanTiming({ ...processingRecord.timing, ...error.timing }),
        state: 'review',
        reviewReason: 'upstream',
        reviewedAt: new Date().toISOString()
      };
      try { await saveRecord(data.invoice.id, reviewRecord); } catch { /* mantém processing */ }
    } else if (error.receivedResponse === true) {
      await saveRejected(processingRecord, error);
    } else if (['claimed', 'queued'].includes(processingRecord.state)) {
      try {
        await release(data.invoice.id, config.environment);
      } catch { /* o lock original expira */ }
    }
    throw error;
  }
};

const getIssuedNfseXml = async (invoiceId, dependencies = {}) => {
  if (!validInvoiceId(invoiceId)) throw validationError('Número da fatura inválido.');
  const config = dependencies.config || nfseConfig(process.env, { requireCertificate: false });
  const getRecord = dependencies.getNfseRecord || store.getNfseRecord;
  const getXml = dependencies.getNfseXml || storage.getNfseXml;
  const record = await getRecord(String(invoiceId), config.environment);
  if (!record || record.state !== 'issued') {
    throw Object.assign(new Error('Nenhuma NFS-e foi emitida para esta fatura.'), { statusCode: 404 });
  }
  return { record, xml: await getXml(record) };
};

module.exports = {
  FISCAL_STANDARD,
  invoiceIssuerCnpj,
  clientFromCompany,
  resolveInvoiceNfseData,
  publicPreview,
  previewInvoiceNfse,
  metadataFromAuthorizedXml,
  publicResult,
  finalizeAuthorizedDocument,
  recoverExisting,
  getInvoiceNfseStatus,
  issueInvoiceNfse,
  getIssuedNfseXml
};
