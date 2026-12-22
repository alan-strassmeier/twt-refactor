const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Run the actual front-end handlers without fetching data or sending any e-mail.
class Element {
  constructor(tag = 'div') {
    this.tagName = tag;
    this.children = [];
    this.dataset = {};
    this.listeners = {};
    this.checked = false;
    this.disabled = false;
    this.classes = new Set();
    this.classList = {
      add: value => this.classes.add(value), remove: value => this.classes.delete(value),
      toggle: (value, enabled) => enabled ? this.classes.add(value) : this.classes.delete(value)
    };
  }
  setAttribute(name, value) { this[name] = value; }
  addEventListener(name, listener) { this.listeners[name] = listener; }
  append(...nodes) { nodes.forEach(node => this.appendChild(node)); }
  appendChild(node) { node.parent = this; this.children.push(node); return node; }
  replaceChildren(...nodes) { this.children = []; this.append(...nodes); }
  querySelectorAll(selector) {
    const result = [];
    for (const child of this.children) {
      if (selector === '[data-joint-invoice-id]' && child.dataset.jointInvoiceId) result.push(child);
      if (selector === '[data-joint-cte-invoice-id]' && child.dataset.jointCteInvoiceId) result.push(child);
      result.push(...child.querySelectorAll(selector));
    }
    return result;
  }
  closest(tag) { return this.tagName === tag ? this : this.parent?.closest(tag); }
  focus() {}
  scrollIntoView() { this.scrolledIntoView = true; }
}

const setup = (request = () => assert.fail('Selection must not make network requests')) => {
  const nodes = new Map();
  const document = {
    getElementById: id => {
      if (!nodes.has(id)) nodes.set(id, new Element());
      return nodes.get(id);
    },
    querySelectorAll: () => [], createElement: tag => new Element(tag),
    addEventListener() {}, body: new Element('body')
  };
  const source = fs.readFileSync(path.join(__dirname, '../faturamento/cobranca.js'), 'utf8')
    .replace(/\}\)\(\);\s*$/, 'globalThis.jointTest = { state, elements, renderJointPreview, updateJointSelection, selectedJointInvoices, selectedJointDownloadInvoices, loadJointCteNumbers, searchJointCte, selectNonMatchingJointCtes }; })();');
  const sandbox = { document, window: { addEventListener() {} }, URLSearchParams, Intl, console,
    fetch: request };
  vm.runInNewContext(source, sandbox);
  return sandbox.jointTest;
};

const preview = () => ({ company: { name: 'Empresa de teste', cnpj: '12345678000199' },
  recipients: [{ email: 'test@example.com' }], invoices: ['101', '102', '103'].map(id => ({
    id, balance: 10, proof: 'confirmed', snapshot: {}, issuedAt: '2026-12-01', dueAt: '2026-12-10'
  })) });
const ids = invoices => Array.from(invoices, invoice => invoice.id);
const summaryText = api => api.elements.jointTotal.textContent.replace(/\u00a0/g, ' ');

test('checkboxes substituem as ações de ignorar e ficam na coluna Envio', () => {
  const api = setup();
  api.renderJointPreview(preview());
  assert.equal(api.elements.jointRows.children[0].children.length, 6);
  assert.equal(api.elements.jointRows.querySelectorAll('[data-joint-invoice-id]').length, 3);
  assert.equal(api.elements.jointSelectAll.checked, true);
  assert.equal(api.elements.jointSelectAll.indeterminate, false);
  assert.equal(api.elements.jointSendButton.textContent, 'Enviar selecionadas');
});

test('coluna CT-e mostra todos os números sem confundir minuta com CT-e', () => {
  const api = setup();
  const data = preview();
  data.invoices[0].cteNumbers = ['15385-0', '15432-0'];
  data.invoices[1].cteNumbers = [];
  data.invoices[2].cteLookupFailed = true;
  api.renderJointPreview(data);
  const rows = api.elements.jointRows.children;
  assert.equal(rows[0].children[1].textContent, '15385-0, 15432-0');
  assert.equal(rows[1].children[1].textContent, 'Não identificado');
  assert.equal(rows[2].children[1].textContent, 'Consulta indisponível');
  assert.deepEqual(ids(api.selectedJointInvoices()), ['101', '102', '103']);
});

