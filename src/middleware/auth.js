import crypto from 'node:crypto';
import { supabase } from '../lib/supabase.js';
import { logLimitado } from '../lib/log.js';
import { ehTokenExtensao, usuarioDoToken } from '../lib/tokenExtensao.js';

// [2026-12] Cache da sessão já validada. Antes TODA requisição autenticada fazia 2 idas ao Supabase: `auth.getUser`
// (chamada HTTP ao serviço de Auth) + um upsert em `perfis` (ESCRITA no banco). Com o front consultando o status do
// WhatsApp a cada 3s e a extensão batendo na API o dia todo, isso era a maior fonte de tráfego e de escrita do projeto.
// Agora valida uma vez por minuto por token; o resto da janela usa a cópia em memória. Contrapartida: uma sessão
// encerrada/revogada continua valendo por até TTL_SESSAO_MS neste processo (e promover alguém a supervisor leva o mesmo tempo).
const TTL_SESSAO_MS = Number(process.env.AUTH_CACHE_TTL_MS || 60_000);
const MAX_SESSOES_EM_CACHE = 2000;
const sessoes = new Map(); // sha256(token) -> { user, expira }
const chaveDoToken = (t) => crypto.createHash('sha256').update(t).digest('hex');

/** Só para testes (ou para derrubar sessões em cache na hora). */
export function limparCacheAuth() {
  sessoes.clear();
}

function guardarSessao(chave, user) {
  if (sessoes.size >= MAX_SESSOES_EM_CACHE) {
    const agora = Date.now();
    for (const [k, v] of sessoes) if (v.expira <= agora) sessoes.delete(k);
    if (sessoes.size >= MAX_SESSOES_EM_CACHE) sessoes.delete(sessoes.keys().next().value);
  }
  sessoes.set(chave, { user, expira: Date.now() + TTL_SESSAO_MS });
}

// Verifica o token JWT do Supabase Auth enviado no header Authorization: Bearer <token>
export async function requireAuth(req, res, next) {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;

  if (!token) {
    return res.status(401).json({ error: 'Não autenticado' });
  }

  // Token da extensão (não é sessão do Supabase): vale SÓ para a integração do EnnyChat e nunca para criar outro token.
  if (ehTokenExtensao(token)) {
    if (!(req.originalUrl || '').startsWith('/api/integracoes/ennychat/')) return res.status(401).json({ error: 'Sessão inválida ou expirada' });
    const usuarioId = await usuarioDoToken(token).catch(() => null);
    if (!usuarioId) return res.status(401).json({ error: 'Sessão inválida ou expirada' });
    req.user = { id: usuarioId, via: 'extensao', role: 'operador' };
    return next();
  }

  const chave = chaveDoToken(token);
  const emCache = sessoes.get(chave);
  if (emCache && emCache.expira > Date.now()) {
    req.user = { ...emCache.user };
    return next();
  }
  sessoes.delete(chave);

  const { data, error } = await supabase.auth.getUser(token);

  if (error || !data?.user) {
    return res.status(401).json({ error: 'Sessão inválida ou expirada' });
  }

  req.user = data.user;

  // Mantém `perfis` sempre com uma linha pra quem já logou alguma vez -- é
  // o que permite promover a supervisor com um UPDATE simples (ver
  // migration-16). upsert leve, roda em toda request autenticada; se falhar
  // (rede, migration ainda não rodada) não derruba o login -- só trata como
  // 'operador' (comportamento de sempre) e loga o erro.
  try {
    const { data: perfil, error: perfilError } = await supabase
      .from('perfis')
      .upsert(
        { id: req.user.id, email: req.user.email || null },
        { onConflict: 'id', ignoreDuplicates: false },
      )
      .select('role')
      .single();
    if (perfilError) throw perfilError;
    req.user.role = perfil?.role || 'operador';
  } catch (err) {
    // [log] roda por request -- com o banco fora, sairia 1 linha por chamada.
    logLimitado('auth-perfil', 'error', `[auth] falha ao sincronizar perfil (usuário ${req.user.id}, seguindo como operador):`, err.message);
    req.user.role = 'operador';
  }

  guardarSessao(chave, req.user);
  next();
}
