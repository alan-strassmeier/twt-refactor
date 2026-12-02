const test = require('node:test');
const assert = require('node:assert/strict');

const {
  brudamLiquidationSettings,
  itauSettlementForRecord,
  itauReconciliationAllowlist,
  rearmItauReconciliation,
  previewItauReconciliation,
  reconcileItauInvoice,
  previewBankReconciliation,
  reconcileBankInvoice,
  reconcilePaidRecord,
  reconcileBankPayments: reconcileBankPaymentsCore
} = require('../server/faturamento/bank-payment-reconciliation');

const reconcileBankPayments = (input, dependencies = {}) => reconcileBankPaymentsCore(input, {
  listIgnoredBankReconciliationIds: async () => [],
  ...dependencies
});

const itauDetail = ({
  status = 'Paga', amount = '200.00', paymentAmounts = ['200.00'],
  beneficiaryId = '150000052061', wallet = '109', ourNumber = '11518',
  payerTaxId = '33378996846', dueAt = '2026-10-10', yourNumber = 'FAT11518',
  paymentDate = '2026-09-29'
} = {}) => ({
  upstreamStatus: 200,
  data: [{
    id_boleto: '37393662-6632-3261-2d30-6662632d3464',
    beneficiario: { id_beneficiario: beneficiaryId },
    dado_boleto: {
      codigo_carteira: wallet,
      pagador: { pessoa: { tipo_pessoa: {
        numero_cadastro_nacional_pessoa_juridica: payerTaxId
      } } },
      dados_individuais_boleto: [{
        numero_nosso_numero: ourNumber,
        texto_seu_numero: yourNumber,
        data_vencimento: dueAt,
        valor_titulo: amount,
        situacao_geral_boleto: status
      }],
      pagamentos_cobranca: paymentAmounts.map((paid) => ({
        valor_pago_total_cobranca: paid,
        data_inclusao_pagamento: paymentDate
      }))
    }
  }]
});

test('exige IDs internos distintos das contas bancárias físicas para liquidar na Brudam', () => {
  assert.deepEqual(brudamLiquidationSettings('itau', {
    BRUDAM_BANK_SLIP_PAYMENT_METHOD_ID: '7',
    BRUDAM_ITAU_BANK_ACCOUNT_ID: '6'
  }), { paymentMethodId: 7, bankAccountId: 6 });
  assert.throws(
    () => brudamLiquidationSettings('bradesco', {
      BRUDAM_BANK_SLIP_PAYMENT_METHOD_ID: '7'
    }),
    /BRUDAM_BRADESCO_BANK_ACCOUNT_ID/
  );
  assert.deepEqual(brudamLiquidationSettings('itau', {
    BRUDAM_BANK_SLIP_PAYMENT_METHOD_ID: '7',
    BRUDAM_ITAU_BANK_ACCOUNT_ID: '6',
    BRUDAM_TWT_ITAU_BANK_ACCOUNT_ID: '9'
  }, '09123137000108'), { paymentMethodId: 7, bankAccountId: 9 });
  assert.throws(() => brudamLiquidationSettings('itau', {
    BRUDAM_BANK_SLIP_PAYMENT_METHOD_ID: '7', BRUDAM_ITAU_BANK_ACCOUNT_ID: '6'
  }, '09123137000108'), /BRUDAM_TWT_ITAU_BANK_ACCOUNT_ID/);
});

test('Bradesco envia o total pago, os juros e a data bancária na baixa', async () => {
  const calls = { completed: [], removed: [], saved: [] };
  const record = {
    state: 'ready',
    invoiceId: '11856',
    bank: 'bradesco',
    bankSlipId: '00000021311',
    ourNumber: '00000021311',
    amount: 485.68,
    dueAt: '2026-10-15'
  };
  const result = await reconcilePaidRecord(record, {
    bank: 'bradesco',
    paidAt: '2026-10-16',
    paidAmount: 500.97,
    reference: '00000021311',
    titleAmounts: [485.68],
    payerTaxIds: []
  }, {
    claimReconciliationLock: async () => 'lock-token',
    releaseReconciliationLock: async () => {},
    getBankSlipRecord: async () => record,
    fetchInvoices: async () => ({ invoices: [{
      id: '11856',
      internalId: 84583298,
      status: 0,
      balance: 485.68
    }] }),
    liquidationSettings: () => ({ paymentMethodId: 2, bankAccountId: 2 }),
    liquidate: async (path, body) => {
      calls.path = path;
      calls.body = body;
      return {
        response: { ok: true, status: 200 },
        payload: { status: 1, data: { status: 1, ids: [84583298] } }
      };
    },
    saveBankSlipRecord: async (_invoiceId, record) => { calls.saved.push(record); },
    removePending: async (invoiceId) => { calls.removed.push(invoiceId); },
    markBillingEventCompleted: async (event) => { calls.completed.push(event); }
  });
  assert.equal(result.status, 'liquidated');
  assert.equal(calls.path, '/financeiro/liquidar/lancamento');
  assert.deepEqual(calls.body, {
    documentos: [{
      id_lancamento: 84583298,
      data_pagamento: '2026-10-16',
      forma_pagamento: 2,
      data_credito_debito: '2026-10-16',
      valor_juros: 15.29,
      valor_liquidado: 500.97,
      conta_bancaria: 2
    }]
  });
  assert.equal(calls.saved[0].reconciliation.status, 'submission_pending');
  assert.equal(calls.saved.at(-1).reconciliation.status, 'completed');
  assert.equal(calls.saved.at(-1).reconciliation.outcome, 'liquidated');
  assert.deepEqual(calls.removed, ['11856']);
  assert.deepEqual(calls.completed.sort(), ['initial', 'overdue', 'reminder']);
});

test('rotina Itaú não baixa boleto que não está marcado como pago', async () => {
  let liquidations = 0;
  let savedCursor = null;
  const result = await reconcileBankPayments({
    currentDate: '2026-09-30',
    maxRecords: 8
  }, {
    env: { ITAU_RECONCILIATION_INVOICE_IDS: '11518' },
    listBankSlipRecords: async () => [{
      state: 'ready',
      invoiceId: '11518',
      bank: 'itau',
      bankSlipId: '15000005206110900011518',
      beneficiaryId: '150000052061',
      wallet: '109',
      ourNumber: '00011518',
      amount: 200,
      payer: { tax_id: '33378996846' },
      createdAt: '2026-09-20T12:00:00.000Z'
    }],
    getReconciliationCursor: async () => 0,
    saveReconciliationCursor: async (cursor) => { savedCursor = cursor; },
    itauConfig: {
      beneficiaryId: '150000052061',
      wallet: '109'
    },
    queryItauBankSlipDetail: async (criteria) => {
      assert.deepEqual(criteria, {
        beneficiaryId: '150000052061',
        wallet: '109',
        ourNumber: '00011518'
      });
      return itauDetail({ status: 'Em Aberto', paymentAmounts: [] });
    },
    liquidate: async () => { liquidations += 1; }
  });
  assert.equal(result.checked, 1);
  assert.equal(result.pending, 1);
  assert.equal(result.settled, 0);
  assert.equal(liquidations, 0);
  assert.equal(savedCursor, 0);
});