test('CT-es carregam em segundo plano sem recriar linhas ou alterar a seleção e o total', async () => {
  let resolve;
  const api = setup(async (url, options) => {
    assert.match(url, /route=joint-billing-ctes/);
    assert.deepEqual(JSON.parse(options.body).invoices.map(item => item.id), ['101', '102', '103']);
    return new Promise(done => { resolve = done; });
  });
  const data = preview();
  api.renderJointPreview(data);
  const row = api.elements.jointRows.children[0];
  const checkbox = api.elements.jointRows.querySelectorAll('[data-joint-invoice-id]')[0];
  checkbox.checked = false;
  checkbox.listeners.change();
  const before = summaryText(api);
  const loading = api.loadJointCteNumbers(data);
  resolve({ ok: true, headers: { get: () => 'application/json' }, json: async () => ({
    invoices: [{ id: '101', cteNumbers: ['15444-0'] }, { id: '102', cteNumbers: [] },
      { id: '103', cteNumbers: ['15432-0', '15385-0'] }]
  }) });
  await loading;
  assert.equal(api.elements.jointRows.children[0], row);
  assert.equal(row.children[1].textContent, '15444-0');
  assert.equal(api.elements.jointRows.children[1].children[1].textContent, 'Não identificado');
  assert.deepEqual(ids(api.selectedJointInvoices()), ['102', '103']);
  assert.equal(summaryText(api), before);
});

test('falha de CT-es não bloqueia envio nem muda o resumo financeiro', async () => {
  const api = setup(async () => { throw new Error('R2 indisponível'); });
  const data = preview();
  api.renderJointPreview(data);
  await api.loadJointCteNumbers(data);
  assert.equal(api.elements.jointRows.children[0].children[1].textContent, 'Consulta indisponível');
  assert.equal(api.elements.jointSendButton.disabled, false);
  assert.deepEqual(ids(api.selectedJointInvoices()), ['101', '102', '103']);
});

test('pesquisa exata por CT-e seleciona a fatura, rola até ela e preserva outras seleções', () => {
  const api = setup();
  const data = preview();
  data.invoices[0].cteNumbers = ['15444-0', '15385-0'];
  data.invoices[1].cteNumbers = ['154440-0'];
  data.invoices[2].cteNumbers = [];
  api.state.jointExcludedIds.add('101');
  api.state.jointExcludedIds.add('103');
  api.renderJointPreview(data);
  api.elements.jointCteSearchInput.value = '00015444';
  api.searchJointCte();
  assert.deepEqual(ids(api.selectedJointInvoices()), ['101', '102']);
  assert.equal(api.elements.jointRows.children[0].scrolledIntoView, true);
  assert.equal(api.elements.jointRows.children[0].classes.has('joint-billing-cte-match'), true);
  assert.match(api.elements.jointCteSearchResult.textContent, /Fatura 101 localizada e selecionada/);
  assert.match(summaryText(api), /R\$ 20,00/);
  api.elements.jointCteSearchInput.value = '15385-0';
  api.searchJointCte();
  assert.deepEqual(ids(api.selectedJointInvoices()), ['101', '102']);
});

test('CT-e em várias faturas pede escolha em vez de marcar todas automaticamente', () => {
  const api = setup();
  const data = preview();
  data.invoices.forEach(invoice => { invoice.cteNumbers = ['15385-0']; api.state.jointExcludedIds.add(invoice.id); });
  api.renderJointPreview(data);
  api.elements.jointCteSearchInput.value = '15385';
  api.searchJointCte();
  assert.deepEqual(ids(api.selectedJointInvoices()), []);
  const result = api.elements.jointCteSearchResult.children;
  assert.match(result[0].textContent, /3 faturas/);
  result[2].listeners.click();
  assert.deepEqual(ids(api.selectedJointInvoices()), ['102']);
});

test('pesquisa por CT-e não contorna bloqueio nem seleciona envio de resultado incerto', () => {
  const api = setup();
  const data = preview();
  Object.assign(data.invoices[0], { cteNumbers: ['15444-0'], blocked: true, blockKind: 'manual' });
  Object.assign(data.invoices[1], { cteNumbers: ['15385-0'], sendReview: true });
  data.invoices.forEach(invoice => api.state.jointExcludedIds.add(invoice.id));
  api.renderJointPreview(data);
  api.elements.jointCteSearchInput.value = '15444';
  api.searchJointCte();
  assert.equal(api.elements.jointSendButton.disabled, true);
  assert.match(api.elements.jointCteSearchResult.textContent, /bloqueio de envio permanece/);
  api.elements.jointCteSearchInput.value = '15385-0';
  api.searchJointCte();
  assert.equal(api.state.jointExcludedIds.has('102'), true);
  assert.match(api.elements.jointCteSearchResult.textContent, /não pode ser selecionada/);
});

