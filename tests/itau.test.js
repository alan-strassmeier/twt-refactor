const test = require('node:test');
const assert = require('node:assert/strict');

const {
  TOKEN_URL,
  API_BASE_URL,
  QUERY_API_BASE_URL,
  DETAIL_API_BASE_URL,
  itauConfig,
  itauBoletoConfig,
  itauBoletoConfigForIssuer,
  requestAccessToken,
  authenticatedRequest,
  itauAmount,
  normalizeItauBankSlip,
  createItauBankSlip,
  queryItauBankSlips,
  queryItauBankSlipDetail,
  resetTokenCache
} = require('../server/faturamento/itau');

const certificate = '-----BEGIN CERTIFICATE-----\nCERTIFICADO\n-----END CERTIFICATE-----\n';
const privateKey = '-----BEGIN PRIVATE KEY-----\nCHAVE\n-----END PRIVATE KEY-----\n';

const encoded = (value) => Buffer.from(value).toString('base64');

const configEnvironment = () => ({
  ITAU_CLIENT_ID: 'cliente-id',
  ITAU_CLIENT_SECRET: 'cliente-secret',
  ITAU_MTLS_CERT_BASE64: encoded(certificate),
  ITAU_MTLS_KEY_BASE64: encoded(privateKey),
  ITAU_BENEFICIARY_ID: '150000052061',
  ITAU_BOLETO_WALLET: '109'
});

test('configura os endpoints produtivos e os arquivos mTLS do Itaú', () => {
  const config = itauConfig(configEnvironment());
  assert.equal(config.tokenUrl, TOKEN_URL);
  assert.equal(config.apiBaseUrl, API_BASE_URL);
  assert.equal(config.queryApiBaseUrl, QUERY_API_BASE_URL);
  assert.equal(config.detailApiBaseUrl, DETAIL_API_BASE_URL);
  assert.equal(config.apiKey, 'cliente-id');
  assert.equal(config.cert.toString(), certificate);
  assert.equal(config.key.toString(), privateKey);
});

test('mantém emissão Itaú em validação até a ativação explícita', () => {
  const validation = itauBoletoConfig(configEnvironment());
  const production = itauBoletoConfig({
    ...configEnvironment(),
    ITAU_BOLETO_STAGE: 'efetivacao',
    ITAU_BOLETO_SKIP_PRECHECK: 'true'
  });
  assert.equal(validation.stage, 'validacao');
  assert.equal(validation.beneficiaryId, '150000052061');
  assert.equal(validation.wallet, '109');
  assert.equal(production.stage, 'efetivacao');
  assert.equal(validation.skipPrecheck, false);
  assert.equal(production.skipPrecheck, true);
  assert.throws(
    () => itauBoletoConfig({ ...configEnvironment(), ITAU_BENEFICIARY_ID: '123' }),
    /totalizando 12 dígitos/
  );
});

test('separa credenciais e beneficiário Itaú da TWT e da DSL', () => {
  const env = {
    ...configEnvironment(),
    ITAU_TWT_CLIENT_ID: 'twt-id',
    ITAU_TWT_CLIENT_SECRET: 'twt-secret',
    ITAU_TWT_MTLS_CERT_BASE64: encoded(certificate),
    ITAU_TWT_MTLS_KEY_BASE64: encoded(privateKey),
    ITAU_TWT_BENEFICIARY_ID: '060200016662',
    ITAU_TWT_BOLETO_WALLET: '157'
  };
  const twt = itauBoletoConfigForIssuer('09123137000108', env);
  const dsl = itauBoletoConfigForIssuer('97434690000129', env);
  assert.equal(twt.clientId, 'twt-id');
  assert.equal(twt.beneficiaryId, '060200016662');
  assert.equal(twt.beneficiaryTaxId, '09123137000108');
  assert.equal(twt.wallet, '157');
  assert.equal(twt.stage, 'validacao');
  assert.equal(dsl.clientId, 'cliente-id');
  assert.equal(dsl.beneficiaryId, '150000052061');
  assert.throws(() => itauBoletoConfigForIssuer('09123137000108', configEnvironment()),
    /Credenciais da API Itaú não configuradas/);
});