test('boleto Itaú pago usa o valor e a data dos pagamentos retornados pela v2', async () => {
  const settlement = await itauSettlementForRecord({
      invoiceId: '11518',
      beneficiaryId: '150000052061',
      wallet: '109',
      ourNumber: '00011518',
      amount: 200,
      payer: { tax_id: '33378996846' },
      createdAt: '2026-09-20T12:00:00.000Z'
    }, {
      currentDate: '2026-09-30',
      itauConfig: { beneficiaryId: '150000052061', wallet: '109' },
      queryItauBankSlipDetail: async () => itauDetail({
        paymentAmounts: ['125.00', '80.00']
      })
    });
  assert.deepEqual(settlement, {
    bank: 'itau',
    paidAt: '2026-09-29',
    paidAmount: 205,
    reference: '37393662-6632-3261-2d30-6662632d3464',
    beneficiaryId: '150000052061',
    wallet: '109',
    ourNumber: '00011518',
    payerTaxId: '33378996846',
    paidAtSource: 'itau_v2_payment_inclusion',
    paidAmountSource: 'itau_v2_payments',
    bankStatus: 'pago'
  });
});

test('rodada Itaú baixa boleto na data informada pelo banco e registra a origem', async () => {
  let record = {
    state: 'ready', invoiceId: '11518', bank: 'itau', amount: 200,
    bankSlipId: '15000005206110900011518',
    beneficiaryId: '150000052061', wallet: '109', ourNumber: '00011518',
    payer: { tax_id: '33378996846' },
    createdAt: '2026-09-20T12:00:00.000Z'
  };
  let request;
  const result = await reconcileBankPayments({ currentDate: '2026-09-30' }, {
    env: { ITAU_RECONCILIATION_INVOICE_IDS: '11518' },
    listBankSlipRecords: async () => [record],
    getBankSlipRecord: async () => record,
    saveBankSlipRecord: async (_invoiceId, updated) => { record = updated; },
    claimReconciliationLock: async () => 'token',
    releaseReconciliationLock: async () => {},
    getReconciliationCursor: async () => 0,
    saveReconciliationCursor: async () => {},
    itauConfig: { beneficiaryId: '150000052061', wallet: '109' },
    queryItauBankSlipDetail: async () => itauDetail({ paymentAmounts: ['205.00'] }),
    fetchInvoices: async () => ({ invoices: [{
      id: '11518', internalId: 12, status: 0, balance: 200
    }] }),
    liquidationSettings: () => ({ paymentMethodId: 7, bankAccountId: 321 }),
    liquidate: async (_path, body) => {
      request = body;
      return {
        response: { ok: true },
        payload: { status: 1, data: { status: 1, ids: [12] } }
      };
    },
    removePending: async () => {},
    markBillingEventCompleted: async () => {}
  });
  assert.equal(result.settled, 1);
  assert.equal(request.documentos[0].data_pagamento, '2026-09-29');
  assert.equal(request.documentos[0].data_credito_debito, '2026-09-29');
  assert.equal(request.documentos[0].valor_liquidado, 200);
  assert.equal(request.documentos[0].valor_juros, 5);
  assert.equal(record.reconciliation.paidAtSource, 'itau_v2_payment_inclusion');
  assert.equal(record.reconciliation.paidAmountSource, 'itau_v2_payments');
  assert.equal(record.reconciliation.bankReference, '37393662-6632-3261-2d30-6662632d3464');
});

test('liberação Itaú fica restrita às faturas escolhidas até ativação explícita de todas', async () => {
  assert.deepEqual([...itauReconciliationAllowlist({})], []);
  assert.deepEqual([...itauReconciliationAllowlist({
    ITAU_RECONCILIATION_INVOICE_IDS: '11838, 11817'
  })], ['11838', '11817']);
  assert.equal(itauReconciliationAllowlist({ ITAU_RECONCILIATION_INVOICE_IDS: '*' }), null);
  assert.throws(() => itauReconciliationAllowlist({
    ITAU_RECONCILIATION_INVOICE_IDS: '11838,*'
  }), /deve conter números/);
  let bankQueries = 0;
  const result = await reconcileBankPayments({ currentDate: '2026-10-16' }, {
    env: { ITAU_RECONCILIATION_INVOICE_IDS: '11817,11838' },
    listBankSlipRecords: async () => ['11817', '11838', '11840'].map((invoiceId) => ({
      state: 'ready', bank: 'itau', invoiceId
    })),
    getReconciliationCursor: async () => 0,
    saveReconciliationCursor: async () => {},
    itauConfig: { beneficiaryId: '060200166662', wallet: '109' },
    queryItauBankSlipDetail: async () => { bankQueries += 1; return { data: [] }; }
  });
  assert.equal(result.checked, 2);
  assert.equal(bankQueries, 0);
  assert.equal(result.errors.length, 2);
  assert.ok(result.errors.every((item) => item.invoiceId !== '11840'));
});

test('Itaú não baixa se o valor nominal ou pagador divergir do boleto emitido', async () => {
  const record = {
    invoiceId: '11518', beneficiaryId: '150000052061', wallet: '109',
    ourNumber: '00011518', amount: 200, payer: { tax_id: '33378996846' },
    createdAt: '2026-09-20T12:00:00.000Z'
  };
  await assert.rejects(itauSettlementForRecord(record, {
    currentDate: '2026-09-30',
    itauConfig: { beneficiaryId: '150000052061', wallet: '109' },
    queryItauBankSlipDetail: async () => itauDetail({ amount: '190.00' })
  }), /valor original/);
  await assert.rejects(itauSettlementForRecord(record, {
    currentDate: '2026-09-30',
    itauConfig: { beneficiaryId: '150000052061', wallet: '109' },
    queryItauBankSlipDetail: async () => itauDetail({ payerTaxId: '12345678901' })
  }), /pagador/);
});

test('simulações das faturas 11817 e 11838 exigem pagamento v2 integral', async () => {
  for (const { invoiceId, amount, payerTaxId } of [
    { invoiceId: '11817', amount: 1727.33, payerTaxId: '02663553000150' },
    { invoiceId: '11838', amount: 128.81, payerTaxId: '35640442000187' }
  ]) {
    const ourNumber = invoiceId.padStart(8, '0');
    const record = {
      invoiceId, bank: 'itau', amount,
      beneficiaryId: '060200166662', wallet: '109', ourNumber,
      payer: { tax_id: payerTaxId }, issuedAt: '2026-09-25'
    };
    const settlement = await itauSettlementForRecord(record, {
      currentDate: '2026-10-16',
      itauConfig: { beneficiaryId: '060200166662', wallet: '109' },
      queryItauBankSlipDetail: async (criteria) => {
        assert.equal(criteria.ourNumber, ourNumber);
        return itauDetail({
          beneficiaryId: '060200166662', ourNumber: invoiceId, payerTaxId,
          amount: amount.toFixed(2), paymentAmounts: [amount.toFixed(2)],
          paymentDate: '2026-10-13T16:48:37'
        });
      }
    });
    assert.equal(settlement.paidAmount, amount);
    assert.equal(settlement.paidAmountSource, 'itau_v2_payments');
    assert.equal(settlement.paidAt, '2026-10-13');
    assert.equal(settlement.paidAtSource, 'itau_v2_payment_inclusion');
  }
});

