const test = require('node:test');
const assert = require('node:assert/strict');
const store = require('../server/faturamento/cobranca-store');
const { registerCompany, fetchCompany } = require('../server/faturamento/cobranca-brudam-contacts');
const { companyLookupPath } = require('../server/faturamento/brudam');

const CPF = '11144477735';
const maskedCpf = '111.444.777-35';

const memoryCommand = () => {
  const records = new Map();
  return async (name, ...args) => {
    if (name === 'GET') return '2';
    if (name === 'EVAL') return 0;
    if (name === 'HGET') return records.get(args[1]) || null;
    if (name === 'HSETNX') {
      if (records.has(args[1])) return 0;
      records.set(args[1], args[2]);
      return 1;
    }
    if (name === 'HSET') { records.set(args[1], args[2]); return 1; }
    if (name === 'HDEL') return records.delete(args[1]) ? 1 : 0;
    throw new Error(`Comando inesperado: ${name}`);
  };
};

test('cadastro normaliza CPF e CNPJ com ou sem máscara e rejeita tamanho incorreto', () => {
  assert.equal(store.normalizedCategory({ cnpj: maskedCpf, name: 'Pessoa teste' }).cnpj, CPF);
  assert.equal(store.normalizedCategory({ cnpj: CPF, name: 'Pessoa teste' }).cnpj, CPF);
  assert.equal(store.normalizedCategory({ cnpj: '11.280.282/0001-44', name: 'Empresa' }).cnpj, '11280282000144');
  assert.equal(store.requiredCnpj('012.345.678-90'), '01234567890');
  for (const invalid of ['', '123', '123456789012', '123456789012345']) {
    assert.throws(() => store.normalizedCategory({ cnpj: invalid, name: 'Teste' }), { statusCode: 422 });
  }
});

test('CPF permite criar, editar, gerenciar contatos e excluir sem duplicar cadastro', async () => {
  const command = memoryCommand();
  await store.createCategory({ cnpj: maskedCpf, name: 'Pessoa original' }, command);
  await assert.rejects(store.createCategory({ cnpj: CPF, name: 'Duplicada' }, command),
    error => error.statusCode === 409 && /CPF já está cadastrado/.test(error.message));
  const { contact } = await store.saveContact(CPF, { firstName: 'Contato', email: 'teste@example.com' }, command);
  await store.saveCategory({ cnpj: maskedCpf, name: 'Pessoa editada', billingMethod: 'ted_doc' }, command);
  const saved = await store.getCategory(maskedCpf, command);
  assert.equal(saved.name, 'Pessoa editada');
  assert.equal(saved.contacts.length, 1);
  await store.setContactEnabled(CPF, contact.id, false, command);
  assert.equal((await store.getCategory(CPF, command)).contacts[0].enabled, false);
  await store.deleteContact(CPF, contact.id, command);
  assert.equal((await store.getCategory(CPF, command)).contacts.length, 0);
  assert.equal(await store.deleteCategory(maskedCpf, command), true);
  assert.equal(await store.getCategory(CPF, command), null);
});

test('cadastro por CPF consulta vínculo exato da Brudam e importa contatos desabilitados', async () => {
  const command = memoryCommand();
  const result = await registerCompany({ cnpj: maskedCpf, name: '', billingMethod: 'ted_doc' }, {
    store: {
      getCategory: document => store.getCategory(document, command),
      createCategory: input => store.createCategory(input, command),
      mergeContacts: (document, inputs) => store.mergeContacts(document, inputs, command)
    },
    get: async url => {
      assert.equal(url, `/cadastro/empresas?cnpj=${CPF}`);
      return { response: { ok: true }, payload: { status: 1, data: [
        { cpf: '22233344455', nome: 'Outra pessoa', xGrupo: [] },
        { cpf: CPF, nome: 'Pessoa teste', xGrupo: [{ xNome: 'Contato', email: 'teste@example.com' }] }
      ] } };
    }
  });
  assert.equal(result.category.cnpj, CPF);
  assert.equal(result.category.name, 'Pessoa teste');
  assert.equal(result.imported, 1);
  assert.equal(result.category.contacts[0].enabled, false);
});

test('bloqueia CPF repetido antes da consulta remota e não aceita cadastro de outro documento', async () => {
  await assert.rejects(registerCompany({ cnpj: maskedCpf }, {
    store: { getCategory: async () => ({ cnpj: CPF }) },
    get: async () => assert.fail('Não deve consultar CPF duplicado')
  }), error => error.statusCode === 409 && /CPF já está cadastrado/.test(error.message));
  await assert.rejects(fetchCompany(CPF, async () => ({ response: { ok: true },
    payload: { status: 1, data: [{ cpf: '22233344455', nome: 'Outra pessoa' }] }
  })), { statusCode: 404 });
  assert.equal(companyLookupPath({ cnpj: maskedCpf }), `/cadastro/empresas?cnpj=${CPF}`);
  assert.equal(companyLookupPath({ cnpj: '123' }), '');
});