test('pesquisa distingue carregamento, falha, ausência e formato inválido sem alterar seleção', () => {
  const api = setup();
  const data = preview();
  api.renderJointPreview(data);
  api.elements.jointCteSearchInput.value = '15444';
  api.searchJointCte();
  assert.match(api.elements.jointCteSearchResult.textContent, /ainda estão carregando/);
  data.invoices.forEach(invoice => { invoice.cteLookupFailed = true; });
  api.searchJointCte();
  assert.match(api.elements.jointCteSearchResult.textContent, /Algumas consultas.*falharam/);
  data.invoices.forEach(invoice => { invoice.cteLookupFailed = false; invoice.cteNumbers = ['15444-1']; });
  api.elements.jointCteSearchInput.value = '15444-0';
  api.searchJointCte();
  assert.match(api.elements.jointCteSearchResult.textContent, /não encontrado nas faturas listadas/);
  api.elements.jointCteSearchInput.value = '<script>15444</script>';
  api.searchJointCte();
  assert.match(api.elements.jointCteSearchResult.textContent, /Informe o número completo/);
  assert.deepEqual(ids(api.selectedJointInvoices()), ['101', '102', '103']);
});

test('pesquisa vários CT-es separados por vírgula, espaço, ponto e vírgula e quebra de linha', () => {
  const api = setup();
  const data = preview();
  data.invoices.forEach((invoice, i) => {
    invoice.cteNumbers = [['15444-0', '15555-0'], ['15432-0'], ['15385-0']][i];
    api.state.jointExcludedIds.add(invoice.id);
  });
  api.renderJointPreview(data);
  api.elements.jointCteSearchInput.value = '15444, 15432-0;\n15385\t15555 00015444 - 00';
  api.searchJointCte();
  assert.deepEqual(ids(api.selectedJointInvoices()), ['101', '102', '103']);
  assert.match(api.elements.jointCteSearchResult.children[0].textContent, /3 fatura.*101, 102, 103/);
  assert.match(summaryText(api), /R\$ 30,00/);
  assert.ok(api.elements.jointRows.children.every(row => row.classes.has('joint-billing-cte-match')));
});

test('pesquisa múltipla conserva seleções anteriores e informa ausentes e inválidos sem perder válidos', () => {
  const api = setup();
  const data = preview();
  data.invoices[0].cteNumbers = ['15444-0'];
  data.invoices[1].cteNumbers = ['15432-0'];
  data.invoices[2].cteNumbers = [];
  api.state.jointExcludedIds.add('101');
  api.state.jointExcludedIds.add('103');
  api.renderJointPreview(data);
  api.elements.jointCteSearchInput.value = '15444 154440 <script> 15444-1';
  api.searchJointCte();
  assert.deepEqual(ids(api.selectedJointInvoices()), ['101', '102']);
  const messages = api.elements.jointCteSearchResult.children.map(item => item.textContent).join('\n');
  assert.match(messages, /não encontrado.*154440, 15444-1/);
  assert.match(messages, /inválida.*<script>/);
  assert.match(messages, /Nenhum e-mail foi enviado/);
});

test('pesquisa múltipla preserva escolhas ambíguas e recusa resultados incertos', () => {
  const api = setup();
  const data = preview();
  data.invoices[0].cteNumbers = ['15444-0'];
  Object.assign(data.invoices[1], { cteNumbers: ['15385-0'], sendReview: true });
  Object.assign(data.invoices[2], { cteNumbers: ['15385-0'], blocked: true, blockKind: 'manual' });
  data.invoices.forEach(invoice => api.state.jointExcludedIds.add(invoice.id));
  api.renderJointPreview(data);
  api.elements.jointCteSearchInput.value = '15444,15385';
  api.searchJointCte();
  assert.deepEqual(ids(api.selectedJointInvoices()), ['101']);
  const buttons = api.elements.jointCteSearchResult.children.filter(item => item.tagName === 'button');
  assert.equal(buttons[0].disabled, true);
  buttons[0].listeners.click();
  assert.equal(api.state.jointExcludedIds.has('102'), true);
  buttons[1].listeners.click();
  assert.deepEqual(ids(api.selectedJointInvoices()), ['101', '103']);
  assert.equal(api.elements.jointSendButton.disabled, true);
  assert.match(buttons[1].textContent, /fatura 103 selecionada/);
  assert.ok(api.elements.jointCteSearchResult.children.length > 1, 'Mantém o resumo e as escolhas');
});