test('fatura 11838 usa a data e o valor bancários na baixa simulada, uma única vez', async () => {
  let record = {
    state: 'ready', invoiceId: '11838', bank: 'itau', amount: 128.81,
    beneficiaryId: '060200166662', wallet: '109', ourNumber: '00011838',
    payer: { tax_id: '35640442000187' }, issuedAt: '2026-09-28',
    dueAt: '2026-10-13', yourNumber: 'FAT11838'
  };
  const requests = [];
  const dependencies = {
    env: { ITAU_RECONCILIATION_INVOICE_IDS: '11838' },
    listBankSlipRecords: async () => [record],
    getBankSlipRecord: async () => record,
    saveBankSlipRecord: async (_invoiceId, updated) => { record = updated; },
    claimReconciliationLock: async () => 'token',
    releaseReconciliationLock: async () => {},
    getReconciliationCursor: async () => 0,
    saveReconciliationCursor: async () => {},
    itauConfig: { beneficiaryId: '060200166662', wallet: '109' },
    queryItauBankSlipDetail: async () => itauDetail({
      beneficiaryId: '060200166662', wallet: '109', ourNumber: '11838',
      payerTaxId: '35640442000187', amount: '128.81',
      paymentAmounts: ['128.81'], paymentDate: '2026-10-13T11:44:37',
      dueAt: '2026-10-13', yourNumber: 'FAT11838'
    }),
    fetchInvoices: async () => ({ invoices: [{
      id: '11838', internalId: 42, status: 0, balance: 128.81
    }] }),
    liquidationSettings: () => ({ paymentMethodId: 7, bankAccountId: 321 }),
    liquidate: async (path, body) => {
      requests.push({ path, body });
      return { response: { ok: true }, payload: {
        status: 1, data: { status: 1, ids: [42] }
      } };
    },
    removePending: async () => {},
    markBillingEventCompleted: async () => {}
  };
  const first = await reconcileBankPayments({ currentDate: '2026-10-16' }, dependencies);
  const second = await reconcileBankPayments({ currentDate: '2026-10-16' }, dependencies);
  assert.equal(first.settled, 1);
  assert.equal(second.checked, 0);
  assert.deepEqual(requests, [{
    path: '/financeiro/liquidar/lancamento',
    body: { documentos: [{
      id_lancamento: 42, data_pagamento: '2026-10-13', forma_pagamento: 7,
      data_credito_debito: '2026-10-13', valor_juros: 0,
      valor_liquidado: 128.81, conta_bancaria: 321
    }] }
  }]);
});

test('prévia Itaú confere banco e Brudam sem gravar baixa ou liberar fatura fora da lista', async () => {
  const record = {
    state: 'ready', invoiceId: '11838', bank: 'itau', amount: 128.81,
    beneficiaryId: '060200166662', wallet: '109', ourNumber: '00011838',
    payer: { tax_id: '35640442000187' }, issuedAt: '2026-09-28',
    dueAt: '2026-10-13', yourNumber: 'FAT11838'
  };
  const dependencies = {
    env: {
      BRUDAM_BANK_SLIP_PAYMENT_METHOD_ID: '2',
      BRUDAM_ITAU_BANK_ACCOUNT_ID: '16666'
    },
    getBankSlipRecord: async () => record,
    itauConfig: { beneficiaryId: '060200166662', wallet: '109' },
    queryItauBankSlipDetail: async () => itauDetail({
      beneficiaryId: '060200166662', wallet: '109', ourNumber: '11838',
      payerTaxId: '35640442000187', amount: '128.81',
      paymentAmounts: ['128.81'], paymentDate: '2026-10-13T11:44:37',
      dueAt: '2026-10-13', yourNumber: 'FAT11838'
    }),
    fetchInvoices: async () => ({ invoices: [{
      id: '11838', internalId: 42, status: 0, balance: 128.81
    }] }),
    saveBankSlipRecord: async () => { throw new Error('Prévia não pode gravar no Redis.'); },
    liquidate: async () => { throw new Error('Prévia não pode liquidar na Brudam.'); }
  };
  const disabled = await previewItauReconciliation({
    invoiceId: '11838', currentDate: '2026-10-16'
  }, dependencies);
  assert.equal(disabled.readOnly, true);
  assert.equal(disabled.status, 'disabled');
  assert.equal(disabled.eligible, false);
  assert.equal(disabled.paidAt, '2026-10-13');
  assert.equal(disabled.paidAmount, 128.81);
  assert.equal(disabled.invoiceBalance, 128.81);

  dependencies.env.ITAU_RECONCILIATION_INVOICE_IDS = '11838';
  const enabled = await previewItauReconciliation({
    invoiceId: '11838', currentDate: '2026-10-16'
  }, dependencies);
  assert.equal(enabled.status, 'eligible');
  assert.equal(enabled.eligible, true);
});

test('prévia Itaú bloqueia saldo divergente e tentativa de baixa incerta', async () => {
  const record = {
    state: 'ready', invoiceId: '11838', bank: 'itau', amount: 128.81,
    beneficiaryId: '060200166662', wallet: '109', ourNumber: '00011838',
    payer: { tax_id: '35640442000187' }, issuedAt: '2026-09-28'
  };
  let bankQueries = 0;
  const dependencies = {
    env: { ITAU_RECONCILIATION_INVOICE_IDS: '11838',
      BRUDAM_BANK_SLIP_PAYMENT_METHOD_ID: '2', BRUDAM_ITAU_BANK_ACCOUNT_ID: '16666' },
    getBankSlipRecord: async () => record,
    itauConfig: { beneficiaryId: '060200166662', wallet: '109' },
    queryItauBankSlipDetail: async () => {
      bankQueries += 1;
      return itauDetail({ beneficiaryId: '060200166662', ourNumber: '11838',
        payerTaxId: '35640442000187', amount: '128.81',
        paymentAmounts: ['128.81'], paymentDate: '2026-10-13' });
    },
    fetchInvoices: async () => ({ invoices: [{
      id: '11838', internalId: 42, status: 0, balance: 100
    }] })
  };
  const blocked = await previewItauReconciliation({
    invoiceId: '11838', currentDate: '2026-10-16'
  }, dependencies);
  assert.equal(blocked.status, 'blocked');
  assert.match(blocked.message, /saldo da fatura difere/);
  record.reconciliation = { status: 'submission_pending' };
  const uncertain = await previewItauReconciliation({
    invoiceId: '11838', currentDate: '2026-10-16'
  }, dependencies);
  assert.equal(uncertain.status, 'manual_review');
  assert.equal(bankQueries, 1);
});

test('baixa direcionada Itaú exige lista explícita e não consulta outras faturas', async () => {
  let record = {
    state: 'ready', invoiceId: '11838', bank: 'itau', amount: 128.81,
    beneficiaryId: '060200166662', wallet: '109', ourNumber: '00011838',
    payer: { tax_id: '35640442000187' }, issuedAt: '2026-09-28',
    dueAt: '2026-10-13', yourNumber: 'FAT11838'
  };
  const calls = [];
  const dependencies = {
    env: { ITAU_RECONCILIATION_INVOICE_IDS: '11838' },
    getBankSlipRecord: async (id) => {
      calls.push(`get:${id}`);
      return record;
    },
    saveBankSlipRecord: async (id, updated) => { record = updated; calls.push(`save:${id}`); },
    claimReconciliationLock: async () => 'token',
    releaseReconciliationLock: async () => {},
    itauConfig: { beneficiaryId: '060200166662', wallet: '109' },
    queryItauBankSlipDetail: async () => itauDetail({
      beneficiaryId: '060200166662', wallet: '109', ourNumber: '11838',
      payerTaxId: '35640442000187', amount: '128.81', paymentAmounts: ['128.81'],
      paymentDate: '2026-10-13T11:44:37', dueAt: '2026-10-13', yourNumber: 'FAT11838'
    }),
    fetchInvoices: async ({ id }) => {
      calls.push(`brudam:${id}`);
      return { invoices: [{ id, internalId: 42, status: 0, balance: 128.81 }] };
    },
    liquidationSettings: () => ({ paymentMethodId: 7, bankAccountId: 321 }),
    liquidate: async (path, body) => {
      calls.push({ path, body });
      return { response: { ok: true }, payload: { status: 1, data: { status: 1, ids: [42] } } };
    },
    removePending: async () => {},
    markBillingEventCompleted: async () => {}
  };
  await assert.rejects(reconcileItauInvoice({
    invoiceId: '11817', currentDate: '2026-10-16'
  }, dependencies), /não está liberada/);
  assert.deepEqual(calls, []);
  dependencies.env.ITAU_RECONCILIATION_INVOICE_IDS = '*';
  await assert.rejects(reconcileItauInvoice({
    invoiceId: '11838', currentDate: '2026-10-16'
  }, dependencies), /não está liberada/);
  assert.deepEqual(calls, []);
  dependencies.env.ITAU_RECONCILIATION_INVOICE_IDS = '11838';
  const first = await reconcileItauInvoice({ invoiceId: '11838', currentDate: '2026-10-16' }, dependencies);
  const second = await reconcileItauInvoice({ invoiceId: '11838', currentDate: '2026-10-16' }, dependencies);
  assert.deepEqual(first, { invoiceId: '11838', status: 'liquidated' });
  assert.deepEqual(second, { invoiceId: '11838', status: 'already_settled' });
  assert.equal(calls.filter((call) => typeof call === 'object').length, 1);
  assert.deepEqual(calls.filter((call) => String(call).startsWith('brudam:')), ['brudam:11838']);
});

