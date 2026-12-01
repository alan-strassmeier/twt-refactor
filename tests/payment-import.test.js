const test = require('node:test');
const assert = require('node:assert/strict');
const {
  excelDate,
  dateStyleIndexesFrom,
  parseReference,
  spreadsheetDate,
  parsePaymentWorksheet
} = require('../server/faturamento/payment-import-xlsx');
const {
  isWhiteMartinsCategory,
  analyzePaymentImport,
  checkPaymentImportInvoice,
  approveCandidate
} = require('../server/faturamento/payment-import');

test('formato monetário com letras no locale não converte valores pagos em datas', () => {
  const styles = dateStyleIndexesFrom(new Map([['xl/styles.xml', Buffer.from(`
    <styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
      <numFmts><numFmt numFmtId="164" formatCode="[&gt;0]_([$R$-1ACDCB]* #,##0.00_);[&lt;0]_([$R$-1ACDCB]* \\(#,##0.00\\)"/>
      <numFmt numFmtId="165" formatCode="dd/mm/yyyy"/>
      <numFmt numFmtId="166" formatCode="0.00 &quot;USD&quot;"/></numFmts>
      <cellXfs><xf numFmtId="164"/><xf numFmtId="14"/><xf numFmtId="165"/><xf numFmtId="166"/></cellXfs>
    </styleSheet>` )]]));
  assert.deepEqual([...styles], [1, 2]);
  const result = parsePaymentWorksheet(`<worksheet><sheetData>
    <row r="1"><c r="A1" t="inlineStr"><is><t>Referência</t></is></c>
      <c r="B1" t="inlineStr"><is><t>Vencimento</t></is></c>
      <c r="C1" t="inlineStr"><is><t>Valor pago</t></is></c></row>
    <row r="2"><c r="A2"><v>15242</v></c><c r="B2" s="1"><v>46357</v></c>
      <c r="C2" s="0"><v>88.74</v></c></row>
    </sheetData></worksheet>`, [], styles);
  assert.equal(result.rows[0].amount, 88.74);
  assert.equal(result.rows[0].paymentDate, '2026-12-01');
});

