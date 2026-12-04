// Agregações calculadas NO BANCO (funções SQL da migration-35) com fallback automático para o caminho antigo
// (baixar linhas e somar em JS) enquanto a migration não tiver rodado -- o sistema continua funcionando nos dois casos.
//
// Por que existe: o PostgREST corta toda resposta em 1000 linhas; somar em JS dava número errado (e muito tráfego)
// assim que um operador passava disso. Aqui o banco devolve só os totais.
import { supabase } from './supabase.js';
import { buscarTodos } from './buscarTodos.js';
import { agregarContadores } from './agregarContadores.js';
import { logLimitado } from './log.js';

const AUSENTE_ATE = new Map(); // nome da função -> timestamp até quando nem tenta (migration não rodou)
const REVERIFICA_MS = 60_000;

/** Chama uma função SQL. Devolve `{ data }` ou `{ indisponivel: true }` (função ausente / erro): quem chama usa o fallback. */
export async function chamarRpc(nome, args, opcoes) {
  const ate = AUSENTE_ATE.get(nome);
  if (ate && Date.now() < ate) return { indisponivel: true };
  let r;
  try {
    r = await supabase.rpc(nome, args, opcoes);
  } catch (err) {
    r = { error: { code: 'EXCECAO', message: err?.message ?? String(err) } }; // rede caiu / cliente sem rpc: usa o caminho antigo
  }
  if (r.error) {
    AUSENTE_ATE.set(nome, Date.now() + REVERIFICA_MS);
    const ausente = r.error.code === 'PGRST202' || r.error.code === '42883';
    logLimitado(`rpc-${nome}`, ausente ? 'warn' : 'error',
      ausente ? `[agregacoes] função ${nome} não existe no banco (rode a migration-35); usando o caminho antigo.`
        : `[agregacoes] função ${nome} falhou (${r.error.code}): ${String(r.error.message).slice(0, 160)}; usando o caminho antigo.`);
    return { indisponivel: true };
  }
  return { data: r.data, count: r.count };
}

/** A função está marcada como ausente (migration não rodou)? Usado por rotas que montam a query sozinhas. */
export const rpcAusente = (nome) => Date.now() < (AUSENTE_ATE.get(nome) ?? 0);
export const marcarRpcAusente = (nome) => AUSENTE_ATE.set(nome, Date.now() + REVERIFICA_MS);
export const erroDeFuncaoAusente = (erro) => erro?.code === 'PGRST202' || erro?.code === '42883';

/** Só para testes: esquece que uma função estava ausente. */
export function __reiniciarRpc() {
  AUSENTE_ATE.clear();
}

const dividir = (lista, tamanho) => {
  const partes = [];
  for (let i = 0; i < lista.length; i += tamanho) partes.push(lista.slice(i, i + tamanho));
  return partes;
};

/**
 * Contadores de vários lotes de uma vez -> Map(envio_id -> contadores).
 * `numeroInvalidoSeparado: false` (supervisor): número inválido conta como falha, sem contador próprio.
 * Lote sem itens não aparece no Map (use `?? contadoresVazios`).
 */
export async function resumosDeEnvios(envioIds, { numeroInvalidoSeparado = true } = {}) {
  const mapa = new Map();
  if (!envioIds?.length) return mapa;

  const ajustar = (c) => {
    if (numeroInvalidoSeparado) return c;
    const { numeros_invalidos: invalidos = 0, ...resto } = c;
    return { ...resto, falhas: resto.falhas + invalidos };
  };

  const rpc = await chamarRpc('envio_resumos', { p_envio_ids: envioIds });
  if (!rpc.indisponivel) {
    for (const l of rpc.data || []) {
      mapa.set(l.envio_id, ajustar({
        total: Number(l.total), enviados: Number(l.enviados), entregues: Number(l.entregues), lidos: Number(l.lidos),
        falhas: Number(l.falhas), pendentes: Number(l.pendentes), cancelados: Number(l.cancelados),
        numeros_invalidos: Number(l.numeros_invalidos), ultimo_envio_em: l.ultimo_envio_em ?? null,
      }));
    }
    return mapa;
  }

  // Fallback: pagina TODOS os itens (antes truncava em 1000) e soma em JS.
  const itensPorEnvio = new Map();
  for (const lote of dividir(envioIds, 100)) {
    const { data, error } = await buscarTodos(() =>
      supabase.from('envio_itens').select('envio_id, status, status_entrega, enviado_em').in('envio_id', lote).order('id'));
    if (error) throw error;
    for (const item of data) {
      if (!itensPorEnvio.has(item.envio_id)) itensPorEnvio.set(item.envio_id, []);
      itensPorEnvio.get(item.envio_id).push(item);
    }
  }
  for (const [id, itens] of itensPorEnvio) {
    const ultimo = itens.reduce((m, i) => (i.enviado_em && (!m || i.enviado_em > m) ? i.enviado_em : m), null);
    mapa.set(id, { ...ajustar(agregarContadores(itens)), ultimo_envio_em: ultimo });
  }
  return mapa;
}

export const contadoresVazios = (numeroInvalidoSeparado = true) => ({
  total: 0, enviados: 0, entregues: 0, lidos: 0, falhas: 0, pendentes: 0, cancelados: 0,
  ...(numeroInvalidoSeparado ? { numeros_invalidos: 0 } : {}),
});

/** Contadores sem o campo auxiliar `ultimo_envio_em` (formato que as rotas devolvem no resumo do lote). */
export function soContadores(c) {
  if (!c) return c;
  const { ultimo_envio_em: _ignorado, ...resto } = c;
  return resto;
}

/**
 * Disparos recebidos + último envio dos clientes de UMA página -> Map(cliente_id -> { enviados, ultimo_em, ultimo_status }).
 * Fallback (sem a migration): consulta em blocos de 100 ids, filtrando o dono pelo join com envios -- nunca por lista de
 * ids de envios (que estourava a URL e, como o erro era ignorado, zerava a contagem em silêncio).
 */
export async function statsDisparoPorCliente(usuarioId, clienteIds) {
  const mapa = new Map();
  if (!clienteIds.length) return mapa;
  const rpc = await chamarRpc('clientes_stats_disparo', { p_usuario: usuarioId, p_cliente_ids: clienteIds });
  if (rpc.indisponivel) {
    for (const bloco of dividir(clienteIds, 100)) {
      const { data, error } = await buscarTodos(() =>
        supabase.from('envio_itens')
          .select('cliente_id, status, status_entrega, enviado_em, created_at, envios!inner(usuario_id)')
          .eq('envios.usuario_id', usuarioId).in('cliente_id', bloco).order('id'));
      if (error) throw error;
      for (const item of data) {
        const atual = mapa.get(item.cliente_id) ?? { enviados: 0, ultimo_em: null, ultimo_status: null, _criado: '' };
        if (item.status === 'enviado') atual.enviados += 1;
        if (item.created_at > atual._criado) {
          atual._criado = item.created_at;
          atual.ultimo_em = item.enviado_em || item.created_at;
          atual.ultimo_status = item.status_entrega || item.status;
        }
        mapa.set(item.cliente_id, atual);
      }
    }
    for (const v of mapa.values()) delete v._criado;
    return mapa;
  }
  for (const l of rpc.data || []) {
    mapa.set(l.cliente_id, {
      enviados: Number(l.enviados),
      ultimo_em: l.ultimo_enviado_em || l.ultimo_created_at || null,
      ultimo_status: l.ultimo_status_entrega || l.ultimo_status || null,
    });
  }
  return mapa;
}