test('Itaú não baixa pagamento parcial, ausente ou malformado mesmo com status Paga', async () => {
  const record = {
    invoiceId: '11518', beneficiaryId: '150000052061', wallet: '109',
    ourNumber: '00011518', amount: 200, payer: { tax_id: '33378996846' },
    issuedAt: '2026-09-20'
  };
  const run = (paymentAmounts) => itauSettlementForRecord(record, {
    currentDate: '2026-09-30',
    itauConfig: { beneficiaryId: '150000052061', wallet: '109' },
    queryItauBankSlipDetail: async () => itauDetail({ paymentAmounts })
  });
  await assert.rejects(run(['100.00']), /não cobrem integralmente/);
  await assert.rejects(run([]), /não retornou lançamentos/);
  await assert.rejects(run(['200.00', 'inválido']), /sem valor válido/);
  await assert.rejects(itauSettlementForRecord(record, {
    currentDate: '2026-09-30',
    itauConfig: { beneficiaryId: '150000052061', wallet: '109' },
    queryItauBankSlipDetail: async () => itauDetail({ paymentDate: '2026-13-44' })
  }), /sem data ou valor consistente/);
  await assert.rejects(itauSettlementForRecord(record, {
    currentDate: '2026-09-30',
    itauConfig: { beneficiaryId: '150000052061', wallet: '109' },
    queryItauBankSlipDetail: async () => itauDetail({ paymentDate: '2026-10-01' })
  }), /fora do período/);
  await assert.rejects(itauSettlementForRecord(record, {
    currentDate: '2026-09-30',
    itauConfig: { beneficiaryId: '150000052061', wallet: '109' },
    queryItauBankSlipDetail: async () => itauDetail({ paymentDate: '2026-09-19' })
  }), /fora do período/);
});

test('Itaú não atribui pagamentos de outro título ou boleto parcelado à fatura', async () => {
  const record = {
    invoiceId: '11518', beneficiaryId: '150000052061', wallet: '109',
    ourNumber: '00011518', amount: 200, payer: { tax_id: '33378996846' },
    issuedAt: '2026-09-20'
  };
  const base = {
    currentDate: '2026-09-30',
    itauConfig: { beneficiaryId: '150000052061', wallet: '109' }
  };
  await assert.rejects(itauSettlementForRecord(record, {
    ...base,
    queryItauBankSlipDetail: async () => itauDetail({ ourNumber: '00099999' })
  }), /não corresponde ao boleto registrado/);
  await assert.rejects(itauSettlementForRecord(record, {
    ...base,
    queryItauBankSlipDetail: async () => {
      const result = itauDetail();
      result.data[0].dado_boleto.dados_individuais_boleto.push({
        numero_nosso_numero: '00099999'
      });
      return result;
    }
  }), /várias parcelas/);
});

test('evidência antiga da v1 não pode iniciar nova baixa na Brudam', async () => {
  const record = {
    state: 'ready', invoiceId: '11518', bank: 'itau', amount: 200,
    beneficiaryId: '150000052061', wallet: '109', ourNumber: '00011518'
  };
  let posts = 0;
  await assert.rejects(reconcilePaidRecord(record, {
    bank: 'itau', paidAt: '2026-09-30', paidAmount: 200,
    beneficiaryId: record.beneficiaryId, wallet: record.wallet,
    ourNumber: record.ourNumber, bankStatus: 'pago',
    paidAtSource: 'itau_v2_payment_inclusion', paidAmountSource: 'boleto_nominal'
  }, {
    claimReconciliationLock: async () => 'token',
    releaseReconciliationLock: async () => {},
    getBankSlipRecord: async () => record,
    fetchInvoices: async () => ({ invoices: [{
      id: '11518', internalId: 12, status: 0, balance: 200
    }] }),
    liquidate: async () => { posts += 1; }
  }), /consulta detalhada v2/);
  assert.equal(posts, 0);
});

test('Itaú não cria juros presumidos quando o saldo Brudam difere do valor nominal', async () => {
  const record = {
    state: 'ready', invoiceId: '11518', bank: 'itau', amount: 200,
    beneficiaryId: '150000052061', wallet: '109', ourNumber: '00011518'
  };
  let liquidations = 0;
  await assert.rejects(reconcilePaidRecord(record, {
    bank: 'itau', paidAt: '2026-09-30', paidAmount: 200,
    beneficiaryId: '150000052061', wallet: '109', ourNumber: '00011518',
    bankStatus: 'pago', paidAtSource: 'itau_v2_payment_inclusion', paidAmountSource: 'itau_v2_payments'
  }, {
    claimReconciliationLock: async () => 'token',
    releaseReconciliationLock: async () => {},
    getBankSlipRecord: async () => record,
    fetchInvoices: async () => ({ invoices: [{
      id: '11518', internalId: 12, status: 0, balance: 180
    }] }),
    liquidationSettings: () => ({ paymentMethodId: 7, bankAccountId: 321 }),
    liquidate: async () => { liquidations += 1; }
  }), /saldo da fatura difere/);
  assert.equal(liquidations, 0);
});

test('fatura já liquidada é encerrada sem repetir POST na Brudam', async () => {
  let liquidations = 0;
  let saved;
  const record = {
    state: 'ready', invoiceId: '11518', bank: 'itau', amount: 200,
    beneficiaryId: '150000052061', wallet: '109', ourNumber: '00011518'
  };
  const result = await reconcilePaidRecord(record, {
    bank: 'itau', paidAt: '2026-09-29', paidAmount: 200,
    beneficiaryId: '150000052061', wallet: '109', ourNumber: '00011518',
    bankStatus: 'pago', paidAtSource: 'itau_v2_payment_inclusion', paidAmountSource: 'itau_v2_payments'
  }, {
    claimReconciliationLock: async () => 'lock-token',
    releaseReconciliationLock: async () => {},
    getBankSlipRecord: async () => record,
    fetchInvoices: async () => ({ invoices: [{
      id: '11518', internalId: 1, status: 1, balance: 0
    }] }),
    liquidate: async () => { liquidations += 1; },
    saveBankSlipRecord: async (_invoiceId, record) => { saved = record; },
    removePending: async () => {},
    markBillingEventCompleted: async () => {}
  });
  assert.equal(result.status, 'already_settled');
  assert.equal(liquidations, 0);
  assert.equal(saved.reconciliation.outcome, 'already_settled');
});

test('consulta liquidações Bradesco em janela D-1 de 60 dias', async () => {
  let criteria;
  const result = await reconcileBankPayments({
    currentDate: '2026-09-30',
    maxRecords: 1
  }, {
    listBankSlipRecords: async () => [{
      state: 'ready', invoiceId: '11777', bank: 'bradesco', ourNumber: '00000021311', amount: 100
    }],
    getReconciliationCursor: async () => 0,
    saveReconciliationCursor: async () => {},
    bradescoConfig: {},
    listBradescoSettledBankSlips: async (received) => {
      criteria = received;
      return [];
    }
  });
  assert.deepEqual(criteria, {
    paymentDateFrom: '2026-08-01',
    paymentDateTo: '2026-09-29'
  });
  assert.equal(result.pending, 1);
});