test('leitor reconhece as colunas da planilha de pagamentos sem perder CNPJ e referência', () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
    <worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
      <sheetData>
        <row r="1">
          <c r="A1" t="inlineStr"><is><t>Nº ID fiscal 1</t></is></c>
          <c r="B1" t="inlineStr"><is><t>Nome 1</t></is></c>
          <c r="C1" t="inlineStr"><is><t>Fornecedor</t></is></c>
          <c r="D1" t="inlineStr"><is><t>Referência</t></is></c>
          <c r="E1" t="inlineStr"><is><t>Vencim.em</t></is></c>
          <c r="F1" t="inlineStr"><is><t>Montante em MI</t></is></c>
        </row>
        <row r="2">
          <c r="A2" t="inlineStr"><is><t>97434690000129</t></is></c>
          <c r="B2" t="inlineStr"><is><t>DSL</t></is></c>
          <c r="C2" t="inlineStr"><is><t>10021598</t></is></c>
          <c r="D2" t="inlineStr"><is><t>15005-0</t></is></c>
          <c r="E2"><v>46286</v></c>
          <c r="F2"><v>88.75</v></c>
        </row>
      </sheetData>
    </worksheet>`;
  const parsed = parsePaymentWorksheet(xml);
  assert.equal(parsed.rows.length, 1);
  assert.deepEqual(parsed.rows[0], {
    row: 2,
    supplierTaxId: '97434690000129',
    supplierName: 'DSL',
    vendor: '10021598',
    reference: '15005-0',
    cteNumber: '15005',
    paymentDate: '2026-09-21',
    amount: 88.75
  });
  assert.equal(excelDate(46286), '2026-09-21');
  assert.equal(spreadsheetDate('29/09/2026'), '2026-09-29');
  assert.equal(spreadsheetDate('31/02/2026'), '');
  assert.deepEqual(parseReference('001505-0'), { source: '001505-0', cteNumber: '1505' });
});

test('escopo da importação aceita apenas categoria identificada como White Martins', () => {
  assert.equal(isWhiteMartinsCategory({
    cnpj: '35820448009516',
    name: 'BAU EDITADA',
    whiteMartins: true
  }), true);
  assert.equal(isWhiteMartinsCategory({
    cnpj: '35820448009516',
    name: 'BAU WHITE MARTINS GASES',
    whiteMartins: false
  }), false);
});

test('análise gradual preserva aptas e repete somente consultas com erro', async () => {
  const group = { match: { invoiceId: '12001', clientCnpj: '35820448006339', transportReferences: ['15001'] },
    rows: [{ row: 2, cteNumber: '15001', paymentDate: '2026-12-01', amount: 100 }] };
  const record = { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', expiresAt: '2099-12-01T00:00:00Z', summary: {},
    candidates: [{ invoiceId: '12000', status: 'ready', eligible: true, importedAmount: 50 },
      { invoiceId: '12001', clientCnpj: group.match.clientCnpj, status: 'analysis_pending', eligible: false, analysisGroup: group }] };
  let fail = true;
  const queried = [];
  const dependencies = { getImport: async () => record, saveImport: async () => {},
    fetchInvoices: async ({ id }) => {
      queried.push(id);
      if (fail) throw Object.assign(new Error('limite'), { statusCode: 429 });
      return { invoices: [{ id, internalId: 123, status: 0, balance: 100, clientDocument: group.match.clientCnpj }] };
    } };
  const input = { importId: record.id, invoiceId: '12001' };
  await checkPaymentImportInvoice(input, dependencies);
  assert.equal(record.candidates[0].status, 'ready');
  assert.equal(record.candidates[1].status, 'analysis_error');
  assert.equal(record.candidates[1].eligible, false);
  assert.match(record.candidates[1].reason, /429/);
  fail = false;
  await checkPaymentImportInvoice(input, dependencies);
  assert.equal(record.candidates[1].status, 'ready');
  assert.equal(record.summary.eligibleAmount, 150);
  await checkPaymentImportInvoice(input, dependencies);
  assert.deepEqual(queried, ['12001', '12001']);
});

test('análise inicial salva a fila sem consultar o financeiro ou executar baixas', async () => {
  let saved;
  const record = await analyzePaymentImport({ filename: 'pagamentos.xlsx', deferChecks: true }, {
    parseXlsx: () => ({ rows: [{ row: 2, cteNumber: '15001', reference: '15001-0',
      paymentDate: '2026-12-01', amount: 100 }], errors: [] }),
    listCategories: async () => [{ cnpj: '35820448006339', whiteMartins: true }],
    findMatches: async () => [{ reference: '15001', invoiceId: '12001',
      clientCnpj: '35820448006339', transportReferences: ['15001'] }],
    fetchInvoices: async () => { throw new Error('Não deve consultar nesta etapa'); },
    liquidate: async () => { throw new Error('Não deve liquidar durante análise'); },
    saveImport: async (value) => { saved = value; }
  });
  assert.equal(saved.id, record.id);
  assert.equal(record.candidates[0].status, 'analysis_pending');
  assert.equal(record.candidates[0].eligible, false);
  assert.equal(record.summary.eligibleInvoices, 0);
});

test('análise usa Vencimento como data de pagamento e ignora diferença para o vencimento da fatura', async () => {
  let saved;
  const record = await analyzePaymentImport({
    filename: 'pagamentos.xlsx',
    fileBase64: 'ignorado'
  }, {
    parseXlsx: () => ({
      rows: [{
        row: 2,
        supplierTaxId: '97434690000129',
        reference: '15342-0',
        cteNumber: '15342',
        paymentDate: '2026-09-29',
        amount: 1385.65
      }],
      errors: []
    }),
    listCategories: async () => [{
      cnpj: '41870054000276',
      name: 'White Martins Cariacica',
      whiteMartins: true
    }],
    findMatches: async () => [{
      reference: '15342',
      invoiceId: '11840',
      clientCnpj: '41870054000276',
      invoice: { issuerCnpj: '97434690000129', dueAt: '2026-10-13' },
      transportReferences: ['15342']
    }],
    fetchInvoices: async () => ({ invoices: [{
      id: '11840',
      internalId: 84583298,
      client: 'White Martins Cariacica',
      clientDocument: '41870054000276',
      dueAt: '2026-10-13',
      total: 1385.65,
      balance: 1385.65,
      status: 0
    }] }),
    saveImport: async (value) => { saved = value; }
  });
  assert.equal(record.summary.eligibleInvoices, 1);
  assert.equal(record.candidates[0].invoiceId, '11840');
  assert.equal(record.candidates[0].eligible, true);
  assert.equal(record.candidates[0].paymentDate, '2026-09-29');
  assert.deepEqual(record.settings, {
    paymentMethodId: 16,
    bankAccountId: 6
  });
  assert.equal(saved.id, record.id);
});

test('aprovação reconfere a fatura e usa os IDs internos atuais mesmo em importação antiga', async () => {
  const calls = { completed: [], released: 0, removed: 0 };
  const result = await approveCandidate({
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    scope: { cnpjs: ['41870054000276'] },
    settings: { paymentMethodId: 4, bankAccountId: 16666 }
  }, {
    invoiceId: '11840',
    clientCnpj: '41870054000276',
    paymentDate: '2026-09-29',
    importedAmount: 1385.65
  }, {
    claimApproval: async () => true,
    releaseApproval: async () => { calls.released += 1; },
    fetchInvoices: async () => ({ invoices: [{
      id: '11840', internalId: 84583298, clientDocument: '41870054000276',
      balance: 1385.65, status: 0
    }] }),
    liquidate: async (path, body) => {
      calls.path = path;
      calls.body = body;
      return {
        response: { ok: true, status: 200 },
        payload: { status: 1, data: { status: 1, ids: [84583298] } }
      };
    },
    recordLiquidation: async (entry) => { calls.log = entry; },
    removePending: async () => { calls.removed += 1; },
    markCompleted: async (event) => { calls.completed.push(event); }
  });
  assert.equal(result.status, 'liquidated');
  assert.equal(calls.path, '/financeiro/liquidar/lancamento');
  assert.deepEqual(calls.body, {
    documentos: [{
      id_lancamento: 84583298,
      data_pagamento: '2026-09-29',
      forma_pagamento: 16,
      data_credito_debito: '2026-09-29',
      valor_juros: 0,
      valor_liquidado: 1385.65,
      conta_bancaria: 6
    }]
  });
  assert.equal(calls.removed, 1);
  assert.equal(calls.log.invoiceId, '11840');
  assert.equal(calls.log.paidAt, '2026-09-29');
  assert.equal(calls.log.amount, 1385.65);
  assert.deepEqual(calls.completed.sort(), ['initial', 'overdue', 'reminder']);
  assert.equal(calls.released, 1);
});

test('aprovação nunca envia liquidação quando a fatura já está liquidada', async () => {
  let liquidations = 0;
  const result = await approveCandidate({
    id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    scope: { cnpjs: ['41870054000276'] },
    settings: { paymentMethodId: 4, bankAccountId: 16666 }
  }, {
    invoiceId: '11840', clientCnpj: '41870054000276', paymentDate: '2026-09-29', importedAmount: 1385.65
  }, {
    claimApproval: async () => true,
    releaseApproval: async () => {},
    fetchInvoices: async () => ({ invoices: [{
      id: '11840', internalId: 84583298, clientDocument: '41870054000276',
      balance: 0, status: 1
    }] }),
    liquidate: async () => { liquidations += 1; },
    removePending: async () => {},
    markCompleted: async () => {}
  });
  assert.equal(result.status, 'already_settled');
  assert.equal(liquidations, 0);
});