test('pesquisa múltipla informa vínculos pendentes e limita entradas sem alterar seleção', () => {
  const api = setup();
  const data = preview();
  data.invoices[0].cteNumbers = ['15444-0'];
  api.renderJointPreview(data);
  api.elements.jointCteSearchInput.value = '15444 15385';
  api.searchJointCte();
  assert.ok(api.elements.jointCteSearchResult.children.some(item => /ainda estão carregando/.test(item.textContent)));
  data.invoices.forEach(invoice => { invoice.cteLookupFailed = true; });
  api.searchJointCte();
  assert.ok(api.elements.jointCteSearchResult.children.some(item => /consultas.*falharam/.test(item.textContent)));
  api.elements.jointCteSearchInput.value = Array(501).fill('15444').join(',');
  api.searchJointCte();
  assert.match(api.elements.jointCteSearchResult.textContent, /até 500/);
  assert.deepEqual(ids(api.selectedJointInvoices()), ['101', '102', '103']);
});

test('não correspondentes substitui a seleção, desmarca coincidências e atualiza total e cabeçalho', () => {
  const api = setup();
  const data = preview();
  data.invoices[0].cteNumbers = ['15444-0', '15385-0'];
  data.invoices[1].cteNumbers = ['15432-0'];
  data.invoices[2].cteNumbers = ['154440-0'];
  api.state.jointExcludedIds.add('102');
  api.state.jointExcludedIds.add('103');
  api.renderJointPreview(data);
  api.elements.jointCteSearchInput.value = '00015444-00';
  api.elements.jointSelectNonMatchingCtes.listeners.click();
  assert.deepEqual(ids(api.selectedJointInvoices()), ['102', '103']);
  assert.deepEqual(ids(api.selectedJointDownloadInvoices()), ['102', '103']);
  assert.equal(api.elements.jointSelectAll.checked, false);
  assert.equal(api.elements.jointSelectAll.indeterminate, true);
  assert.match(summaryText(api), /2 selecionada.*R\$ 20,00/);
  assert.match(api.elements.jointCteSearchResult.textContent, /1 fatura.*correspondente.*desmarcada/);
});

test('não correspondentes exclui qualquer coincidência da lista, inclusive CT-e presente em várias faturas', () => {
  const api = setup();
  const data = preview();
  data.invoices[0].cteNumbers = ['15444-0'];
  data.invoices[1].cteNumbers = ['15444-0', '15432-0'];
  data.invoices[2].cteNumbers = ['15385-0'];
  api.renderJointPreview(data);
  api.elements.jointCteSearchInput.value = '15444,15444;\n15432-0';
  api.selectNonMatchingJointCtes();
  assert.deepEqual(ids(api.selectedJointInvoices()), ['103']);
  assert.match(api.elements.jointCteSearchResult.textContent, /2 fatura.*correspondente.*desmarcada/);
  api.elements.jointCteSearchInput.value = '15444 15432 15385';
  api.selectNonMatchingJointCtes();
  assert.deepEqual(ids(api.selectedJointInvoices()), []);
  assert.equal(api.elements.jointSendButton.disabled, true);
});

test('não correspondentes não presume ausência de CT-e ainda carregando, vazio ou com falha', () => {
  const api = setup();
  const data = preview();
  data.invoices[0].cteNumbers = ['15432-0'];
  data.invoices[1].cteNumbers = [];
  api.renderJointPreview(data);
  api.elements.jointCteSearchInput.value = '15444';
  api.selectNonMatchingJointCtes();
  assert.deepEqual(ids(api.selectedJointInvoices()), ['101']);
  assert.match(api.elements.jointCteSearchResult.textContent, /2 fatura.*sem CT-e confirmado/);
  Object.assign(data.invoices[2], { cteNumbers: ['15385-0'], cteLookupFailed: true });
  api.selectNonMatchingJointCtes();
  assert.deepEqual(ids(api.selectedJointInvoices()), ['101']);
});

