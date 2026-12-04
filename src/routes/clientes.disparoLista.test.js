// Disparo: lista crua / números colados / planilha NÃO exigem cliente pré-cadastrado -- o que falta é cadastrado na hora
// e o que já existe é só localizado (sem duplicar). Banco em memória, sem rede.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

process.env.SUPABASE_URL = 'http://supabase.local';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'chave-de-teste';

const { default: express } = await import('express');
const { __usarClienteDeTeste } = await import('../lib/supabase.js');
const { criarSupabaseFalso } = await import('../lib/email/supabaseFalso.js');
const { default: rotaClientes } = await import('./clientes.routes.js');

const RESTRICOES = {
  clientes: [
    (l, n) => l.usuario_id === n.usuario_id && l.telefone === n.telefone && l.campanha === n.campanha,
    (l, n) => n.numero_contrato && l.usuario_id === n.usuario_id && l.numero_contrato === n.numero_contrato,
  ],
};
const cli = (o) => ({ usuario_id: 'u1', campanha: 'cobranca', ...o });

async function servidor(clientes = []) {
  const db = criarSupabaseFalso({ tabelas: { clientes, faturas_pendentes: [], pix_extracoes: [] }, restricoes: RESTRICOES });
  __usarClienteDeTeste(db);
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = { id: 'u1' }; next(); });
  app.use('/api/clientes', rotaClientes);
  const srv = http.createServer(app);
  await new Promise((r) => srv.listen(0, r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const post = async (caminho, corpo) => {
    const r = await fetch(base + caminho, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(corpo) });
    return { status: r.status, json: await r.json() };
  };
  return { db, post, fechar: () => srv.close() };
}

const LISTA = [
  'FULANO DE TAL', '111222', 'CPF 111.111.111-11', '11988881111', 'Fatura 1', 'R$ 100,00',
  '',
  'BELTRANO SA', '333444', 'CPF 222.222.222-22', '21977772222', 'Fatura 1', 'R$ 50,00',
].join('\n');

test('Colar lista: quem não está cadastrado é cadastrado e entra no lote; quem já existe só é localizado (sem duplicar)', async () => {
  const s = await servidor([cli({ id: 'c-fulano', nome: 'FULANO DE TAL', telefone: '5511988881111', numero_contrato: '111222' })]);
  try {
    const r = await s.post('/api/clientes/identificar-lista', { texto: LISTA, cadastrar_novos: true });
    assert.equal(r.status, 200);
    assert.equal(r.json.encontrados.length, 2);
    assert.equal(r.json.cadastrados, 1);
    const novo = r.json.encontrados.find((e) => e.novo);
    assert.equal(novo.cliente_nome, 'BELTRANO SA');
    assert.equal(novo.cliente_telefone, '5521977772222');
    assert.deepEqual(r.json.nao_encontrados, []);
    assert.equal(s.db.__dados.clientes.length, 2, 'só o Beltrano foi criado');
    const criado = s.db.__dados.clientes.find((c) => c.nome === 'BELTRANO SA');
    assert.equal(criado.usuario_id, 'u1');
    assert.equal(criado.campanha ?? 'cobranca', 'cobranca');
    // Repetir a mesma lista não cria nada de novo e devolve os mesmos 2 clientes
    const de_novo = await s.post('/api/clientes/identificar-lista', { texto: LISTA, cadastrar_novos: true });
    assert.equal(de_novo.json.cadastrados, 0);
    assert.equal(de_novo.json.encontrados.length, 2);
    assert.equal(s.db.__dados.clientes.length, 2);
  } finally { s.fechar(); }
});

test('Colar lista SEM cadastrar_novos continua sem efeito colateral (comportamento de antes)', async () => {
  const s = await servidor([]);
  try {
    const r = await s.post('/api/clientes/identificar-lista', { texto: LISTA });
    assert.equal(r.json.encontrados.length, 0);
    assert.equal(r.json.nao_encontrados.length, 2);
    assert.equal(s.db.__dados.clientes.length, 0);
  } finally { s.fechar(); }
});

