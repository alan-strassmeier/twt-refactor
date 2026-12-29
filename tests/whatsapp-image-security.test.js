'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { gzipSync } = require('node:zlib');
const bwipjs = require('bwip-js');
const sharp = require('sharp');
const { validateProofImage, readBarcode, enhanceForBarcode } = require('../server/whatsapp/barcode');
const { processingFailureMessage } = require('../server/whatsapp/processor');

const SYNTHETIC_KEY = '1'.repeat(44);
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10" fill="white"/></svg>');
const barcode = () => bwipjs.toBuffer({ bcid: 'code128', text: SYNTHETIC_KEY,
  scale: 3, height: 18, padding: 15, backgroundcolor: 'FFFFFF' });

test('rejeita SVG, XML/SVG, SVG comprimido e outros dados sem tentar decodificá-los', async () => {
  for (const input of [SVG, Buffer.concat([Buffer.from('<?xml version="1.0"?>'), SVG]),
    gzipSync(SVG), Buffer.from(SVG.toString(), 'utf16le'), Buffer.from('not an image'), null]) {
    assert.throws(() => validateProofImage(input), error =>
      error.code === 'UNSUPPORTED_PROOF_IMAGE' && error.statusCode === 422);
    await assert.rejects(readBarcode(input), { code: 'UNSUPPORTED_PROOF_IMAGE' });
    await assert.rejects(enhanceForBarcode(input), { code: 'UNSUPPORTED_PROOF_IMAGE' });
  }
});

test('bloqueio nativo de SVG permanece mesmo fora da validação dos comprovantes', async () => {
  await assert.rejects(sharp(SVG).png().toBuffer(), /blocked|unsupported|not supported|svg/i);
});

test('preserva chave de 44 dígitos em PNG, JPEG e WebP', async () => {
  const png = await barcode();
  for (const input of [png, await sharp(png).jpeg({ quality: 90 }).toBuffer(),
    await sharp(png).webp({ lossless: true }).toBuffer()]) {
    validateProofImage(input);
    const result = await readBarcode(input);
    assert.equal(result?.text, SYNTHETIC_KEY);
    assert.equal(result?.format, 'Code128');
  }
});

test('mantém leitura de código girado e imagem normalizada', async () => {
  const png = await barcode();
  for (const angle of [90, 180, 270]) {
    const rotated = await sharp(png).rotate(angle).png().toBuffer();
    assert.equal((await readBarcode(rotated))?.text, SYNTHETIC_KEY);
  }
  const enhanced = await enhanceForBarcode(png);
  assert.equal((await readBarcode(enhanced))?.text, SYNTHETIC_KEY);
});

test('continua lendo as duas fotos de exemplo do comprovante, sem consultar a Brudam', async () => {
  let expected;
  for (const file of ['comprovante-exemplo.jpeg', 'comprovante-exemplo-5b4e9145.jpeg']) {
    const result = await readBarcode(fs.readFileSync(path.join(__dirname, '../assets/whatsapp', file)));
    assert.match(result?.text || '', /^\d{44}$/);
    assert.equal(result?.format, 'Code128');
    if (expected) assert.equal(result.text, expected);
    expected = result.text;
  }
});

test('orienta enviar uma foto permitida quando o formato é recusado', () => {
  let error;
  try { validateProofImage(SVG); } catch (cause) { error = cause; }
  assert.match(processingFailureMessage(error, 'fallback'), /JPEG, PNG ou WebP/);
});
