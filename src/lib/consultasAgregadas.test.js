import test from 'node:test';
import assert from 'node:assert/strict';

process.env.SUPABASE_URL = 'http://supabase.local';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'chave-de-teste';
const { __usarClienteDeTeste } = await import('./supabase.js');
const { criarSupabaseFalso } = await import('./email/supabaseFalso.js');
const { chamarRpc, rpcAusente, __reiniciarRpc, resumosDeEnvios } = await import('./consultasAgregadas.js');

test('chamarRpc: função ausente (PGRST202) vira { indisponivel } e não é tentada de novo dentro da janela', async () => {
  __reiniciarRpc();
  let chamadas = 0;
  __usarClienteDeTeste({ rpc: async () => { chamadas++; return { data: null, error: { code: 'PGRST202', message: 'nao existe' } }; } });
  assert.deepEqual(await chamarRpc('envio_resumos', {}), { indisponivel: true });
  assert.deepEqual(await chamarRpc('envio_resumos', {}), { indisponivel: true });
  assert.equal(chamadas, 1);
  assert.equal(rpcAusente('envio_resumos'), true);
  __reiniciarRpc();
});

test('chamarRpc: exceção (cliente sem rpc / rede) também cai no fallback em vez de derrubar a rota', async () => {
  __reiniciarRpc();
  __usarClienteDeTeste({ rpc: async () => { throw new Error('socket hang up'); } });
  assert.deepEqual(await chamarRpc('qualquer', {}), { indisponivel: true });
  __reiniciarRpc();
});

test('resumosDeEnvios sem a função SQL: soma em JS pelos itens, com contadores corretos e ultimo_envio_em', async () => {
  __reiniciarRpc();
  const falso = criarSupabaseFalso({ tabelas: { envio_itens: [
    { id: 1, envio_id: 'e1', status: 'enviado', status_entrega: 'lido', enviado_em: '2026-12-01T10:00:00Z' },
    { id: 2, envio_id: 'e1', status: 'enviado', status_entrega: 'entregue', enviado_em: '2026-12-01T11:00:00Z' },
    { id: 3, envio_id: 'e1', status: 'erro', status_entrega: null, enviado_em: null },
    { id: 4, envio_id: 'e1', status: 'pendente', status_entrega: null, enviado_em: null },
  ] } });
  __usarClienteDeTeste(falso); // o falso não tem rpc -> TypeError -> fallback
  const m = await resumosDeEnvios(['e1']);
  const c = m.get('e1');
  assert.equal(c.total, 4);
  assert.equal(c.enviados, 2);
  assert.equal(c.entregues, 2);
  assert.equal(c.lidos, 1);
  assert.equal(c.falhas, 1);
  assert.equal(c.pendentes, 1);
  assert.equal(c.ultimo_envio_em, '2026-12-01T11:00:00Z');
  __reiniciarRpc();
});
