import test from 'node:test';
import assert from 'node:assert/strict';

process.env.SUPABASE_URL = 'http://supabase.local';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'chave-de-teste';
const { __usarClienteDeTeste } = await import('./supabase.js');
const { extracoesParaPlanilha } = await import('./extracoesPlanilha.js');
const { cpfParaGravar } = await import('./cpfPix.js');

// Cliente Supabase mínimo: devolve linhas fixas, e erro quando o select pede uma coluna que o "banco" não tem.
function clienteComLinhas(linhas, { semColunaCpf = false } = {}) {
  const consulta = (colunas) => {
    let filtro = () => true;
    const q = {
      not: (c) => { if (c === 'codigo') filtro = (l) => l.codigo != null; return q; },
      is: (c) => { if (c === 'codigo') filtro = (l) => l.codigo == null; return q; },
      order: () => q, range: () => q, limit: () => q,
      then: (ok, err) => Promise.resolve(
        semColunaCpf && /(^|, )cpf(,|$)/.test(colunas)
          ? { data: null, error: { code: '42703', message: 'column pix_extracoes.cpf does not exist' } }
          : { data: linhas.filter(filtro), error: null },
      ).then(ok, err),
    };
    return q;
  };
  return { from: () => ({ select: consulta }) };
}

test('extracoesParaPlanilha: usa o CPF do PDF; na falta, o do cliente vinculado; só dígitos', async () => {
  __usarClienteDeTeste(clienteComLinhas([
    { arquivo: 'a.pdf', nome: 'A', codigo: '1', vencimento: '10/11/2026', pix_code: '000201A', usuario_id: 'u', criado_em: '2026-12-01', cpf: '***.456.789-**', clientes: { cpf: '111.222.333-44' } },
    { arquivo: 'b.pdf', nome: 'B', codigo: '2', vencimento: '10/11/2026', pix_code: '000201B', usuario_id: 'u', criado_em: '2026-12-01', cpf: null, clientes: { cpf: '111.222.333-44' } },
    { arquivo: 'c.pdf', nome: 'C', codigo: '3', vencimento: '10/11/2026', pix_code: '000201C', usuario_id: 'u', criado_em: '2026-12-01', cpf: null, clientes: null },
  ]));
  const r = await extracoesParaPlanilha();
  assert.deepEqual(r.map((e) => e.cpf), ['456789', '11122233344', null]);
  assert.ok(r.every((e) => !('clientes' in e)), 'não vaza o objeto do join');
});

test('extracoesParaPlanilha: também traz (como dica) os PDFs extraídos SEM Código lido', async () => {
  __usarClienteDeTeste(clienteComLinhas([
    { arquivo: 'a.pdf', nome: 'A', codigo: '1', vencimento: '10/11/2026', pix_code: '000201A', usuario_id: 'u', criado_em: '2026-12-01', clientes: null },
    { arquivo: 'MARIA.pdf', nome: null, codigo: null, vencimento: null, pix_code: '000201M', usuario_id: 'u', criado_em: '2026-12-01', clientes: null },
  ]));
  const r = await extracoesParaPlanilha();
  assert.deepEqual(r.map((e) => e.arquivo), ['a.pdf', 'MARIA.pdf']);
  assert.equal(r[1].codigo, null);
});

test('extracoesParaPlanilha: banco sem a coluna cpf (migration-36 não rodou) não quebra a planilha', async () => {
  __usarClienteDeTeste(clienteComLinhas([
    { arquivo: 'a.pdf', nome: 'A', codigo: '1', vencimento: '10/11/2026', pix_code: '000201A', usuario_id: 'u', criado_em: '2026-12-01', clientes: { cpf: '12345678901' } },
  ], { semColunaCpf: true }));
  const r = await extracoesParaPlanilha();
  assert.equal(r.length, 1);
  assert.equal(r[0].cpf, '12345678901');
});

test('cpfParaGravar: só dígitos, 6 a 14', () => {
  assert.equal(cpfParaGravar('411.101.368-62'), '41110136862');
  assert.equal(cpfParaGravar('***.456.789-**'), '456789');
  assert.equal(cpfParaGravar('12345'), null);
  assert.equal(cpfParaGravar('1'.repeat(15)), null);
  assert.equal(cpfParaGravar(null), null);
});