test('recusa certificado ou chave que não contenham PEM válido', () => {
  assert.throws(
    () => itauConfig({
      ...configEnvironment(),
      ITAU_MTLS_CERT_BASE64: encoded('nao-e-certificado')
    }),
    /Certificado mTLS do Itaú inválido/
  );
  assert.throws(
    () => itauConfig({
      ...configEnvironment(),
      ITAU_MTLS_KEY_BASE64: encoded('nao-e-chave')
    }),
    /Chave privada mTLS do Itaú inválido/
  );
});

test('obtém access token do Itaú com client_credentials e mTLS', async () => {
  resetTokenCache();
  const config = itauConfig(configEnvironment());
  const result = await requestAccessToken(config, async (request) => {
    assert.equal(request.url, 'https://sts.itau.com.br/api/oauth/token');
    assert.equal(request.method, 'POST');
    assert.equal(request.config.cert.toString(), certificate);
    assert.equal(request.config.key.toString(), privateKey);
    const body = new URLSearchParams(request.body);
    assert.equal(body.get('grant_type'), 'client_credentials');
    assert.equal(body.get('client_id'), 'cliente-id');
    assert.equal(body.get('client_secret'), 'cliente-secret');
    assert.match(request.headers['x-itau-correlationID'], /^[0-9a-f-]{36}$/);
    assert.match(request.headers['x-itau-flowID'], /^[0-9a-f-]{36}$/);
    return {
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(JSON.stringify({
        access_token: 'token-produtivo',
        expires_in: 300,
        token_type: 'Bearer'
      }))
    };
  });

  assert.deepEqual(result, { token: 'token-produtivo', expiresIn: 300 });
});

test('envia token, api key e identificadores de rastreio nas chamadas Itaú', async () => {
  resetTokenCache();
  const config = itauConfig(configEnvironment());
  const requests = [];
  const request = async (options) => {
    requests.push(options);
    if (options.url === TOKEN_URL) {
      return {
        statusCode: 200,
        headers: {},
        body: Buffer.from(JSON.stringify({ access_token: 'token-produtivo', expires_in: 300 }))
      };
    }
    return { statusCode: 200, headers: {}, body: Buffer.from('{}') };
  };

  const response = await authenticatedRequest({
    path: 'exemplo',
    config,
    request
  });

  assert.equal(response.statusCode, 200);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].url, 'https://api.gateway.itau.com.br/cash_management/v2/exemplo');
  assert.equal(requests[1].headers.Authorization, 'Bearer token-produtivo');
  assert.equal(requests[1].headers['x-itau-apikey'], 'cliente-id');
  assert.match(requests[1].headers['x-itau-correlationID'], /^[0-9a-f-]{36}$/);
  assert.match(requests[1].headers['x-itau-flowID'], /^[0-9a-f-]{36}$/);
});

test('consulta detalhe v2 por GET com os parâmetros e cabeçalhos exigidos', async () => {
  resetTokenCache();
  const config = itauBoletoConfig(configEnvironment());
  const requests = [];
  const request = async (options) => {
    requests.push(options);
    return options.url === TOKEN_URL
      ? { statusCode: 200, headers: {}, body: Buffer.from(JSON.stringify({
        access_token: 'token-produtivo', expires_in: 300
      })) }
      : { statusCode: 200, headers: {}, body: Buffer.from(JSON.stringify({
        data: [{ dado_boleto: { pagamentos_cobranca: [] } }]
      })) };
  };
  const result = await queryItauBankSlipDetail({ ourNumber: '00017244' }, { config, request });
  assert.equal(result.upstreamStatus, 200);
  assert.equal(result.data.length, 1);
  assert.equal(requests.length, 2);
  const url = new URL(requests[1].url);
  assert.equal(url.origin + url.pathname, `${DETAIL_API_BASE_URL}/boletos`);
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    id_beneficiario: '150000052061',
    codigo_carteira: '109',
    nosso_numero: '00017244',
    view: 'specific'
  });
  assert.equal(requests[1].method, 'GET');
  assert.equal(requests[1].body, null);
  assert.equal(requests[1].headers.Authorization, 'Bearer token-produtivo');
  assert.equal(requests[1].headers['x-itau-apikey'], config.apiKey);
  assert.equal(requests[1].headers.auth, config.apiKey);
  await assert.rejects(queryItauBankSlipDetail({ ourNumber: '123456789' }, { config }),
    /Identificadores do boleto Itaú inválidos/);
});

