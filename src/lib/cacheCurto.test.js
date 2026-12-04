import test from 'node:test';
import assert from 'node:assert/strict';
import { cacheCurto, invalidarCache } from './cacheCurto.js';

test('cacheCurto: reaproveita dentro do TTL e junta chamadas simultâneas numa busca só', async () => {
  let buscas = 0;
  const buscar = async () => { buscas++; await new Promise((r) => setTimeout(r, 10)); return { n: buscas }; };
  const [a, b] = await Promise.all([cacheCurto('t:a', 1000, buscar), cacheCurto('t:a', 1000, buscar)]);
  assert.equal(buscas, 1);
  assert.equal(a, b);
  assert.equal((await cacheCurto('t:a', 1000, buscar)).n, 1);
});

test('cacheCurto: erro não fica em cache; invalidarCache por prefixo força nova busca; TTL expira', async () => {
  let falhar = true;
  await assert.rejects(cacheCurto('t:b', 1000, async () => { if (falhar) throw new Error('x'); return 1; }));
  falhar = false;
  assert.equal(await cacheCurto('t:b', 1000, async () => 2), 2);
  invalidarCache('t:');
  assert.equal(await cacheCurto('t:b', 1000, async () => 3), 3);
  assert.equal(await cacheCurto('t:c', 5, async () => 'velho'), 'velho');
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(await cacheCurto('t:c', 5, async () => 'novo'), 'novo');
});
