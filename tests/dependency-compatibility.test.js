'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { X509Certificate, createPrivateKey } = require('node:crypto');
const forge = require('node-forge');
const nodemailer = require('nodemailer');
const { SignedXml } = require('xml-crypto');
const { PDFDocument } = require('pdf-lib');
const { certificateMaterialFromPfx } = require('../server/faturamento/nfse-config');
const { buildDpsXml, signDpsXml } = require('../server/faturamento/nfse-xml');
const { FISCAL_STANDARD } = require('../server/faturamento/nfse');
const { EVENT_TYPES, sendBillingEmail, sendJointBillingEmail } = require('../server/faturamento/cobranca-email');

const config = { fromName: 'Teste local', fromEmail: 'billing@example.invalid', alertEmail: 'ops@example.invalid' };
const contact = { firstName: 'Pessoa teste', email: 'recipient@example.invalid' };
const data = { invoice: { id: '901', dueAt: '2026-12-01', total: 231, balance: 231,
  payment: { type: 'ted_doc' } }, client: { name: 'White Martins Unidade Teste', document: '12345678000190' },
  shipments: [{ cte: '11111' }] };

const pdfBytes = async () => {
  const pdf = await PDFDocument.create(); pdf.addPage(); return Buffer.from(await pdf.save());
};

// streamTransport só monta MIME em memória; não abre SMTP, não resolve DNS e
// não envia nada aos destinatários fictícios. Nenhum processador/fila é chamado.
const memoryTransport = () => {
  const mime = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: 'unix',
    disableFileAccess: true, disableUrlAccess: true });
  const messages = [];
  return { messages, sendMail: async options => {
    assert.equal(options.disableFileAccess, true);
    assert.equal(options.disableUrlAccess, true);
    const rendered = await mime.sendMail(options);
    assert.ok(Buffer.isBuffer(rendered.message));
    messages.push({ options, rendered });
    return { ...rendered, accepted: [], rejected: [] };
  } };
};

test('certificado A1 sintético continua legível e assinatura DPS é verificada localmente', () => {
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey; cert.serialNumber = '01';
  cert.validity.notBefore = new Date('2026-01-01T00:00:00Z');
  cert.validity.notAfter = new Date('2030-01-01T00:00:00Z');
  cert.setSubject([{ name: 'commonName', value: 'Synthetic compatibility test' }]);
  cert.setIssuer(cert.subject.attributes); cert.sign(keys.privateKey, forge.md.sha256.create());
  const p12 = forge.pkcs12.toPkcs12Asn1(keys.privateKey, cert, 'test-only-passphrase', { algorithm: '3des' });
  const material = certificateMaterialFromPfx(Buffer.from(forge.asn1.toDer(p12).getBytes(), 'binary'),
    'test-only-passphrase');
  assert.ok(new X509Certificate(material.certificatePem).checkPrivateKey(createPrivateKey(material.privateKeyPem)));
  const { xml } = buildDpsXml({ fiscal: { ...FISCAL_STANDARD, environmentType: '2',
    series: '81001', applicationVersion: 'TWT_TEST' },
    client: { document: '52998224725', name: 'Pessoa teste', municipalityCode: '4314902',
      zipCode: '91040621', street: 'Rua de teste', number: '1', district: 'Centro' },
    invoice: { id: '901', competence: '2026-12-01', amount: 231, description: 'Teste local' },
    dpsNumber: 1, issuedAt: new Date('2026-12-02T12:00:00Z') });
  const signed = signDpsXml(xml, material);
  const signature = signed.match(/<Signature\b[\s\S]*?<\/Signature>/)?.[0];
  assert.ok(signature);
  // O verificador já inclui Id nos atributos padrão; não duplicá-lo na lista.
  const verifier = new SignedXml({ publicCert: material.certificatePem });
  verifier.loadSignature(signature);
  assert.equal(verifier.checkSignature(signed), true);
  assert.match(signed, /<dCompet>2026-12-01<\/dCompet>/);
});

test('Nodemailer corrigido monta os três eventos individuais e anexos apenas em memória', async () => {
  const transport = memoryTransport(), pdf = await pdfBytes();
  for (const event of [EVENT_TYPES.initial, EVENT_TYPES.reminder, EVENT_TYPES.overdue]) {
    await sendBillingEmail({ event, data, contact, invoicePdf: pdf, dactePdf: pdf, config, transport });
  }
  assert.equal(transport.messages.length, 3);
  for (const { options, rendered } of transport.messages) {
    assert.match(options.subject, /11111/);
    assert.doesNotMatch(options.subject, /901/);
    assert.equal(options.attachments.length, 2);
    assert.ok(rendered.message.toString().includes('application/pdf'));
    assert.deepEqual(rendered.envelope.to, [contact.email]);
  }
});

test('cobrança conjunta mantém CT-es selecionados, total, cópia e PDF consolidado sem SMTP', async () => {
  const transport = memoryTransport(), pdf = await pdfBytes();
  await sendJointBillingEmail({ config, transport, recipients: [contact],
    companyName: 'Pessoa teste', targetCompanyName: 'White Martins Unidade Teste',
    invoices: [{ id: '901', cteNumbers: ['11111'], overdueDays: 3 },
      { id: '902', cteNumbers: ['22222'], overdueDays: 2 }],
    paymentMethod: 'TED/DOC', totalBalance: 231, clientReference: 'local-test-reference',
    attachments: [{ filename: 'fatura-901.pdf', content: pdf }, { filename: 'fatura-902.pdf', content: pdf }] });
  const { options, rendered } = transport.messages[0];
  assert.match(options.subject, /11111.*22222/);
  assert.doesNotMatch(options.text, /901|902/);
  assert.match(options.text, /231,00/);
  assert.equal(options.cc, config.alertEmail);
  assert.equal(options.attachments.length, 1);
  assert.equal((await PDFDocument.load(options.attachments[0].content)).getPageCount(), 2);
  assert.deepEqual(rendered.envelope.to, [contact.email, config.alertEmail]);
});

test('adaptador Vercel continua importável com waitUntil atualizado sem invocar webhook', async () => {
  const functions = await import('@vercel/functions');
  assert.equal(typeof functions.waitUntil, 'function');
  const adapter = await import('../api/whatsapp.mjs');
  assert.equal(typeof adapter.default.fetch, 'function');
});

test('lockfile mantém versões fora das faixas vulneráveis corrigidas', () => {
  const packages = require('../package-lock.json').packages;
  const semver = require('semver');
  for (const [name, minimum] of Object.entries({ 'node-forge': '1.6.0', nodemailer: '10.6.11',
    '@vercel/functions': '3.13.0', zod: '4.6.6', 'cross-spawn': '7.1.1', sharp: '0.35.6', semver: '7.8.6' })) {
    assert.ok(semver.gte(packages[`node_modules/${name}`].version, minimum), name);
  }
});