test('normaliza a resposta oficial de emissão, inclusive valores sem separador decimal', () => {
  const bankSlip = normalizeItauBankSlip({
    data: {
      id_boleto: 'b1ff5cc0-8a9c-497e-b983-738904c23386',
      etapa_processo_boleto: 'efetivacao',
      beneficiario: { id_beneficiario: '150000052061' },
      dado_boleto: {
        codigo_carteira: '109',
        pagamentos_cobranca: [{
          data_inclusao_pagamento: '2026-09-18',
          valor_pago_total_cobranca: '00000000000120450',
          descricao_canal_pagamento: 'INTERNET',
          descricao_meio_pagamento: 'PIX'
        }],
        dados_individuais_boleto: [{
          situacao_geral_boleto: 'Pago',
          numero_nosso_numero: '00011532',
          texto_seu_numero: 'FAT11532',
          data_vencimento: '2026-09-20',
          valor_titulo: '00000000000119900',
          numero_linha_digitavel: '34191234567890123456789012345678901234567890123',
          codigo_barras: '34191234567890123456789012345678901234567890'
        }]
      }
    }
  });
  assert.equal(bankSlip.registered, true);
  assert.equal(bankSlip.amount, 1199);
  assert.equal(bankSlip.ourNumber, '00011532');
  assert.equal(bankSlip.generalStatus, 'Pago');
  assert.equal(bankSlip.paidAt, '2026-09-18');
  assert.equal(bankSlip.paidAmount, 1204.5);
  assert.deepEqual(bankSlip.payments[0], {
    paidAt: '2026-09-18',
    amount: 1204.5,
    channel: 'INTERNET',
    method: 'PIX'
  });
  assert.equal(itauAmount('180.00'), 180);
});

test('emite boleto pelo endpoint oficial usando OAuth2 e mTLS', async () => {
  resetTokenCache();
  const config = itauBoletoConfig({
    ...configEnvironment(),
    ITAU_BOLETO_STAGE: 'efetivacao'
  });
  const requests = [];
  const request = async (options) => {
    requests.push(options);
    if (options.url === TOKEN_URL) {
      return {
        statusCode: 200,
        headers: {},
        body: Buffer.from(JSON.stringify({ access_token: 'token-itau', expires_in: 300 }))
      };
    }
    return {
      statusCode: 200,
      headers: {},
      body: Buffer.from(JSON.stringify({
        data: {
          id_boleto: 'boleto-id',
          etapa_processo_boleto: 'efetivacao',
          beneficiario: { id_beneficiario: '150000052061' },
          dado_boleto: {
            codigo_carteira: '109',
            dados_individuais_boleto: [{
              numero_nosso_numero: '00011532',
              data_vencimento: '2026-09-20',
              valor_titulo: '501.87',
              numero_linha_digitavel: '34191234567890123456789012345678901234567890123',
              codigo_barras: '34191234567890123456789012345678901234567890'
            }]
          }
        }
      }))
    };
  };
  const result = await createItauBankSlip({
    etapa_processo_boleto: 'efetivacao',
    beneficiario: { id_beneficiario: '150000052061' },
    dado_boleto: { dados_individuais_boleto: [{ valor_titulo: '501.87' }] }
  }, { config, request });

  assert.equal(requests[1].url, 'https://api.gateway.itau.com.br/cash_management/v2/boletos');
  assert.equal(requests[1].method, 'POST');
  assert.equal(requests[1].headers.Authorization, 'Bearer token-itau');
  assert.deepEqual(JSON.parse(requests[1].body), {
    data: {
      etapa_processo_boleto: 'efetivacao',
      beneficiario: { id_beneficiario: '150000052061' },
      dado_boleto: { dados_individuais_boleto: [{ valor_titulo: '501.87' }] }
    }
  });
  assert.equal(result.id, 'boleto-id');
  assert.equal(result.registered, true);
  assert.equal(result.amount, 501.87);
});