test('varredura manual percorre todos os boletos prontos sem mover o cursor automático', async () => {
  const records = ['11901', '11902', '11903'].map((invoiceId, index) => ({
    state: 'ready', invoiceId, bank: 'bradesco', amount: 100,
    ourNumber: String(21000 + index)
  }));
  records.push({ state: 'ready', invoiceId: '11904', bank: 'bradesco', amount: 100,
    ourNumber: '21004', reconciliation: { status: 'completed' } });
  let cursorReads = 0;
  let cursorWrites = 0;
  let criteria;
  const dependencies = {
    env: { ITAU_RECONCILIATION_INVOICE_IDS: '' },
    listBankSlipRecords: async () => records,
    getReconciliationCursor: async () => { cursorReads += 1; return 0; },
    saveReconciliationCursor: async () => { cursorWrites += 1; },
    bradescoConfig: {},
    listBradescoSettledBankSlips: async (received) => { criteria = received; return []; }
  };
  const first = await reconcileBankPayments({ currentDate: '2026-10-16',
    manualFullScan: true, maxRecords: 2 }, dependencies);
  const second = await reconcileBankPayments({ currentDate: '2026-10-16',
    manualFullScan: true, maxRecords: 2, afterInvoiceId: first.nextCursor }, dependencies);
  assert.deepEqual(first.results.map((item) => item.invoiceId), ['11901', '11902']);
  assert.deepEqual(second.results.map((item) => item.invoiceId), ['11903']);
  assert.equal(first.hasMore, true);
  assert.equal(second.hasMore, false);
  assert.equal(first.totalCandidates, 3);
  assert.equal(cursorReads, 0);
  assert.equal(cursorWrites, 0);
  assert.deepEqual(criteria, { paymentDateFrom: '2026-08-17', paymentDateTo: '2026-10-15' });
});

test('fatura ignorada sai da fila automática e da varredura manual sem impedir outras', async () => {
  const dependencies = {
    listIgnoredBankReconciliationIds: async () => ['11901'],
    listBankSlipRecords: async () => ['11901', '11902'].map((invoiceId, index) => ({
      state: 'ready', invoiceId, bank: 'bradesco', amount: 100,
      ourNumber: String(21000 + index)
    })),
    getReconciliationCursor: async () => 0,
    saveReconciliationCursor: async () => {},
    bradescoConfig: {},
    listBradescoSettledBankSlips: async () => []
  };
  for (const manualFullScan of [false, true]) {
    const result = await reconcileBankPayments({
      currentDate: '2026-10-16', manualFullScan
    }, dependencies);
    assert.deepEqual(result.results.map((item) => item.invoiceId), ['11902']);
    assert.equal(result.pending, 1);
  }
  const empty = await reconcileBankPayments({ currentDate: '2026-10-16', manualFullScan: true }, {
    ...dependencies,
    listIgnoredBankReconciliationIds: async () => ['11901', '11902']
  });
  assert.deepEqual(empty.results, []);
  assert.equal(empty.hasMore, false);
});

test('varredura manual inclui Itaú fora da lista restrita do agendador', async () => {
  let bankQueries = 0;
  const result = await reconcileBankPayments({ currentDate: '2026-10-16',
    manualFullScan: true }, {
    env: { ITAU_RECONCILIATION_INVOICE_IDS: '' },
    listBankSlipRecords: async () => [{
      state: 'ready', invoiceId: '11838', bank: 'itau', amount: 128.81,
      beneficiaryId: '060200166662', wallet: '109', ourNumber: '00011838',
      payer: { tax_id: '35640442000187' }, issuedAt: '2026-09-28'
    }],
    itauConfig: { beneficiaryId: '060200166662', wallet: '109' },
    queryItauBankSlipDetail: async () => {
      bankQueries += 1;
      return itauDetail({ status: 'Aberto', beneficiaryId: '060200166662',
        ourNumber: '11838', payerTaxId: '35640442000187', amount: '128.81' });
    }
  });
  assert.equal(bankQueries, 1);
  assert.equal(result.checked, 1);
  assert.equal(result.pending, 1);
  assert.equal(result.hasMore, false);
});

test('varredura completa liquida boletos pagos dos dois bancos sem baixar faturas não pagas ou já liquidadas', async () => {
  const records = new Map([
    { state: 'ready', invoiceId: '11518', bank: 'itau', amount: 200,
      beneficiaryId: '150000052061', wallet: '109', ourNumber: '00011518',
      payer: { tax_id: '33378996846' }, issuedAt: '2026-09-20' },
    { state: 'ready', invoiceId: '11901', bank: 'bradesco', amount: 100,
      ourNumber: '00000021311' },
    { state: 'ready', invoiceId: '11902', bank: 'bradesco', amount: 100,
      ourNumber: '00000021312' },
    { state: 'ready', invoiceId: '11903', bank: 'bradesco', amount: 100,
      ourNumber: '00000021313' }
  ].map((record) => [record.invoiceId, record]));
  const invoices = {
    '11518': { id: '11518', internalId: 18, status: 0, balance: 200 },
    '11901': { id: '11901', internalId: 21, status: 0, balance: 100 },
    '11903': { id: '11903', internalId: 23, status: 1, balance: 0 }
  };
  const requests = [];
  const result = await reconcileBankPayments({
    currentDate: '2026-10-16', manualFullScan: true, maxRecords: 8
  }, {
    env: { ITAU_RECONCILIATION_INVOICE_IDS: '' },
    listBankSlipRecords: async () => [...records.values()],
    getBankSlipRecord: async (id) => records.get(id),
    saveBankSlipRecord: async (id, record) => { records.set(id, record); },
    claimReconciliationLock: async () => 'token',
    releaseReconciliationLock: async () => {},
    itauConfig: { beneficiaryId: '150000052061', wallet: '109' },
    queryItauBankSlipDetail: async () => itauDetail(),
    bradescoConfig: {},
    listBradescoSettledBankSlips: async () => [
      { ourNumber: '00000021311', paidAt: '2026-10-15', paidAmount: 103, titleAmount: 100 },
      { ourNumber: '00000021313', paidAt: '2026-10-15', paidAmount: 100, titleAmount: 100 }
    ],
    fetchInvoices: async ({ id }) => ({ invoices: invoices[id] ? [invoices[id]] : [] }),
    liquidationSettings: (bank) => ({ paymentMethodId: 2,
      bankAccountId: bank === 'itau' ? 6 : 2 }),
    liquidate: async (_path, body) => {
      requests.push(body.documentos[0]);
      return { response: { ok: true }, payload: {
        status: 1, data: { status: 1, ids: [body.documentos[0].id_lancamento] }
      } };
    },
    removePending: async () => {},
    markBillingEventCompleted: async () => {}
  });
  assert.equal(result.checked, 4);
  assert.equal(result.settled, 2);
  assert.equal(result.alreadySettled, 1);
  assert.equal(result.pending, 1);
  assert.equal(result.errors.length, 0);
  assert.deepEqual(requests.map((item) => item.id_lancamento).sort(), [18, 21]);
  assert.equal(requests.find((item) => item.id_lancamento === 18).conta_bancaria, 6);
  assert.equal(requests.find((item) => item.id_lancamento === 21).conta_bancaria, 2);
});