test('não correspondentes respeita bloqueios e exclui envio em conferência', () => {
  const api = setup();
  const data = preview();
  Object.assign(data.invoices[0], { cteNumbers: ['15432-0'], blocked: true, blockKind: 'manual' });
  Object.assign(data.invoices[1], { cteNumbers: ['15385-0'], sendReview: true });
  data.invoices[2].cteNumbers = ['15444-0'];
  api.renderJointPreview(data);
  api.elements.jointCteSearchInput.value = '15444';
  api.selectNonMatchingJointCtes();
  assert.deepEqual(ids(api.selectedJointInvoices()), ['101']);
  assert.equal(api.elements.jointSendButton.disabled, true);
  assert.match(api.elements.jointCteSearchResult.textContent, /bloqueio de envio permanece.*101/);
  assert.match(api.elements.jointCteSearchResult.textContent, /envio em conferência ficaram desmarcadas/);
});

test('não correspondentes não muda a seleção com entrada vazia, inválida, extensa ou durante operação', () => {
  const api = setup();
  const data = preview();
  data.invoices.forEach(invoice => { invoice.cteNumbers = ['15432-0']; });
  api.state.jointExcludedIds.add('102');
  api.renderJointPreview(data);
  for (const value of ['', '15444 abc', '0', Array(501).fill('15444').join(',')]) {
    api.elements.jointCteSearchInput.value = value;
    api.selectNonMatchingJointCtes();
    assert.deepEqual(ids(api.selectedJointInvoices()), ['101', '103']);
    assert.match(api.elements.jointCteSearchResult.textContent, /seleção não foi alterada/);
  }
  api.elements.jointCteSearchInput.value = '15432';
  api.state.loading = true;
  api.selectNonMatchingJointCtes();
  assert.deepEqual(ids(api.selectedJointInvoices()), ['101', '103']);
});

test('seleção individual atualiza contagem, download e estado intermediário sem recriar linhas', () => {
  const api = setup();
  api.renderJointPreview(preview());
  const firstRow = api.elements.jointRows.children[0];
  const checkbox = api.elements.jointRows.querySelectorAll('[data-joint-invoice-id]')[0];
  checkbox.checked = false;
  checkbox.listeners.change();
  assert.deepEqual(ids(api.selectedJointInvoices()), ['102', '103']);
  assert.deepEqual(ids(api.selectedJointDownloadInvoices()), ['102', '103']);
  assert.equal(api.elements.jointSelectAll.checked, false);
  assert.equal(api.elements.jointSelectAll.indeterminate, true);
  assert.match(api.elements.jointTotal.textContent, /2 selecionada/);
  assert.equal(api.elements.jointRows.children[0], firstRow);
  checkbox.checked = true;
  checkbox.listeners.change();
  assert.equal(api.elements.jointSelectAll.checked, true);
});

test('cabeçalho desmarca e seleciona todas, desabilitando envio quando a seleção está vazia', () => {
  const api = setup();
  api.renderJointPreview(preview());
  api.elements.jointSelectAll.checked = false;
  api.elements.jointSelectAll.listeners.change();
  assert.deepEqual(ids(api.selectedJointInvoices()), []);
  assert.equal(api.elements.jointSendButton.disabled, true);
  assert.equal(api.elements.jointDownloadButton.disabled, true);
  api.elements.jointSelectAll.checked = true;
  api.elements.jointSelectAll.listeners.change();
  assert.deepEqual(ids(api.selectedJointInvoices()), ['101', '102', '103']);
  assert.equal(api.elements.jointSendButton.disabled, false);
});

test('faturas já enviadas continuam sujeitas à confirmação para reenvio', () => {
  const api = setup();
  const data = preview();
  data.invoices[0].jointSent = true;
  api.renderJointPreview(data);
  assert.deepEqual(ids(api.selectedJointInvoices(false)), ['102', '103']);
  assert.deepEqual(ids(api.selectedJointInvoices(true)), ['101', '102', '103']);
  assert.equal(api.elements.jointSelectAll.checked, true);
});

test('seleção não ignora bloqueios e não libera resultados incertos', () => {
  const api = setup();
  const data = preview();
  data.invoices[0].blocked = true;
  data.invoices[0].blockKind = 'manual';
  data.invoices[1].sendReview = true;
  api.state.jointExcludedIds.add('102');
  api.renderJointPreview(data);
  assert.equal(api.elements.jointSendButton.disabled, true);
  const [blocked, review] = api.elements.jointRows.querySelectorAll('[data-joint-invoice-id]');
  assert.equal(review.disabled, true);
  api.elements.jointSelectAll.checked = true;
  api.elements.jointSelectAll.listeners.change();
  assert.equal(api.state.jointExcludedIds.has('102'), true);
  blocked.checked = false;
  blocked.listeners.change();
  assert.deepEqual(ids(api.selectedJointInvoices(true)), ['103']);
  assert.equal(api.elements.jointSendButton.disabled, false);
});