test('propaga de forma segura o erro de validação devolvido pelo Itaú', async () => {
  resetTokenCache();
  const config = itauBoletoConfig(configEnvironment());
  const request = async (options) => {
    if (options.url === TOKEN_URL) {
      return {
        statusCode: 200,
        headers: {},
        body: Buffer.from(JSON.stringify({ access_token: 'token-itau', expires_in: 300 }))
      };
    }
    return {
      statusCode: 422,
      headers: {},
      body: Buffer.from(JSON.stringify({
        erros: [{ mensagem: 'Código do beneficiário inválido.' }]
      }))
    };
  };
  await assert.rejects(
    createItauBankSlip({ etapa_processo_boleto: 'validacao' }, { config, request }),
    (error) => error.statusCode === 422 &&
      error.expose === true &&
      error.message === 'Código do beneficiário inválido.'
  );
});

test('prioriza os campos rejeitados quando o Itaú devolve mensagem genérica', async () => {
  resetTokenCache();
  const config = itauBoletoConfig(configEnvironment());
  const request = async (options) => {
    if (options.url === TOKEN_URL) {
      return {
        statusCode: 200,
        headers: {},
        body: Buffer.from(JSON.stringify({ access_token: 'token-itau', expires_in: 300 }))
      };
    }
    return {
      statusCode: 422,
      headers: {},
      body: Buffer.from(JSON.stringify({
        message: 'Erro na validação de Campos',
        fields: {
          'dado_boleto.codigo_carteira': ['Carteira não contratada para o beneficiário.'],
          'beneficiario.id_beneficiario': { mensagem: 'Identificador inválido.' }
        }
      }))
    };
  };

  await assert.rejects(
    createItauBankSlip({ etapa_processo_boleto: 'validacao' }, { config, request }),
    (error) => error.statusCode === 422 &&
      error.message.includes('dado_boleto.codigo_carteira: Carteira não contratada') &&
      error.validationDetails.length === 2
  );
});

test('distingue falha de autenticação de estado bancário incerto após o POST', async () => {
  const config = itauBoletoConfig({
    ...configEnvironment(),
    ITAU_BOLETO_STAGE: 'efetivacao'
  });
  resetTokenCache();
  await assert.rejects(
    createItauBankSlip({}, {
      config,
      request: async () => { throw new Error('STS indisponível'); }
    }),
    (error) => error.ambiguousBankState !== true
  );

  resetTokenCache();
  await assert.rejects(
    createItauBankSlip({}, {
      config,
      request: async (options) => {
        if (options.url === TOKEN_URL) {
          return {
            statusCode: 200,
            headers: {},
            body: Buffer.from(JSON.stringify({ access_token: 'token-itau', expires_in: 300 }))
          };
        }
        throw new Error('Conexão caiu depois do envio');
      }
    }),
    (error) => error.ambiguousBankState === true
  );
});

test('consulta boletos pelos parâmetros documentados pelo Itaú', async () => {
  resetTokenCache();
  const config = itauBoletoConfig(configEnvironment());
  const requests = [];
  const request = async (options) => {
    requests.push(options);
    if (options.url === TOKEN_URL) {
      return {
        statusCode: 200,
        headers: {},
        body: Buffer.from(JSON.stringify({ access_token: 'token-itau', expires_in: 300 }))
      };
    }
    return {
      statusCode: 200,
      headers: {},
      body: Buffer.from(JSON.stringify({
        data: [{
          idBoleto: 'boleto-id',
          nossoNumero: '00011532',
          seuNumero: 'FAT11532',
          codigoCarteira: '109',
          dataVencimento: '2026-09-20',
          valor: '501.87',
          situacao: 'aberto',
          pagador: { numeroDocumento: '28759933000186' }
        }],
        page: { page: 0, totalPages: 1 }
      }))
    };
  };
  const list = await queryItauBankSlips({
    wallet: '109',
    ourNumber: '00011532',
    inclusionDate: '2026-09-04',
    view: 'specific'
  }, { config, request });
  const url = new URL(requests[1].url);
  assert.equal(url.origin, 'https://boleto.api.itau.com');
  assert.equal(url.pathname, '/boleto/v1/boletos');
  assert.equal(requests[1].method, 'GET');
  assert.equal(requests[1].body, null);
  assert.equal(url.searchParams.get('idBeneficiario'), '150000052061');
  assert.equal(url.searchParams.get('codigoCarteira'), '109');
  assert.equal(url.searchParams.get('nossoNumero'), '00011532');
  assert.equal(url.searchParams.get('dataEntrada'), '2026-09-04,2026-09-04');
  assert.equal(url.searchParams.get('view'), 'BASIC');
  assert.equal(url.searchParams.get('page'), '0');
  assert.equal(list[0].ourNumber, '00011532');
  assert.equal(list[0].amount, 501.87);
  assert.equal(list[0].paidAt, '');
});