test('baixa manual Bradesco exige confirmação, faz prévia sem gravar e não duplica lançamento', async () => {
  let record = { state: 'ready', invoiceId: '11901', bank: 'bradesco',
    amount: 100, ourNumber: '00000021311' };
  let liquidations = 0;
  let bankPaid = false;
  const dependencies = {
    getBankSlipRecord: async () => record,
    listBankSlipRecords: async () => [record],
    listBradescoSettledBankSlips: async () => bankPaid ? [{
      ourNumber: '00000021311', paidAt: '2026-10-15', paidAmount: 103, titleAmount: 100
    }] : [],
    bradescoConfig: {},
    fetchInvoices: async () => ({ invoices: [{
      id: '11901', internalId: 12, status: 0, balance: 100
    }] }),
    liquidationSettings: () => ({ paymentMethodId: 7, bankAccountId: 2 }),
    claimReconciliationLock: async () => 'token',
    releaseReconciliationLock: async () => {},
    saveBankSlipRecord: async (_id, updated) => { record = updated; },
    liquidate: async () => {
      liquidations += 1;
      return { response: { ok: true }, payload: { status: 1, data: { status: 1, ids: [12] } } };
    },
    removePending: async () => {},
    markBillingEventCompleted: async () => {}
  };
  const unpaid = await previewBankReconciliation({ invoiceId: '11901',
    currentDate: '2026-10-16' }, dependencies);
  assert.equal(unpaid.status, 'not_paid');
  assert.equal(liquidations, 0);
  bankPaid = true;
  const preview = await previewBankReconciliation({ invoiceId: '11901',
    currentDate: '2026-10-16' }, dependencies);
  assert.equal(preview.bank, 'bradesco');
  assert.equal(preview.status, 'eligible');
  assert.equal(preview.paidAmount, 103);
  assert.equal(preview.invoiceBalance, 100);
  assert.equal(liquidations, 0);
  const first = await reconcileBankInvoice({ invoiceId: '11901',
    currentDate: '2026-10-16' }, dependencies);
  const second = await reconcileBankInvoice({ invoiceId: '11901',
    currentDate: '2026-10-16' }, dependencies);
  assert.equal(first.status, 'liquidated');
  assert.equal(second.status, 'already_settled');
  assert.equal(liquidations, 1);
});

test('baixa manual Itaú aceita boleto fora da lista automática, mantendo validação bancária', async () => {
  let record = {
    state: 'ready', invoiceId: '11838', bank: 'itau', amount: 128.81,
    beneficiaryId: '060200166662', wallet: '109', ourNumber: '00011838',
    payer: { tax_id: '35640442000187' }, issuedAt: '2026-09-28',
    dueAt: '2026-10-13', yourNumber: 'FAT11838'
  };
  let liquidations = 0;
  const dependencies = {
    env: { ITAU_RECONCILIATION_INVOICE_IDS: '' },
    getBankSlipRecord: async () => record,
    saveBankSlipRecord: async (_id, updated) => { record = updated; },
    claimReconciliationLock: async () => 'token',
    releaseReconciliationLock: async () => {},
    itauConfig: { beneficiaryId: '060200166662', wallet: '109' },
    queryItauBankSlipDetail: async () => itauDetail({
      beneficiaryId: '060200166662', wallet: '109', ourNumber: '11838',
      payerTaxId: '35640442000187', amount: '128.81', paymentAmounts: ['128.81'],
      paymentDate: '2026-10-13T11:44:37', dueAt: '2026-10-13', yourNumber: 'FAT11838'
    }),
    fetchInvoices: async () => ({ invoices: [{ id: '11838', internalId: 42,
      status: 0, balance: 128.81 }] }),
    liquidationSettings: () => ({ paymentMethodId: 7, bankAccountId: 6 }),
    liquidate: async () => {
      liquidations += 1;
      return { response: { ok: true }, payload: { status: 1, data: { status: 1, ids: [42] } } };
    },
    removePending: async () => {},
    markBillingEventCompleted: async () => {}
  };
  const preview = await previewBankReconciliation({ invoiceId: '11838',
    currentDate: '2026-10-16' }, dependencies);
  assert.equal(preview.status, 'eligible');
  assert.equal(preview.autoEnabled, false);
  assert.equal(liquidations, 0);
  const run = await reconcileBankInvoice({ invoiceId: '11838',
    currentDate: '2026-10-16' }, dependencies);
  assert.equal(run.status, 'liquidated');
  assert.equal(liquidations, 1);
});

test('fatura cancelada com saldo zero nunca é tratada como liquidada', async () => {
  const record = {
    state: 'ready', invoiceId: '11518', bank: 'itau', amount: 200,
    beneficiaryId: '150000052061', wallet: '109', ourNumber: '00011518'
  };
  let liquidations = 0;
  await assert.rejects(reconcilePaidRecord(record, {
    bank: 'itau', paidAt: '2026-09-29', paidAmount: 200,
    beneficiaryId: '150000052061', wallet: '109', ourNumber: '00011518',
    bankStatus: 'pago', paidAtSource: 'itau_v2_payment_inclusion', paidAmountSource: 'itau_v2_payments'
  }, {
    claimReconciliationLock: async () => 'token',
    releaseReconciliationLock: async () => {},
    getBankSlipRecord: async () => record,
    fetchInvoices: async () => ({ invoices: [{ id: '11518', status: 2, balance: 0 }] }),
    liquidate: async () => { liquidations += 1; }
  }), /não está aberta/);
  assert.equal(liquidations, 0);
});

test('resposta incerta da Brudam bloqueia outro POST e conclui após confirmação da baixa', async () => {
  let record = {
    state: 'ready', invoiceId: '11777', bank: 'bradesco',
    ourNumber: '00000021311', amount: 100
  };
  const settlement = {
    bank: 'bradesco', reference: '00000021311', paidAt: '2026-09-29',
    paidAmount: 100, titleAmounts: [100], payerTaxIds: []
  };
  let liquidations = 0;
  let settled = false;
  const dependencies = {
    claimReconciliationLock: async () => 'token',
    releaseReconciliationLock: async () => {},
    getBankSlipRecord: async () => record,
    saveBankSlipRecord: async (_invoiceId, updated) => { record = updated; },
    fetchInvoices: async () => ({ invoices: [{
      id: '11777', internalId: 12, status: settled ? 1 : 0, balance: settled ? 0 : 100
    }] }),
    liquidationSettings: () => ({ paymentMethodId: 7, bankAccountId: 321 }),
    liquidate: async () => {
      liquidations += 1;
      throw new Error('Timeout após envio do POST');
    },
    removePending: async () => {},
    markBillingEventCompleted: async () => {}
  };
  await assert.rejects(reconcilePaidRecord(record, settlement, dependencies), /Timeout/);
  assert.equal(record.reconciliation.status, 'submission_pending');
  assert.equal(record.reconciliation.failure.kind, 'transport_error');
  assert.match(record.reconciliation.failure.message, /Timeout/);
  await assert.rejects(reconcilePaidRecord(record, settlement, dependencies), /Confira manualmente/);
  assert.equal(liquidations, 1);
  settled = true;
  const result = await reconcilePaidRecord(record, settlement, dependencies);
  assert.equal(result.status, 'already_settled');
  assert.equal(record.reconciliation.status, 'completed');
  assert.equal(liquidations, 1);
});