test('carregamento trava seleção e lista vazia desabilita o cabeçalho', () => {
  const api = setup();
  api.renderJointPreview(preview());
  api.state.loading = true;
  api.updateJointSelection();
  assert.equal(api.elements.jointSelectAll.disabled, true);
  assert.ok(api.elements.jointRows.querySelectorAll('[data-joint-invoice-id]').every(input => input.disabled));
  api.elements.jointSelectAll.checked = false;
  api.elements.jointSelectAll.listeners.change();
  assert.deepEqual(ids(api.selectedJointInvoices()), ['101', '102', '103']);
  api.state.loading = false;
  api.renderJointPreview({ ...preview(), invoices: [] });
  assert.equal(api.elements.jointSelectAll.checked, false);
  assert.equal(api.elements.jointSelectAll.disabled, true);
});

test('nova tentativa mantém o rótulo Enviar selecionadas e a seleção anterior', () => {
  const api = setup();
  const data = preview();
  data.invoices[0].prepareError = 'HTTP 429';
  api.state.jointExcludedIds.add('103');
  api.state.jointSendRetry = true;
  api.renderJointPreview(data);
  assert.equal(api.elements.jointSendButton.textContent, 'Enviar selecionadas');
  assert.match(api.elements.jointSendButton.title, /Tentar novamente/);
  assert.deepEqual(ids(api.selectedJointInvoices()), ['101', '102']);
});

test('total acompanha seleção individual, nenhuma e todas sem incluir desmarcadas', () => {
  const api = setup();
  const data = preview();
  data.invoices.forEach((invoice, index) => { invoice.balance = [10.25, 20.5, 30.75][index]; });
  api.renderJointPreview(data);
  assert.match(summaryText(api), /Total selecionado confirmado: R\$ 61,50/);
  const inputs = api.elements.jointRows.querySelectorAll('[data-joint-invoice-id]');
  inputs[1].checked = false;
  inputs[1].listeners.change();
  assert.match(summaryText(api), /2 selecionada.*Total selecionado confirmado: R\$ 41,00/);
  api.elements.jointSelectAll.checked = false;
  api.elements.jointSelectAll.listeners.change();
  assert.match(summaryText(api), /0 selecionada.*Total selecionado: R\$ 0,00/);
  api.elements.jointSelectAll.checked = true;
  api.elements.jointSelectAll.listeners.change();
  assert.match(summaryText(api), /3 selecionada.*Total selecionado confirmado: R\$ 61,50/);
});

test('valores preliminares e desconhecidos desmarcados não afetam o total selecionado', () => {
  const api = setup();
  const data = preview();
  Object.assign(data.invoices[1], { balance: null, listedBalance: 50, unverified: true });
  Object.assign(data.invoices[2], { balance: null, listedBalance: null, unverified: true });
  api.renderJointPreview(data);
  assert.match(summaryText(api), /Total selecionado preliminar parcial: R\$ 60,00/);
  const inputs = api.elements.jointRows.querySelectorAll('[data-joint-invoice-id]');
  for (const input of inputs.slice(1)) { input.checked = false; input.listeners.change(); }
  assert.match(summaryText(api), /1 selecionada.*Total selecionado confirmado: R\$ 10,00/);
  assert.doesNotMatch(summaryText(api), /preliminar|parcial/);
});

test('não apresenta total conhecido se todas as selecionadas têm saldo indisponível', () => {
  const api = setup();
  const data = preview();
  data.invoices.forEach(invoice => { invoice.balance = null; invoice.listedBalance = null; });
  api.renderJointPreview(data);
  assert.match(summaryText(api), /Total selecionado indisponível/);
  assert.doesNotMatch(summaryText(api), /R\$/);
});

test('valor de fatura já enviada só entra no total enquanto sua checkbox está marcada', () => {
  const api = setup();
  const data = preview();
  Object.assign(data.invoices[0], { jointSent: true, balance: 45 });
  api.renderJointPreview(data);
  assert.match(summaryText(api), /R\$ 65,00/);
  const input = api.elements.jointRows.querySelectorAll('[data-joint-invoice-id]')[0];
  input.checked = false;
  input.listeners.change();
  assert.match(summaryText(api), /R\$ 20,00/);
});
