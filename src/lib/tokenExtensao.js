// Token da extensão (Voxcel Assistente). Não é sessão do Supabase: vale só para /api/integracoes/ennychat/*, fica guardado
// como hash e é revogável. Formato: "vxe_" + 32 bytes aleatórios em base64url.
import crypto from 'node:crypto';
import { supabase } from './supabase.js';

export const PREFIXO_TOKEN = 'vxe_';
export const MAX_TOKENS_ATIVOS = 5;
const ATUALIZAR_USO_APOS_MS = 10 * 60 * 1000;

export const ehTokenExtensao = (t) => typeof t === 'string' && t.startsWith(PREFIXO_TOKEN) && t.length >= 40 && t.length <= 80;
export const hashToken = (t) => crypto.createHash('sha256').update(t).digest('hex');
export const gerarToken = () => PREFIXO_TOKEN + crypto.randomBytes(32).toString('base64url');

// [2026-12] A extensão chama a API sem parar (cada ficha aberta, cada página de lista): sem cache, cada chamada era uma
// consulta extra em `extensao_tokens`. Token válido fica 60s em memória; revogar (ou gerar token novo, que pode revogar o
// mais antigo) limpa o cache na hora. Só token VÁLIDO é guardado: token inexistente/revogado sempre confere no banco.
const TTL_CACHE_MS = 60_000;
const MAX_NO_CACHE = 500;
const emCache = new Map(); // hash -> { usuarioId, expira }

export const __limparCacheTokens = () => emCache.clear();

/** usuario_id do token válido (não revogado), ou null. Atualiza "último uso" no máximo a cada 10 min. */
export async function usuarioDoToken(token) {
  if (!ehTokenExtensao(token)) return null;
  const hash = hashToken(token);
  const guardado = emCache.get(hash);
  if (guardado && guardado.expira > Date.now()) return guardado.usuarioId;
  emCache.delete(hash);
  const usuarioId = await usuarioDoTokenNoBanco(token, hash);
  if (usuarioId) {
    if (emCache.size >= MAX_NO_CACHE) emCache.delete(emCache.keys().next().value);
    emCache.set(hash, { usuarioId, expira: Date.now() + TTL_CACHE_MS });
  }
  return usuarioId;
}

async function usuarioDoTokenNoBanco(token, hash) {
  const { data, error } = await supabase
    .from('extensao_tokens').select('id, usuario_id, ultimo_uso_em').eq('token_hash', hash).is('revogado_em', null).maybeSingle();
  if (error || !data) return null;
  if (!data.ultimo_uso_em || Date.now() - Date.parse(data.ultimo_uso_em) > ATUALIZAR_USO_APOS_MS) {
    void supabase.from('extensao_tokens').update({ ultimo_uso_em: new Date().toISOString() }).eq('id', data.id).then(() => {}, () => {});
  }
  return data.usuario_id;
}

/** Cria um token novo para o usuário (devolvido UMA vez) e revoga os mais antigos além do limite. */
export async function criarToken(usuarioId) {
  const token = gerarToken();
  const { error } = await supabase.from('extensao_tokens').insert({ usuario_id: usuarioId, token_hash: hashToken(token) });
  if (error) throw error;
  const { data } = await supabase.from('extensao_tokens').select('id').eq('usuario_id', usuarioId).is('revogado_em', null).order('criado_em', { ascending: false });
  const excedentes = (data || []).slice(MAX_TOKENS_ATIVOS).map((t) => t.id);
  if (excedentes.length) {
    await supabase.from('extensao_tokens').update({ revogado_em: new Date().toISOString() }).in('id', excedentes);
    emCache.clear(); // um token em cache pode ter acabado de ser revogado
  }
  return token;
}

export async function revogarTokens(usuarioId) {
  const { error } = await supabase.from('extensao_tokens').update({ revogado_em: new Date().toISOString() }).eq('usuario_id', usuarioId).is('revogado_em', null);
  if (error) throw error;
  emCache.clear();
}