test('resposta recusada da Brudam fica diagnosticada sem liberar segunda baixa', async () => {
  let record = {
    state: 'ready', invoiceId: '11838', bank: 'itau', amount: 128.81,
    beneficiaryId: '060200166662', wallet: '109', ourNumber: '00011838'
  };
  const settlement = {
    bank: 'itau', paidAt: '2026-10-13', paidAmount: 128.81,
    ourNumber: '00011838', beneficiaryId: '060200166662', wallet: '109',
    bankStatus: 'pago', paidAtSource: 'itau_v2_payment_inclusion',
    paidAmountSource: 'itau_v2_payments'
  };
  let liquidations = 0;
  const dependencies = {
    claimReconciliationLock: async () => 'token',
    releaseReconciliationLock: async () => {},
    getBankSlipRecord: async () => record,
    saveBankSlipRecord: async (_invoiceId, updated) => { record = updated; },
    fetchInvoices: async () => ({ invoices: [{
      id: '11838', internalId: 21408, status: 0, balance: 128.81
    }] }),
    liquidationSettings: () => ({ paymentMethodId: 7, bankAccountId: 2 }),
    liquidate: async () => {
      liquidations += 1;
      return {
        response: { ok: false, status: 400 },
        payload: { status: 0, message: 'Dados inválidos', data: ['Conta bancária inválida'] }
      };
    }
  };
  await assert.rejects(reconcilePaidRecord(record, settlement, dependencies), /Conta bancária inválida/);
  assert.equal(record.reconciliation.status, 'submission_pending');
  assert.deepEqual(record.reconciliation.failure, {
    kind: 'rejected_response', httpStatus: 400, apiStatus: 0,
    dataStatus: null, code: '', message: 'Dados inválidos: Conta bancária inválida'
  });
  const preview = await previewItauReconciliation({
    invoiceId: '11838', currentDate: '2026-10-16'
  }, dependencies);
  assert.equal(preview.status, 'manual_review');
  assert.equal(preview.eligible, false);
  assert.match(preview.message, /ainda informa a fatura em aberto/);
  assert.match(preview.message, /Conta bancária inválida/);
  await assert.rejects(reconcilePaidRecord(record, settlement, dependencies), /Confira manualmente/);
  assert.equal(liquidations, 1);
});

test('HTTP 200 sem confirmação explícita da Brudam não é tratado como baixa concluída', async () => {
  let record = {
    state: 'ready', invoiceId: '11777', bank: 'bradesco',
    ourNumber: '00000021311', amount: 100
  };
  let liquidations = 0;
  const dependencies = {
    claimReconciliationLock: async () => 'token',
    releaseReconciliationLock: async () => {},
    getBankSlipRecord: async () => record,
    saveBankSlipRecord: async (_invoiceId, updated) => { record = updated; },
    fetchInvoices: async () => ({ invoices: [{
      id: '11777', internalId: 12, status: 0, balance: 100
    }] }),
    liquidationSettings: () => ({ paymentMethodId: 7, bankAccountId: 321 }),
    liquidate: async () => {
      liquidations += 1;
      return { response: { ok: true, status: 200 }, payload: { status: 1, data: { ids: [12] } } };
    }
  };
  const settlement = {
    bank: 'bradesco', reference: '00000021311', paidAt: '2026-09-29',
    paidAmount: 100, titleAmounts: [100], payerTaxIds: []
  };
  await assert.rejects(reconcilePaidRecord(record, settlement, dependencies), /não confirmou/);
  assert.equal(record.reconciliation.status, 'submission_pending');
  assert.equal(record.reconciliation.failure.kind, 'unconfirmed_response');
  assert.equal(record.reconciliation.failure.httpStatus, 200);
  assert.equal(record.reconciliation.failure.apiStatus, 1);
  assert.equal(record.reconciliation.failure.dataStatus, null);
  await assert.rejects(reconcilePaidRecord(record, settlement, dependencies), /Confira manualmente/);
  assert.equal(liquidations, 1);
});

test('lock de conciliação ocupado impede consultar ou baixar a mesma fatura', async () => {
  let fetched = 0;
  const result = await reconcilePaidRecord({ invoiceId: '11777' }, {}, {
    claimReconciliationLock: async () => null,
    fetchInvoices: async () => { fetched += 1; }
  });
  assert.equal(result.status, 'in_progress');
  assert.equal(fetched, 0);
});

test('Bradesco não baixa boleto com valor original divergente', async () => {
  const record = {
    state: 'ready', invoiceId: '11777', bank: 'bradesco',
    ourNumber: '00000021311', amount: 100
  };
  let fetched = 0;
  await assert.rejects(reconcilePaidRecord(record, {
    bank: 'bradesco', reference: '00000021311', paidAt: '2026-09-29',
    paidAmount: 200, titleAmounts: [200], payerTaxIds: []
  }, {
    claimReconciliationLock: async () => 'token',
    releaseReconciliationLock: async () => {},
    getBankSlipRecord: async () => record,
    fetchInvoices: async () => { fetched += 1; }
  }), /valor original/);
  assert.equal(fetched, 0);
});

test('rodada Bradesco liquida uma única vez com evidência bancária completa', async () => {
  let record = {
    state: 'ready', invoiceId: '11777', bank: 'bradesco',
    ourNumber: '00000021311', amount: 100,
    payer: { tax_id: '28759933000186' }
  };
  let liquidations = 0;
  const result = await reconcileBankPayments({ currentDate: '2026-09-30' }, {
    listBankSlipRecords: async () => [record],
    getBankSlipRecord: async () => record,
    saveBankSlipRecord: async (_invoiceId, updated) => { record = updated; },
    claimReconciliationLock: async () => 'token',
    releaseReconciliationLock: async () => {},
    getReconciliationCursor: async () => 0,
    saveReconciliationCursor: async () => {},
    bradescoConfig: {},
    listBradescoSettledBankSlips: async () => [{
      ourNumber: '00000021311', paidAt: '2026-09-29', paidAmount: 101,
      titleAmount: 100, payerTaxId: '28759933000186'
    }],
    fetchInvoices: async () => ({ invoices: [{
      id: '11777', internalId: 12, status: 0, balance: 100
    }] }),
    liquidationSettings: () => ({ paymentMethodId: 7, bankAccountId: 321 }),
    liquidate: async () => {
      liquidations += 1;
      return {
        response: { ok: true },
        payload: { status: 1, data: { status: 1, ids: [12] } }
      };
    },
    removePending: async () => {},
    markBillingEventCompleted: async () => {}
  });
  assert.equal(result.settled, 1);
  assert.equal(result.errors.length, 0);
  assert.equal(liquidations, 1);
  assert.equal(record.reconciliation.status, 'completed');
});

test('Nosso Número Bradesco repetido em outra fatura impede a baixa', async () => {
  let liquidations = 0;
  const result = await reconcileBankPayments({ currentDate: '2026-09-30', maxRecords: 1 }, {
    listBankSlipRecords: async () => [
      { state: 'ready', invoiceId: '11777', bank: 'bradesco', ourNumber: '00000021311' },
      { state: 'ready', invoiceId: '11778', bank: 'bradesco', ourNumber: '00000021311',
        reconciliation: { status: 'completed' } }
    ],
    getReconciliationCursor: async () => 0,
    saveReconciliationCursor: async () => {},
    bradescoConfig: {},
    listBradescoSettledBankSlips: async () => [],
    liquidate: async () => { liquidations += 1; }
  });
  assert.equal(result.settled, 0);
  assert.match(result.errors[0].message, /mais de uma fatura/);
  assert.equal(liquidations, 0);
});

test('tentativa incerta é reconferida na Brudam sem nova consulta ou POST bancário', async () => {
  let record = {
    state: 'ready', invoiceId: '11777', bank: 'bradesco',
    ourNumber: '00000021311', amount: 100,
    reconciliation: {
      status: 'submission_pending', bank: 'bradesco',
      reference: '00000021311', paidAt: '2026-09-29', paidAmount: 100,
      titleAmounts: [100], payerTaxIds: []
    }
  };
  let bankQueries = 0;
  let liquidations = 0;
  const result = await reconcileBankPayments({ currentDate: '2026-09-30' }, {
    listBankSlipRecords: async () => [record],
    getBankSlipRecord: async () => record,
    saveBankSlipRecord: async (_invoiceId, updated) => { record = updated; },
    claimReconciliationLock: async () => 'token',
    releaseReconciliationLock: async () => {},
    getReconciliationCursor: async () => 0,
    saveReconciliationCursor: async () => {},
    listBradescoSettledBankSlips: async () => { bankQueries += 1; return []; },
    fetchInvoices: async () => ({ invoices: [{ id: '11777', status: 1, balance: 0 }] }),
    liquidate: async () => { liquidations += 1; },
    removePending: async () => {},
    markBillingEventCompleted: async () => {}
  });
  assert.equal(result.alreadySettled, 1);
  assert.equal(record.reconciliation.status, 'completed');
  assert.equal(bankQueries, 0);
  assert.equal(liquidations, 0);
});

