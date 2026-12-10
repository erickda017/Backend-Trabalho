import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizarValor } from './valorMonetario.js';

test('normalizarValor aceita os formatos que aparecem nos boletos', () => {
  assert.equal(normalizarValor('100,20'), '100.20');
  assert.equal(normalizarValor('1.234,56'), '1234.56');
  assert.equal(normalizarValor('R$ 58,25'), '58.25');
  assert.equal(normalizarValor('100.20'), '100.20');
  assert.equal(normalizarValor('1.234'), '1234');
  assert.equal(normalizarValor('93'), '93');
  assert.equal(normalizarValor(93.24), '93.24');
});

test('normalizarValor: vazio limpa, lixo é descartado', () => {
  assert.equal(normalizarValor(null), null);
  assert.equal(normalizarValor(''), null);
  assert.equal(normalizarValor('abc'), undefined);
  assert.equal(normalizarValor('12,3,4'), undefined);
  assert.equal(normalizarValor({}), undefined);
});