test('segue o redirecionamento 303 da consulta v1 sem mudar de domínio', async () => {
  resetTokenCache();
  const config = itauBoletoConfig(configEnvironment());
  const requests = [];
  const request = async (options) => {
    requests.push(options);
    if (options.url === TOKEN_URL) {
      return {
        statusCode: 200,
        headers: {},
        body: Buffer.from(JSON.stringify({ access_token: 'token-itau', expires_in: 300 }))
      };
    }
    if (requests.length === 2) {
      return {
        statusCode: 303,
        headers: { location: '/boleto/v1/boletos/consulta-processada' },
        body: Buffer.alloc(0)
      };
    }
    return {
      statusCode: 200,
      headers: {},
      body: Buffer.from(JSON.stringify({
        data: [{
          idBoleto: 'boleto-redirecionado',
          nossoNumero: '00011532',
          codigoCarteira: '109',
          dataVencimento: '2026-09-20',
          valor: '501.87',
          pagador: { numeroDocumento: '28759933000186' }
        }],
        page: { page: 0, totalPages: 1 }
      }))
    };
  };

  const list = await queryItauBankSlips({
    wallet: '109',
    ourNumber: '00011532',
    inclusionDate: '2026-09-04',
    view: 'specific'
  }, { config, request });

  assert.equal(requests.length, 3);
  assert.equal(requests[2].url, 'https://boleto.api.itau.com/boleto/v1/boletos/consulta-processada');
  assert.equal(list[0].id, 'boleto-redirecionado');
  assert.equal(list[0].payerTaxId, '28759933000186');
});

test('permite configurar somente a URL de consulta sem alterar a emissão', async () => {
  resetTokenCache();
  const config = itauBoletoConfig({
    ...configEnvironment(),
    ITAU_QUERY_API_BASE_URL: 'https://consulta.exemplo.com/boleto/v1/'
  });
  const requests = [];
  const request = async (options) => {
    requests.push(options);
    if (options.url === TOKEN_URL) {
      return {
        statusCode: 200,
        headers: {},
        body: Buffer.from(JSON.stringify({ access_token: 'token-itau', expires_in: 300 }))
      };
    }
    return {
      statusCode: 200,
      headers: {},
      body: Buffer.from(JSON.stringify({ data: [], page: { page: 0, totalPages: 0 } }))
    };
  };

  assert.deepEqual(await queryItauBankSlips({}, { config, request }), []);
  assert.equal(requests[1].url, 'https://consulta.exemplo.com/boleto/v1/boletos?idBeneficiario=150000052061&view=BASIC&pageSize=20&page=0');
  await authenticatedRequest({ method: 'POST', path: 'boletos', config, request });
  assert.equal(requests[2].url, 'https://api.gateway.itau.com.br/cash_management/v2/boletos');
  assert.equal(config.apiBaseUrl, API_BASE_URL);
});

test('aceita paginação real em pagination somente quando página e total são válidos', async () => {
  resetTokenCache();
  const config = itauBoletoConfig(configEnvironment());
  const request = async (options) => options.url === TOKEN_URL
    ? {
      statusCode: 200,
      headers: {},
      body: Buffer.from(JSON.stringify({ access_token: 'token-itau', expires_in: 300 }))
    }
    : {
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(JSON.stringify({
        data: [{
          idBoleto: 'boleto-pagination',
          nossoNumero: '00011532',
          codigoCarteira: '109',
          dataVencimento: '2026-09-20',
          valor: '501.87',
          situacao: 'aberto',
          pagador: { numeroDocumento: '28759933000186' }
        }],
        pagination: { page: 0, totalPages: 1 }
      }))
    };

  const list = await queryItauBankSlips({}, { config, request });
  assert.equal(list.length, 1);
  assert.equal(list[0].id, 'boleto-pagination');
});

