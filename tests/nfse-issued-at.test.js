const assert = require('node:assert/strict');
const test = require('node:test');
const { safeDpsIssuedAt, DPS_CLOCK_MARGIN_MS } = require('../server/faturamento/nfse-issued-at');
const { dateTimeInZone } = require('../server/faturamento/nfse-xml');

test('nova DPS usa dois minutos de margem sem alterar o instante recebido', () => {
  const now = new Date('2026-12-15T21:39:13Z');
  const issuedAt = safeDpsIssuedAt('2026-12-15', now);
  assert.equal(DPS_CLOCK_MARGIN_MS, 120000);
  assert.equal(now.toISOString(), '2026-12-15T21:39:13.000Z');
  assert.equal(dateTimeInZone(issuedAt), '2026-12-15T18:37:13-03:00');
});

test('virada UTC preserva o dia local de São Paulo', () => {
  assert.equal(dateTimeInZone(safeDpsIssuedAt('2026-12-15', new Date('2026-12-16T01:00:00Z'))),
    '2026-12-15T21:58:00-03:00');
});

test('não recua emissão para antes da competência: aguarda janela segura', () => {
  assert.throws(() => safeDpsIssuedAt('2026-12-16', new Date('2026-12-16T03:01:59Z')),
    (error) => error.statusCode === 503 && /sem alterar a competência/.test(error.message));
  assert.equal(dateTimeInZone(safeDpsIssuedAt('2026-12-16', new Date('2026-12-16T03:02:00Z'))),
    '2026-12-16T00:00:00-03:00');
});

test('competência antiga permite emissão com margem na virada do dia', () => {
  assert.equal(dateTimeInZone(safeDpsIssuedAt('2026-12-15', new Date('2026-12-16T03:00:30Z'))),
    '2026-12-15T23:58:30-03:00');
});

test('competência futura e relógio inválido não produzem DPS', () => {
  assert.throws(() => safeDpsIssuedAt('2026-12-17', new Date('2026-12-16T15:00:00Z')),
    (error) => error.statusCode === 503);
  assert.throws(() => safeDpsIssuedAt('2026-12-15', new Date('invalid')), /Horário.*inválido/);
});