test('tentativa Itaú antiga pendente só confere a Brudam e nunca repete a baixa', async () => {
  for (const brudamStatus of [0, 1]) {
    let saved;
    let liquidations = 0;
    const record = {
      state: 'ready', invoiceId: '11838', bank: 'itau', amount: 128.81,
      beneficiaryId: '060200166662', wallet: '109', ourNumber: '00011838',
      reconciliation: {
        status: 'submission_pending', bank: 'itau', paidAt: '2026-10-16',
        paidAmount: 128.81, paidAtSource: 'detection_date',
        paidAmountSource: 'itau_v2_payments'
      }
    };
    const dependencies = {
      claimReconciliationLock: async () => 'token',
      releaseReconciliationLock: async () => {},
      getBankSlipRecord: async () => record,
      fetchInvoices: async () => ({ invoices: [{
        id: '11838', status: brudamStatus, balance: brudamStatus ? 0 : 128.81
      }] }),
      saveBankSlipRecord: async (_invoiceId, updated) => { saved = updated; },
      liquidate: async () => { liquidations += 1; },
      removePending: async () => {},
      markBillingEventCompleted: async () => {}
    };
    if (brudamStatus === 1) {
      const result = await reconcilePaidRecord(record, record.reconciliation, dependencies);
      assert.equal(result.status, 'already_settled');
      assert.equal(saved.reconciliation.status, 'completed');
    } else {
      await assert.rejects(reconcilePaidRecord(record, record.reconciliation, dependencies),
        /Confira manualmente/);
      assert.equal(saved, undefined);
    }
    assert.equal(liquidations, 0);
  }
});

test('liberação pontual da 11838 mantém o agendador bloqueado e permite uma baixa manual', async () => {
  let liquidations = 0;
  let record = {
    state: 'ready', invoiceId: '11838', bank: 'itau', amount: 200,
    beneficiaryId: '150000052061', wallet: '109', ourNumber: '00011518',
    payer: { tax_id: '33378996846' }, createdAt: '2026-09-20T12:00:00Z',
    dueAt: '2026-10-10', yourNumber: 'FAT11518',
    reconciliation: {
      status: 'submission_pending', bank: 'itau', paidAt: '2026-09-29',
      paidAmount: 200, reference: '37393662-6632-3261-2d30-6662632d3464',
      attemptedAt: '2026-09-29T12:00:00Z', internalId: 789
    }
  };
  const dependencies = {
    env: { ITAU_RECONCILIATION_INVOICE_IDS: '11838' },
    claimReconciliationLock: async () => 'token',
    releaseReconciliationLock: async () => {},
    getBankSlipRecord: async () => record,
    saveBankSlipRecord: async (_invoiceId, updated) => { record = updated; },
    queryItauBankSlipDetail: async () => itauDetail(),
    itauConfig: { beneficiaryId: '150000052061', wallet: '109' },
    fetchInvoices: async () => ({ invoices: [{
      id: '11838', status: 0, balance: 200, internalId: 789
    }] }),
    liquidationSettings: () => ({ paymentMethodId: 2, bankAccountId: 6 }),
    liquidate: async () => {
      liquidations += 1;
      return { response: { ok: true, status: 200 },
        payload: { status: 1, data: { status: 1, ids: [789] } } };
    },
    removePending: async () => {},
    markBillingEventCompleted: async () => {}
  };
  const before = await previewItauReconciliation({
    invoiceId: '11838', currentDate: '2026-10-16'
  }, dependencies);
  assert.equal(before.status, 'manual_review');
  assert.equal(before.rearmAvailable, true);
  const released = await rearmItauReconciliation({
    invoiceId: '11838', currentDate: '2026-10-16'
  }, dependencies);
  assert.equal(released.status, 'rearmed');
  assert.equal(liquidations, 0);
  assert.equal(record.reconciliation.status, 'submission_pending');
  assert.equal(record.reconciliationAudit.previousAttempt.internalId, 789);
  assert.ok(record.reconciliation.manualRetryAuthorizedAt);
  await assert.rejects(reconcilePaidRecord(record, record.reconciliation, dependencies),
    /Confira manualmente/);
  assert.equal(liquidations, 0);
  const preview = await previewItauReconciliation({
    invoiceId: '11838', currentDate: '2026-10-16'
  }, dependencies);
  assert.equal(preview.status, 'eligible');
  assert.match(preview.message, /tentativa manual/);
  const result = await reconcileItauInvoice({
    invoiceId: '11838', currentDate: '2026-10-16'
  }, dependencies);
  assert.equal(result.status, 'liquidated');
  assert.equal(liquidations, 1);
  assert.equal(record.reconciliation.status, 'completed');
  assert.ok(record.reconciliationAudit.manualRetryAuthorizedAt);
});

test('liberação da 11838 falha se o ID interno da conta Itaú ainda estiver errado', async () => {
  let saved = false;
  const record = {
    state: 'ready', invoiceId: '11838', bank: 'itau', amount: 200,
    beneficiaryId: '150000052061', wallet: '109', ourNumber: '00011518',
    payer: { tax_id: '33378996846' }, createdAt: '2026-09-20T12:00:00Z',
    dueAt: '2026-10-10', yourNumber: 'FAT11518',
    reconciliation: {
      status: 'submission_pending', bank: 'itau', paidAt: '2026-09-29',
      paidAmount: 200, attemptedAt: '2026-09-29T12:00:00Z', internalId: 789
    }
  };
  await assert.rejects(rearmItauReconciliation({
    invoiceId: '11838', currentDate: '2026-10-16'
  }, {
    env: { ITAU_RECONCILIATION_INVOICE_IDS: '11838' },
    claimReconciliationLock: async () => 'token',
    releaseReconciliationLock: async () => {},
    getBankSlipRecord: async () => record,
    saveBankSlipRecord: async () => { saved = true; },
    queryItauBankSlipDetail: async () => itauDetail(),
    itauConfig: { beneficiaryId: '150000052061', wallet: '109' },
    fetchInvoices: async () => ({ invoices: [{
      id: '11838', status: 0, balance: 200, internalId: 789
    }] }),
    liquidationSettings: () => ({ paymentMethodId: 2, bankAccountId: 16666 })
  }), /ID interno da conta bancária/);
  assert.equal(saved, false);
});

test('recuperação da 11838 não pode ser autorizada pela segunda vez', async () => {
  let bankQueries = 0;
  await assert.rejects(rearmItauReconciliation({
    invoiceId: '11838', currentDate: '2026-10-16'
  }, {
    env: { ITAU_RECONCILIATION_INVOICE_IDS: '11838' },
    claimReconciliationLock: async () => 'token',
    releaseReconciliationLock: async () => {},
    getBankSlipRecord: async () => ({
      state: 'ready', invoiceId: '11838', bank: 'itau',
      reconciliation: { status: 'submission_pending' },
      reconciliationAudit: { manualRetryAuthorizedAt: '2026-10-16T12:00:00Z' }
    }),
    queryItauBankSlipDetail: async () => { bankQueries += 1; }
  }), /única liberação manual/);
  assert.equal(bankQueries, 0);
});