test('aceita totalPages zero como índice da última página quando a contagem real fecha', async () => {
  resetTokenCache();
  const config = itauBoletoConfig(configEnvironment());
  const request = async (options) => options.url === TOKEN_URL
    ? {
      statusCode: 200,
      headers: {},
      body: Buffer.from(JSON.stringify({ access_token: 'token-itau', expires_in: 300 }))
    }
    : {
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(JSON.stringify({
        data: ['boleto-1', 'boleto-2'].map((id) => ({
          idBoleto: id,
          nossoNumero: id === 'boleto-1' ? '00011817' : '00011838',
          codigoCarteira: '109',
          dataVencimento: '2026-10-20',
          valor: '128.81',
          pagador: { numeroDocumento: '28759933000186' }
        })),
        pagination: { page: 0, totalPages: 0, totalElements: 2, pageSize: 20 }
      }))
    };

  const list = await queryItauBankSlips({}, { config, request });
  assert.deepEqual(list.map((item) => item.id), ['boleto-1', 'boleto-2']);
});

test('percorre paginação Itaú de índice zero até a última página', async () => {
  resetTokenCache();
  const config = itauBoletoConfig(configEnvironment());
  const requestedPages = [];
  const request = async (options) => {
    if (options.url === TOKEN_URL) {
      return {
        statusCode: 200, headers: {},
        body: Buffer.from(JSON.stringify({ access_token: 'token-itau', expires_in: 300 }))
      };
    }
    const page = Number(new URL(options.url).searchParams.get('page'));
    requestedPages.push(page);
    const numbers = page === 0 ? Array.from({ length: 20 }, (_, index) => index + 1) : [21];
    return {
      statusCode: 200, headers: {},
      body: Buffer.from(JSON.stringify({
        data: numbers.map((number) => ({
          idBoleto: `boleto-${number}`,
          nossoNumero: String(number).padStart(8, '0'),
          codigoCarteira: '109',
          dataVencimento: '2026-10-20',
          valor: '128.81',
          pagador: { numeroDocumento: '28759933000186' }
        })),
        pagination: { page, totalPages: 1, totalElements: 21, pageSize: 20 }
      }))
    };
  };

  const list = await queryItauBankSlips({}, { config, request });
  assert.deepEqual(requestedPages, [0, 1]);
  assert.equal(list.length, 21);
});

test('rejeita totalPages zero se o Itaú indicar registros além da página retornada', async () => {
  resetTokenCache();
  const config = itauBoletoConfig(configEnvironment());
  const request = async (options) => options.url === TOKEN_URL
    ? {
      statusCode: 200, headers: {},
      body: Buffer.from(JSON.stringify({ access_token: 'token-itau', expires_in: 300 }))
    }
    : {
      statusCode: 200, headers: {},
      body: Buffer.from(JSON.stringify({
        data: [{ idBoleto: 'boleto-1' }],
        pagination: { page: 0, totalPages: 0, totalElements: 2, pageSize: 20 }
      }))
    };

  await assert.rejects(
    queryItauBankSlips({}, { config, request }),
    (error) => error.statusCode === 502 && error.responseShape.totalPages === 0
  );
});

test('não confunde uma resposta de consulta desconhecida com ausência de boletos', async () => {
  resetTokenCache();
  const config = itauBoletoConfig(configEnvironment());
  const request = async (options) => options.url === TOKEN_URL
    ? {
      statusCode: 200,
      headers: {},
      body: Buffer.from(JSON.stringify({ access_token: 'token-itau', expires_in: 300 }))
    }
    : {
      statusCode: 200,
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: Buffer.from(JSON.stringify({
        items: [{ pagador: 'DADO-SENSIVEL' }],
        pageInfo: { token: 'SEGREDO' }
      }))
    };

  await assert.rejects(
    queryItauBankSlips({}, { config, request }),
    (error) => {
      assert.equal(error.statusCode, 502);
      assert.equal(error.receivedResponse, true);
      assert.deepEqual(error.responseShape, {
        upstreamStatus: 200,
        queryHost: 'boleto.api.itau.com',
        contentType: 'application/json',
        rootType: 'object',
        rootFields: ['items', 'pageInfo'],
        dataType: 'undefined',
        dataLength: null,
        firstItemFields: [],
        pageType: 'undefined',
        pageFields: [],
        paginationType: 'undefined',
        paginationFields: [],
        requestedPage: 0,
        returnedPage: null,
        totalPages: null,
        totalElements: null,
        pageSize: null
      });
      assert.equal(JSON.stringify(error.responseShape).includes('DADO-SENSIVEL'), false);
      assert.equal(JSON.stringify(error.responseShape).includes('SEGREDO'), false);
      return true;
    }
  );
});