test('Colar lista: telefone que já existe em OUTRO cadastro (nome diferente) usa esse cadastro em vez de duplicar', async () => {
  const s = await servidor([cli({ id: 'c-outro', nome: 'OUTRO NOME', telefone: '5521977772222' })]);
  try {
    const r = await s.post('/api/clientes/identificar-lista', { texto: LISTA, cadastrar_novos: true });
    const beltrano = r.json.encontrados.find((e) => e.cliente_id === 'c-outro');
    assert.ok(beltrano, 'localizou pelo telefone');
    assert.equal(r.json.cadastrados, 1, 'só o Fulano é novo');
    assert.equal(s.db.__dados.clientes.length, 2);
  } finally { s.fechar(); }
});

test('Colar números: cadastra os que faltam (nome provisório), localiza os existentes (inclusive com/sem 9º dígito) e não duplica', async () => {
  const s = await servidor([
    cli({ id: 'c1', nome: 'JOÃO', telefone: '5511988881111' }),
    cli({ id: 'c2', nome: 'MARIA ANTIGA', telefone: '551187654321' }), // cadastro antigo, sem o 9
  ]);
  try {
    const r = await s.post('/api/clientes/resolver-telefones', { telefones: ['(11) 98888-1111', '11987654321', '21 97777-2222', '21977772222', 'lixo'] });
    assert.equal(r.status, 200);
    assert.equal(r.json.itens.length, 3);
    assert.equal(r.json.criados, 1);
    assert.equal(r.json.existentes, 2);
    assert.equal(r.json.repetidos, 1);
    assert.deepEqual(r.json.invalidos, ['lixo']);
    const ids = r.json.itens.map((i) => i.cliente_id);
    assert.ok(ids.includes('c1') && ids.includes('c2'));
    const novo = r.json.itens.find((i) => i.criado);
    assert.equal(novo.nome, 'Cliente (21) 97777-2222');
    assert.equal(s.db.__dados.clientes.length, 3);
    assert.equal(s.db.__dados.clientes.find((c) => c.id === novo.cliente_id).telefone, '5521977772222');
    // idempotente
    const de_novo = await s.post('/api/clientes/resolver-telefones', { telefones: ['21977772222'] });
    assert.equal(de_novo.json.criados, 0);
    assert.equal(de_novo.json.itens[0].cliente_id, novo.cliente_id);
    assert.equal(s.db.__dados.clientes.length, 3);
  } finally { s.fechar(); }
});

test('Colar números: lista sem número válido => 400; importar-lista (planilha) devolve o id de cada linha, novo ou existente', async () => {
  const s = await servidor([cli({ id: 'c1', nome: 'JOÃO', telefone: '5511988881111' })]);
  try {
    assert.equal((await s.post('/api/clientes/resolver-telefones', { telefones: ['abc', '123'] })).status, 400);
    const r = await s.post('/api/clientes/importar-lista', { itens: [
      { nome: 'JOÃO', numero: '5511988881111', valor: 10, arquivo: '' },
      { nome: 'NOVA PESSOA', numero: '5531966665555', valor: 20, arquivo: '' },
      { nome: '', numero: '5531900000000', arquivo: '' },
    ] });
    assert.equal(r.status, 201);
    assert.equal(r.json.criados, 1);
    assert.equal(r.json.ja_existiam, 1);
    assert.equal(r.json.erros.length, 1);
    assert.equal(r.json.clientes[0].cliente_id, 'c1');
    assert.equal(r.json.clientes[0].criado, false);
    assert.equal(r.json.clientes[1].criado, true);
    assert.ok(r.json.clientes[1].cliente_id);
    assert.equal(r.json.clientes[2].cliente_id, null);
  } finally { s.fechar(); }
});