test('não considera metadados de paginação ausentes como zero boletos', async () => {
  resetTokenCache();
  const config = itauBoletoConfig(configEnvironment());
  const request = async (options) => options.url === TOKEN_URL
    ? {
      statusCode: 200,
      headers: {},
      body: Buffer.from(JSON.stringify({ access_token: 'token-itau', expires_in: 300 }))
    }
    : {
      statusCode: 200,
      headers: {},
      body: Buffer.from(JSON.stringify({
        data: [],
        pagination: { page: null, totalPages: null }
      }))
    };

  await assert.rejects(
    queryItauBankSlips({}, { config, request }),
    (error) => error.statusCode === 502 &&
      error.responseShape.paginationFields.includes('totalPages') &&
      error.responseShape.totalPages === null
  );
});

test('percorre todas as páginas da listagem v1 e não presume pagamento pelo status', async () => {
  resetTokenCache();
  const config = itauBoletoConfig(configEnvironment());
  const pages = [];
  const request = async (options) => {
    if (options.url === TOKEN_URL) {
      return {
        statusCode: 200,
        headers: {},
        body: Buffer.from(JSON.stringify({ access_token: 'token-itau', expires_in: 300 }))
      };
    }
    const page = Number(new URL(options.url).searchParams.get('page'));
    pages.push(page);
    return {
      statusCode: 200,
      headers: {},
      body: Buffer.from(JSON.stringify({
        data: [{
          idBoleto: `boleto-${page}`,
          nossoNumero: `0001153${page}`,
          codigoCarteira: '109',
          dataVencimento: '2026-09-20',
          valor: '501.87',
          situacao: 'pago',
          pagador: { numeroDocumento: '28759933000186' }
        }],
        page: { page, totalPages: 2 }
      }))
    };
  };

  const list = await queryItauBankSlips({}, { config, request });
  assert.deepEqual(pages, [0, 1]);
  assert.deepEqual(list.map((item) => item.id), ['boleto-0', 'boleto-1']);
  assert.equal(list[0].generalStatus, 'pago');
  assert.equal(list[0].paidAt, '');
  assert.equal(list[0].paidAmount, 0);
});

test('preserva HTTP 403 mesmo quando a consulta retorna erro em texto', async () => {
  resetTokenCache();
  const config = itauBoletoConfig(configEnvironment());
  const request = async (options) => options.url === TOKEN_URL
    ? {
      statusCode: 200,
      headers: {},
      body: Buffer.from(JSON.stringify({ access_token: 'token-itau', expires_in: 300 }))
    }
    : { statusCode: 403, headers: {}, body: Buffer.from('filter failed') };

  await assert.rejects(
    queryItauBankSlips({}, { config, request }),
    (error) => error.upstreamStatus === 403 && error.statusCode === 502
  );
});

test('recusa paginação inconsistente para não omitir boletos', async () => {
  resetTokenCache();
  const config = itauBoletoConfig(configEnvironment());
  const request = async (options) => options.url === TOKEN_URL
    ? {
      statusCode: 200,
      headers: {},
      body: Buffer.from(JSON.stringify({ access_token: 'token-itau', expires_in: 300 }))
    }
    : {
      statusCode: 200,
      headers: {},
      body: Buffer.from(JSON.stringify({ data: [], page: { page: 1, totalPages: 2 } }))
    };

  await assert.rejects(
    queryItauBankSlips({}, { config, request }),
    (error) => error.statusCode === 502 && error.receivedResponse === true
  );
});
