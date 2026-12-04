import { Router } from 'express';
import multer from 'multer';
import crypto from 'node:crypto';
import { supabase, BUCKET } from '../lib/supabase.js';
import { armazenamento } from '../lib/armazenamento.js';
import { propagarDadosFatura } from '../lib/faturaPropagacao.js';
import { comTratamentoDeErroUpload } from '../lib/uploadComTratamentoDeErro.js';
import { limiteImportacaoArquivo, limiteSensivel } from '../lib/rateLimit.js';
import { descreverErro } from '../lib/redigir.js';
import { logLimitado } from '../lib/log.js';
import { avaliarStatus, idExternoValido, pagoOuEncerrado, validarCamposAnexo, validarFatura, validarItensCatalogo } from '../lib/ennychat/payload.js';
import { ehFaturaIrma, escolherCliente, planejarSync, STATUS_SISTEMA } from '../lib/ennychat/cliente.js';
import { isValidPixPayload } from '../lib/pixValidacao.js';
import { avaliarVinculo, ehPdf } from '../lib/ennychat/vinculo.js';
import { lerBoletoPdf } from '../services/ennychatPdf.js';
import { persistirExtracaoPix } from '../lib/pixPersistencia.js';
import { buscarTodos } from '../lib/buscarTodos.js';
import { criarToken, revogarTokens } from '../lib/tokenExtensao.js';
import { cacheCurto, invalidarCache } from '../lib/cacheCurto.js';
import { chamarRpc } from '../lib/consultasAgregadas.js';

// Integração EnnyChat (recebimento). Contrato: ENNYCHAT_CONTRATO.md (raiz do projeto).
// Tudo escopado por req.user.id; `responsavel` do EnnyChat nunca é usado.
const router = Router();

const ANEXO_MAX_MB = 20;
const REPROCESSAR_PROCESSANDO_APOS_MS = 5 * 60 * 1000;
const REPROCESSAR_PENDENTE_APOS_MS = 60 * 1000;

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: ANEXO_MAX_MB * 1024 * 1024, files: 1 } });
const uploadPdf = comTratamentoDeErroUpload(upload.single('arquivo'), { limiteMb: ANEXO_MAX_MB, logPrefixo: '[ennychat]' });

const erro500 = (res, err, ctx) => {
  logLimitado(`ennychat-${ctx}`, 'error', `[ennychat] ${ctx}:`, descreverErro(err));
  // `diag` = só o código e a mensagem curta do banco (nunca o `detail`, que pode ecoar dados do cliente): ajuda a achar a causa.
  return res.status(500).json({ error: 'Não foi possível processar agora. Tente novamente.', diag: { codigo: err?.code ?? null, mensagem: String(err?.message ?? '').slice(0, 200) } });
};

// Qualquer escrita (sync, lote, anexo, bloqueio, config...) descarta a lista de pendências em cache deste usuário.
router.use((req, res, next) => {
  if (req.method !== 'GET' && req.user?.id) {
    const prefixo = `ennychat:pend:${req.user.id}:`;
    invalidarCache(prefixo);
    res.once('finish', () => invalidarCache(prefixo));
  }
  next();
});

// ---------- token da extensão ----------
// A extensão pede UM token a partir da sessão do site (uma vez) e depois fala sozinha, sem login com senha (que derrubaria a
// sessão do site: o Supabase deste projeto aceita uma sessão por usuário). Só uma sessão normal cria/revoga token.
router.post('/token-extensao', limiteSensivel, async (req, res) => {
  try {
    if (req.user.via === 'extensao') return res.status(403).json({ error: 'Use a sessão do site para gerar o token.' });
    res.set('Cache-Control', 'no-store');
    res.json({ token: await criarToken(req.user.id) });
  } catch (err) {
    if (err?.code === '42P01') return res.status(503).json({ error: 'migration_34_pendente' });
    erro500(res, err, 'token-extensao');
  }
});

router.delete('/token-extensao', limiteSensivel, async (req, res) => {
  try {
    await revogarTokens(req.user.id);
    res.json({ ok: true });
  } catch (err) {
    erro500(res, err, 'token-extensao-del');
  }
});

// ---------- config global ----------
// Cache curto: sync/anexo leem a config a cada chamada da extensão. Invalida ao gravar; vale só para este processo
// (o worker de e-mail NÃO usa este cache: revalida a política direto no banco antes de cada envio).
const CONFIG_TTL_MS = 60_000; // [2026-12] era 10s; gravar a config (abaixo) já invalida na hora
let configCache = null;
async function lerConfig() {
  if (configCache && Date.now() - configCache.em < CONFIG_TTL_MS) return configCache.valor;
  const { data, error } = await supabase.from('ennychat_config').select('chave, valor');
  if (error) throw error;
  const mapa = Object.fromEntries((data || []).map((l) => [l.chave, l.valor]));
  const valor = {
    status_aceitos: Array.isArray(mapa.status_aceitos) ? mapa.status_aceitos : [],
    catalogo: Array.isArray(mapa.catalogo) ? mapa.catalogo : [],
  };
  configCache = { valor, em: Date.now() };
  return valor;
}

const gravarConfig = async (chave, valor) => {
  configCache = null;
  const r = await supabase.from('ennychat_config').upsert({ chave, valor, atualizado_em: new Date().toISOString() }, { onConflict: 'chave' });
  configCache = null;
  invalidarCache('ennychat:pend:'); // a lista de pendências depende dos status aceitos
  return r;
};

router.get('/config', async (req, res) => {
  try {
    // [2026-12] A extensão relê isto toda hora e o catálogo tem até 500 itens: pode reaproveitar por 30s.
    res.set('Cache-Control', 'private, max-age=30');
    res.json({ versao: 1, ...(await lerConfig()) });
  } catch (err) {
    erro500(res, err, 'config');
  }
});

// Qualquer usuário autenticado edita (decisão do dono: uso pessoal, sem papel de gestão). Para restringir de novo: requireSupervisor aqui.
router.put('/config', async (req, res) => {
  try {
    const aceitos = req.body?.status_aceitos;
    if (!Array.isArray(aceitos) || aceitos.some((c) => typeof c !== 'string')) {
      return res.status(400).json({ error: 'status_aceitos deve ser uma lista de códigos.' });
    }
    const cfg = await lerConfig();
    const conhecidos = new Set(cfg.catalogo.map((i) => i.codigo));
    if (aceitos.some((c) => !conhecidos.has(c))) {
      return res.status(400).json({ error: 'Há código que não existe no catálogo de status.' });
    }
    const unicos = [...new Set(aceitos)];
    const { error } = await gravarConfig('status_aceitos', unicos);
    if (error) throw error;
    res.json({ versao: 1, ...cfg, status_aceitos: unicos });
  } catch (err) {
    erro500(res, err, 'config-put');
  }
});

router.post('/catalogo', async (req, res) => {
  try {
    const novos = validarItensCatalogo(req.body?.itens);
    if (!novos) return res.status(400).json({ error: 'Formato inválido.' });
    const cfg = await lerConfig();
    const mapa = new Map(cfg.catalogo.map((i) => [i.codigo, i]));
    for (const i of novos) if (!mapa.has(i.codigo)) mapa.set(i.codigo, i); // não reescreve rótulo existente
    const catalogo = [...mapa.values()].slice(0, 500);
    const { error } = await gravarConfig('catalogo', catalogo);
    if (error) throw error;
    res.json({ total: catalogo.length });
  } catch (err) {
    erro500(res, err, 'catalogo');
  }
});

// ---------- helpers ----------
// `colunas`: quem só consulta o estado (estado/pix/bloqueio) não precisa da linha inteira (traz e-mail, contatos, etc.).
const COLUNAS_ESTADO = 'id, pdf_path, pix_code, linha_digitavel, ennychat_status, ennychat_status_em, valor, vencimento, ennychat_operadora';
const clientePorFatura = async (usuarioId, idExterno, colunas = '*') => {
  const { data, error } = await supabase
    .from('clientes').select(colunas).eq('usuario_id', usuarioId).eq('ennychat_fatura_id', idExterno).limit(2);
  if (error) throw error;
  return data?.length === 1 ? data[0] : null;
};

// migration-33 (operadora + ennychat_faturas): o código tolera ela ainda não ter rodado (só deixa de usar os recursos novos).
let m33Cache = { ok: null, em: 0 };
export const __reiniciarM33 = () => { m33Cache = { ok: null, em: 0 }; }; // só para testes
async function temM33() {
  if (m33Cache.ok === true) return true;
  if (m33Cache.ok === false && Date.now() - m33Cache.em < 60_000) return false;
  const { error } = await supabase.from('ennychat_faturas').select('id').limit(1);
  m33Cache = { ok: !error, em: Date.now() };
  return !error;
}

// Operadoras em que NÃO há boleto em PDF: o Pix é digitado pelo operador no EnnyChat (campo codigo_pix da fatura).
const OPERADORAS_SEM_PDF = new Set(['desktop']);

// Busca injetada em escolherCliente: sempre dentro da carteira de cobrança do usuário.
// Com operadora conhecida, cliente de OUTRA operadora nunca é candidato (BG x Mega, Desktop x Claro...).
const buscarClientes = (usuarioId, m33 = false) => async (criterio, valor, operadora = null) => {
  let q = supabase.from('clientes').select('*').eq('usuario_id', usuarioId).limit(3);
  if (criterio === 'ennychat_fatura_id') q = q.eq('ennychat_fatura_id', valor);
  else {
    q = q.eq('campanha', 'cobranca').in(criterio, Array.isArray(valor) ? valor : [valor]);
    if (m33 && operadora) q = q.or(`ennychat_operadora.is.null,ennychat_operadora.eq.${operadora}`);
  }
  const { data, error } = await q;
  if (error) throw error;
  return data || [];
};

// `verificacoes` (JSON do diagnóstico) é pesado e só o /estado devolve: o resto não pede.
const ultimoAnexo = async (usuarioId, idExterno, { verificacoes = false } = {}) => {
  const { data } = await supabase
    .from('ennychat_anexos').select(verificacoes ? 'anexo_id, estado, motivo, verificacoes, atualizado_em' : 'anexo_id, estado, motivo, atualizado_em')
    .eq('usuario_id', usuarioId).eq('fatura_externa_id', idExterno)
    .order('atualizado_em', { ascending: false }).limit(1);
  return data?.[0] ?? null;
};

const estadoPdf = (anexo) => anexo?.estado ?? 'aguardando';

// O Pix também precisa aparecer na aba "Extrator de PIX" (a planilha do supervisor é atualizada a partir de pix_extracoes).
// Idempotente: reprocessar o mesmo boleto não cria linha repetida. Nunca derruba o vínculo (só registra o erro).
async function registrarNaAbaPix({ usuarioId, cliente, lido }) {
  try {
    const { data: ja } = await supabase.from('pix_extracoes').select('id').eq('usuario_id', usuarioId).eq('pix_code', lido.pix).limit(1);
    if (ja?.length) {
      await supabase.from('pix_extracoes').update({ cliente_id: cliente.id, codigo: lido.codigo, nome: lido.nome }).eq('id', ja[0].id).eq('usuario_id', usuarioId);
      return;
    }
    await persistirExtracaoPix({
      usuarioId,
      arquivo: `${cliente.nome ?? 'boleto'}.pdf`.slice(0, 120),
      pixCopiaCola: lido.pix,
      valor: null, // o valor vem do EnnyChat, não do PDF
      vencimento: lido.vencimento ?? cliente.vencimento ?? null,
      linhaDigitavel: lido.linhaDigitavel ?? null,
      clienteId: cliente.id,
      codigo: lido.codigo,
      nome: lido.nome,
      origem: 'ennychat',
    });
  } catch (err) {
    logLimitado('ennychat-aba-pix', 'error', '[ennychat] registrar Pix na aba Extrator:', descreverErro(err));
  }
}

// Fatura JÁ cadastrada que passou a status fora da lista (ou paga/encerrada): grava o novo status (nunca cria nada).
// Não está na lista de aceitos, então o Disparo / E-mail deixa de considerá-la; um sync posterior com status aceito restaura.
const STATUS_ENCERRADO = 'pago_ou_encerrado';
// Número inválido / pagamento confirmado / fraude também viram o status do sistema (bloqueia disparo). Só neste cliente (não no grupo
// de números: "número inválido" vale para ESTE telefone, não para os outros do mesmo cliente).
// [2026-12] Só grava se o status MUDOU (`.neq` no próprio UPDATE: sem leitura extra). Antes, cada ficha reaberta regravava a
// linha inteira; `ennychat_status_em` agora significa "desde quando está neste status".
async function registrarStatusConhecido(usuarioId, idExterno, status, { mapear = true } = {}) {
  if (typeof status !== 'string' || !status.trim()) return;
  try {
    const agora = new Date().toISOString();
    const novo = status.slice(0, 100);
    const espelho = mapear ? STATUS_SISTEMA[status] : null;
    const base = { ennychat_status: novo, ennychat_status_em: agora };
    const aspas = (v) => `"${String(v).replace(/[\\"]/g, '\\$&')}"`;
    // Grava se o status do EnnyChat mudou OU (quando há espelho) se o status do sistema ainda não é o espelho.
    const mudou = (q, comEspelho) => q.eq('usuario_id', usuarioId).eq('ennychat_fatura_id', idExterno)
      .or(`ennychat_status.is.null,ennychat_status.neq.${aspas(novo)}${comEspelho ? `,status_operador.is.null,status_operador.neq.${aspas(espelho)}` : ''}`);
    const r = await mudou(supabase.from('clientes').update({ ...base, ...(espelho ? { status_operador: espelho, status_operador_atualizado_em: agora } : {}) }), Boolean(espelho));
    // O banco deste usuário pode não aceitar o status espelho (CHECK de clientes.status_operador): grava ao menos o status do EnnyChat.
    if (r?.error && espelho) await mudou(supabase.from('clientes').update(base), false);
  } catch (err) {
    logLimitado('ennychat-status-conhecido', 'error', '[ennychat] registrar status:', descreverErro(err));
  }
}

// "DD/MM/AAAA" (formato do site) -> "AAAA-MM-DD" (coluna date), ou null.
const dmyParaIso = (v) => {
  const m = typeof v === 'string' ? /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(v) : null;
  return m ? `${m[3]}-${m[2]}-${m[1]}` : null;
};
const pagaNoEnnychat = (i) => pagoOuEncerrado({ status_pagamento: i.status_pagamento }) || Boolean(i.data_pagamento);

// [2026-12] A extensão manda a MESMA ficha várias vezes (reabrir a ficha, voltar à lista, recarregar a página). Gravar
// de novo o que não mudou era a maior fonte de escrita: guarda uma "assinatura" do que foi gravado e pula o upsert se
// for igual e recente. Só vale para este processo; reiniciar apenas faz gravar de novo uma vez.
const ASSINATURA_VALE_MS = 30 * 60 * 1000;
const MAX_ASSINATURAS = 20_000;
const assinaturas = new Map(); // `${usuario}:${fatura}` -> { sig, em }
export const __limparAssinaturasFaturas = () => assinaturas.clear(); // só para testes
function igualAoJaGravado(usuarioId, linha) {
  const { atualizado_em: _a, pix_atualizado_em: _p, ...conteudo } = linha;
  const chave = `${usuarioId}:${linha.fatura_externa_id}`;
  const sig = JSON.stringify(conteudo);
  const antes = assinaturas.get(chave);
  if (antes && antes.sig === sig && Date.now() - antes.em < ASSINATURA_VALE_MS) return { igual: true, chave, sig };
  return { igual: false, chave, sig };
}
function lembrarGravacao({ chave, sig }) {
  if (assinaturas.size >= MAX_ASSINATURAS) assinaturas.delete(assinaturas.keys().next().value);
  assinaturas.set(chave, { sig, em: Date.now() });
}

// Grava TODAS as faturas da ficha em ennychat_faturas (uma linha por fatura; pagamento e Pix inclusos). Nunca derruba o sync.
async function gravarFaturas(usuarioId, cliente, fatura) {
  try {
    const itens = fatura.faturas.some((x) => x.id === fatura.id_externo)
      ? fatura.faturas
      : [...fatura.faturas, { id: fatura.id_externo, posicao: fatura.posicao, mes_referencia: null, vencimento: dmyParaIso(fatura.vencimento), valor: fatura.valor, status_pagamento: fatura.status_pagamento, data_pagamento: fatura.data_pagamento, codigo_pix: fatura.codigo_pix }];
    const agora = new Date().toISOString();
    const linhas = itens.map((i) => {
      const pixOk = isValidPixPayload(i.codigo_pix);
      return {
        usuario_id: usuarioId, fatura_externa_id: i.id, cliente_id: cliente.id, operadora: fatura.operadora, os_numero: fatura.os_numero,
        posicao: i.posicao, mes_referencia: i.mes_referencia, vencimento: i.vencimento, valor: i.valor,
        status_pagamento: i.status_pagamento, data_pagamento: i.data_pagamento, pago: pagaNoEnnychat(i),
        pix_code: pixOk ? i.codigo_pix : null, pix_origem: pixOk ? 'site' : null, pix_atualizado_em: pixOk ? agora : null, atualizado_em: agora,
      };
    });
    const verificadas = linhas.map((l) => ({ l, ...igualAoJaGravado(usuarioId, l) }));
    const mudadas = verificadas.filter((v) => !v.igual);
    if (!mudadas.length) return; // nada mudou desde a última gravação
    const { error } = await supabase.from('ennychat_faturas').upsert(mudadas.map((v) => v.l), { onConflict: 'usuario_id,fatura_externa_id' });
    if (error) throw error;
    for (const v of mudadas) lembrarGravacao(v);
  } catch (err) {
    logLimitado('ennychat-faturas', 'error', '[ennychat] gravar faturas:', descreverErro(err));
  }
}

// Existe outra fatura deste cliente (conhecida) ainda em aberto? Sem tabela/dado => considera paga (comportamento de antes).
async function todasPagas(usuarioId, clienteId) {
  try {
    const { data, error } = await supabase.from('ennychat_faturas').select('id').eq('usuario_id', usuarioId).eq('cliente_id', clienteId).eq('pago', false).limit(1);
    if (error) throw error;
    return !(data && data.length);
  } catch {
    return true;
  }
}

/**
 * Grava tolerando COLUNAS QUE O BANCO DESTE USUÁRIO AINDA NÃO TEM (migrations antigas não rodadas, ex.: importado_em da
 * migration-29): se o banco reclamar de uma coluna do que estamos gravando, ela sai do envio e tenta de novo (até 6 vezes).
 * Os dados essenciais (nome, telefone, status...) nunca são tirados: só a coluna que o banco disse não conhecer.
 */
async function tolerarColunas(obj, executar) {
  const dados = { ...obj };
  let r;
  for (let i = 0; i < 6; i++) {
    r = await executar(dados);
    const msg = String(r?.error?.message ?? '');
    const col = /'([a-z_0-9]+)' column of/.exec(msg)?.[1] ?? /column "([a-z_0-9]+)" of relation/.exec(msg)?.[1] ?? null;
    if (r?.error && (r.error.code === 'PGRST204' || r.error.code === '42703') && col && col in dados) {
      logLimitado(`ennychat-coluna-${col}`, 'warn', `[ennychat] coluna ausente no banco (rode a migration correspondente): ${col}`);
      delete dados[col];
      continue;
    }
    return r;
  }
  return r;
}

const semM33 = (obj) => {
  const { ennychat_operadora: _o, ...resto } = obj;
  return resto;
};

/**
 * Núcleo do sync (usado por POST /faturas/sync e por POST /lote). Devolve o corpo da resposta.
 * `preCliente` = cliente já carregado pela fatura (o lote pré-busca todos de uma vez, poupando consultas).
 */
async function sincronizarFatura(usuarioId, fatura, aceitos, { m33, preCliente = null } = {}) {
  const base = { cliente_id: null, criado: false, conflitos: [], pdf: 'aguardando', pix: false, operadora: fatura.operadora ?? null };

  // Lista de permissão: nada é criado nem gravado fora dela.
  const st = avaliarStatus(fatura.status_operador, aceitos);
  if (!st.permitido) {
    // fatura já cadastrada deixa de ser elegível (no lote, só grava se o status realmente mudou: poupa consultas)
    if (!preCliente || preCliente.ennychat_status !== fatura.status_operador) await registrarStatusConhecido(usuarioId, fatura.id_externo, fatura.status_operador);
    return { ...base, estado: 'bloqueado_status', motivo: st.motivo };
  }
  if (pagoOuEncerrado(fatura) || fatura.data_pagamento) {
    const conhecido = m33 ? (preCliente ?? (await clientePorFatura(usuarioId, fatura.id_externo))) : null;
    if (conhecido) await gravarFaturas(usuarioId, conhecido, fatura); // a fatura fica marcada como paga em ennychat_faturas
    // O cliente só vira "pagamento confirmado" (bloqueia disparo) se NÃO houver outra fatura dele em aberto.
    const mapear = conhecido ? await todasPagas(usuarioId, conhecido.id) : true;
    if (!preCliente || preCliente.ennychat_status !== STATUS_ENCERRADO) await registrarStatusConhecido(usuarioId, fatura.id_externo, STATUS_ENCERRADO, { mapear });
    return { ...base, estado: 'pendente_revisao', motivo: 'pagamento_ou_encerrado' };
  }

  const escolha = preCliente
    ? { tipo: 'unico', por: 'ennychat_fatura_id', cliente: preCliente }
    : await escolherCliente(fatura, buscarClientes(usuarioId, m33));

  // Fatura 2 do mesmo cliente (mesma OS, mesma operadora, mesmo nome): só registra; o cadastro não muda.
  if (m33 && ehFaturaIrma({ escolha, fatura })) {
    await gravarFaturas(usuarioId, escolha.cliente, fatura);
    return { ...base, estado: 'sincronizado', motivo: null, cliente_id: escolha.cliente.id, irma: true };
  }

  const plano = planejarSync({ usuarioId, fatura, escolha, agora: new Date().toISOString() });
  if (plano.acao === 'pendente') return { ...base, estado: 'pendente_revisao', motivo: plano.motivo };
  if (!m33) {
    if (plano.linha) plano.linha = semM33(plano.linha);
    if (plano.campos) plano.campos = semM33(plano.campos);
  }

  let cliente;
  let criado = false;
  if (plano.acao === 'criar') {
    const { data, error } = await tolerarColunas(plano.linha, (l) => supabase.from('clientes').insert(l).select('*').single());
    if (error?.code === '23505') {
      // Corrida/duplicata (mesma fatura ou mesmo telefone): relê; se for a mesma fatura, é idempotência.
      const existente = await clientePorFatura(usuarioId, fatura.id_externo);
      if (existente) cliente = existente;
      else if (plano.linha.numero_contrato) {
        // O contrato é único por usuário, mas a MESMA OS existe em operadoras diferentes (BG x Mega): cadastra sem o contrato
        // (a OS continua em os_numero). Se ainda assim colidir (telefone repetido), fica pendente e nada é misturado.
        const r2 = await tolerarColunas({ ...plano.linha, numero_contrato: null }, (l) => supabase.from('clientes').insert(l).select('*').single());
        if (r2.error?.code === '23505') return { ...base, estado: 'pendente_revisao', motivo: 'alvo_ambiguo' };
        if (r2.error) throw r2.error;
        cliente = r2.data;
        criado = true;
      } else return { ...base, estado: 'pendente_revisao', motivo: 'alvo_ambiguo' };
    } else if (error) throw error;
    else { cliente = data; criado = true; }
  } else {
    if (Object.keys(plano.campos).length) { // nada a mudar (mesmo status recente, cadastro completo): não há UPDATE
      const { error } = await tolerarColunas(plano.campos, (c) => supabase.from('clientes').update(c).eq('id', plano.cliente.id).eq('usuario_id', usuarioId));
      if (error) throw error;
    }
    if (Object.keys(plano.camposFatura).length) {
      let camposFatura = plano.camposFatura;
      let r = await tolerarColunas(camposFatura, (c) => propagarDadosFatura(plano.cliente.id, usuarioId, c));
      if (r.error?.code === '23505' && 'numero_contrato' in camposFatura) {
        // Outro cliente do usuário já tem esse contrato (índice único): grava o resto sem o contrato, em vez de dar 500.
        const { numero_contrato: _omitido, ...semContrato } = camposFatura;
        camposFatura = semContrato;
        r = Object.keys(camposFatura).length ? await tolerarColunas(camposFatura, (c) => propagarDadosFatura(plano.cliente.id, usuarioId, c)) : { error: null };
      }
      if (r.error) throw r.error;
      plano.camposFatura = camposFatura;
    }
    cliente = { ...plano.cliente, ...plano.campos, ...plano.camposFatura };
  }

  // Todas as faturas da ficha (Fatura 1, Fatura 2...), com pagamento e Pix.
  if (m33) await gravarFaturas(usuarioId, cliente, fatura);

  // Operadora sem PDF (Desktop): o Pix digitado no EnnyChat passa a ser o Pix do cliente (validado: CRC).
  // Espelha o EnnyChat: se o operador trocou o Pix, o sistema troca; se o removeu, o sistema também remove (nunca manda Pix velho).
  const pixSite = isValidPixPayload(fatura.codigo_pix);
  if (OPERADORAS_SEM_PDF.has(fatura.operadora)) {
    const novo = pixSite ? fatura.codigo_pix : null;
    if ((cliente.pix_code ?? null) !== novo) {
      const r = await propagarDadosFatura(cliente.id, usuarioId, { pix_code: novo });
      if (r.error) throw r.error;
      cliente = { ...cliente, pix_code: novo };
    }
  }

  const anexo = await ultimoAnexo(usuarioId, fatura.id_externo);
  return {
    estado: 'sincronizado',
    motivo: null,
    cliente_id: cliente.id,
    criado,
    conflitos: plano.acao === 'atualizar' ? plano.conflitos : [],
    operadora: fatura.operadora ?? cliente.ennychat_operadora ?? null,
    // 'vinculado' sem PDF no cliente (limpeza dos 40 dias apagou o arquivo): a extensão precisa reenviar.
    pdf: anexo?.estado === 'vinculado' && !cliente.pdf_path ? 'aguardando' : estadoPdf(anexo),
    ultimo_anexo_id: anexo?.anexo_id ?? null, // a extensão só baixa/envia o PDF se este anexo ainda não foi vinculado
    pdf_motivo: anexo?.motivo ?? null,
    pdf_atualizado_em: anexo?.atualizado_em ?? null,
    pix: Boolean(cliente.pix_code) || pixSite,
    pix_site: pixSite,
  };
}

// ---------- POST /faturas/sync ----------
router.post('/faturas/sync', limiteImportacaoArquivo, async (req, res) => {
  try {
    const v = validarFatura(req.body);
    if (!v.ok) return res.json({ estado: 'erro_validacao', motivo: `campo_invalido:${v.campo}`, cliente_id: null, criado: false, conflitos: [], pdf: 'aguardando', pix: false });
    const { status_aceitos: aceitos } = await lerConfig();
    res.json(await sincronizarFatura(req.user.id, v.fatura, aceitos, { m33: await temM33() }));
  } catch (err) {
    erro500(res, err, 'sync');
  }
});

// ---------- POST /lote ----------
// A extensão manda a página de clientes que o operador está vendo (até 50 linhas, já com as faturas embutidas). Mesma regra do
// sync por fatura (lista de aceitos, operadora, pagamento), com UMA pré-busca dos cadastros já conhecidos para poupar consultas.
router.post('/lote', limiteImportacaoArquivo, async (req, res) => {
  try {
    const itens = Array.isArray(req.body?.itens) ? req.body.itens.slice(0, 50) : null;
    if (!itens) return res.status(400).json({ error: 'Envie itens.' });
    // Sem a migration-33 não há como separar as operadoras (BG x Mega...): não importa em lote até ela rodar.
    if (!(await temM33())) return res.status(503).json({ error: 'migration_33_pendente' });
    const usuarioId = req.user.id;
    const resultados = [];
    const validos = [];
    for (const it of itens) {
      const v = validarFatura({ chave_operacao: 'lote', fatura: it });
      if (v.ok) validos.push(v.fatura);
      else resultados.push({ id_externo: typeof it?.id_externo === 'string' || typeof it?.id_externo === 'number' ? String(it.id_externo) : '', estado: 'erro_validacao', motivo: `campo_invalido:${v.campo}` });
    }
    if (validos.length) {
      const [{ status_aceitos: aceitos }, m33] = await Promise.all([lerConfig(), temM33()]);
      const { data: conhecidos, error } = await supabase.from('clientes').select('*').eq('usuario_id', usuarioId).in('ennychat_fatura_id', validos.map((f) => f.id_externo));
      if (error) throw error;
      const porFatura = new Map((conhecidos || []).map((c) => [c.ennychat_fatura_id, c]));
      for (let i = 0; i < validos.length; i += 3) {
        const grupo = validos.slice(i, i + 3);
        const saidas = await Promise.all(grupo.map((f) =>
          sincronizarFatura(usuarioId, f, aceitos, { m33, preCliente: porFatura.get(f.id_externo) ?? null })
            .then((r) => ({ id_externo: f.id_externo, estado: r.estado, motivo: r.motivo ?? null, cliente_id: r.cliente_id ?? null, criado: r.criado === true }))
            .catch((err) => {
              logLimitado('ennychat-lote', 'error', '[ennychat] lote item:', descreverErro(err));
              return { id_externo: f.id_externo, estado: 'erro', motivo: 'erro_interno' };
            })));
        resultados.push(...saidas);
      }
    }
    res.json({ total: itens.length, resultados });
  } catch (err) {
    erro500(res, err, 'lote');
  }
});

// ---------- POST /faturas/:idExterno/anexo ----------
const resposta = (cliente, estado, motivo, verificacoes, extra = {}) => ({
  estado, motivo, cliente_id: cliente?.id ?? null, pix: Boolean(verificacoes?.pix), verificacoes: verificacoes ?? null, repetido: false, ...extra,
});

// Regras de reprocessamento de um anexo já conhecido (usadas pelo upload e pela checagem prévia).
function deveReprocessar(existente, cliente, origem) {
  const idade = Date.now() - new Date(existente.atualizado_em).getTime();
  return (
    existente.cliente_id !== cliente.id ||
    (existente.estado === 'vinculado' && !cliente.pdf_path) || // arquivo removido pela limpeza: vincula de novo
    (existente.estado === 'pendente_revisao' && (idade > REPROCESSAR_PENDENTE_APOS_MS || origem === 'upload')) ||
    (existente.estado === 'processando' && idade > REPROCESSAR_PROCESSANDO_APOS_MS)
  );
}

// [2026-12] Checagem ANTES de subir o PDF: a extensão manda só o id do anexo (ou o sha256) e descobre se o servidor já tem
// o resultado. Evita subir de novo um PDF de vários MB só para receber "repetido: true". Resposta pequena, sem arquivo.
router.post('/faturas/:idExterno/anexo/checar', async (req, res) => {
  try {
    const usuarioId = req.user.id;
    const { idExterno } = req.params;
    if (!idExternoValido(idExterno)) return res.status(400).json({ error: 'Fatura inválida.' });
    const anexoId = typeof req.body?.anexo_id === 'string' || typeof req.body?.anexo_id === 'number' ? String(req.body.anexo_id).slice(0, 100) : '';
    const sha = typeof req.body?.sha256 === 'string' && /^[0-9a-f]{64}$/i.test(req.body.sha256) ? req.body.sha256.toLowerCase() : '';
    if (!anexoId && !sha) return res.status(400).json({ error: 'Informe anexo_id ou sha256.' });
    res.set('Cache-Control', 'no-store');
    const cliente = await clientePorFatura(usuarioId, idExterno, 'id, pdf_path');
    if (!cliente) return res.json({ precisa_enviar: true, motivo: 'sem_cadastro' });
    const coluna = 'id, cliente_id, estado, motivo, atualizado_em';
    let existente = null;
    if (anexoId) existente = (await supabase.from('ennychat_anexos').select(coluna).eq('usuario_id', usuarioId).eq('fatura_externa_id', idExterno).eq('anexo_id', anexoId).limit(1).maybeSingle()).data;
    if (!existente && sha) existente = (await supabase.from('ennychat_anexos').select(coluna).eq('usuario_id', usuarioId).eq('fatura_externa_id', idExterno).eq('sha256', sha).limit(1).maybeSingle()).data;
    if (!existente) return res.json({ precisa_enviar: true, motivo: 'anexo_novo' });
    const reprocessar = deveReprocessar(existente, cliente, req.body?.origem === 'upload' ? 'upload' : null);
    res.json({ precisa_enviar: reprocessar, estado: existente.estado, motivo: existente.motivo ?? null, atualizado_em: existente.atualizado_em });
  } catch (err) {
    erro500(res, err, 'anexo-checar');
  }
});

router.post('/faturas/:idExterno/anexo', limiteImportacaoArquivo, uploadPdf, async (req, res) => {
  try {
    const usuarioId = req.user.id;
    const idExterno = req.params.idExterno;
    if (!idExternoValido(idExterno)) return res.status(400).json({ error: 'Fatura inválida.' });
    const campos = validarCamposAnexo(req.body);
    if (!campos.ok) return res.status(400).json({ error: `Campo inválido: ${campos.campo}.` });
    if (!req.file) return res.status(400).json({ error: 'Envie o arquivo PDF.' });

    const { status_aceitos: aceitos } = await lerConfig();
    if (!avaliarStatus(campos.statusOperador, aceitos).permitido) {
      return res.json(resposta(null, 'bloqueado_status', 'status_fora_da_lista', null)); // nada é gravado
    }
    const cliente0 = await clientePorFatura(usuarioId, idExterno);
    if (!cliente0) return res.status(409).json({ estado: 'sem_cadastro', error: 'Sincronize o cadastro da fatura antes.' });
    // O status gravado (sync/bloqueio) também precisa estar na lista: o do corpo sozinho não basta.
    if (!avaliarStatus(cliente0.ennychat_status, aceitos).permitido) {
      return res.json(resposta(cliente0, 'bloqueado_status', 'status_fora_da_lista', null));
    }

    const bytes = req.file.buffer;
    if (!ehPdf(bytes)) return res.json(resposta(cliente0, 'pendente_revisao', 'pdf_invalido', null));

    const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
    const chave = { usuario_id: usuarioId, fatura_externa_id: idExterno, anexo_id: campos.anexoId };

    // Idempotência: o mesmo anexo (ou o mesmo conteúdo) devolve o resultado salvo,
    // exceto falha transitória de leitura / "processando" abandonado, que reprocessam.
    const { data: porAnexo } = await supabase.from('ennychat_anexos').select('*').eq('usuario_id', usuarioId)
      .eq('fatura_externa_id', idExterno).eq('anexo_id', campos.anexoId).limit(1).maybeSingle();
    const existente = porAnexo ?? (await supabase.from('ennychat_anexos').select('*').eq('usuario_id', usuarioId)
      .eq('fatura_externa_id', idExterno).eq('sha256', sha256).limit(1).maybeSingle()).data;
    let linhaId;
    if (existente) {
      // Vinculado e processando recente = resultado salvo. Pendência é reavaliada (o cadastro pode ter
      // sido corrigido), com intervalo mínimo para não repetir OCR a cada abertura da ficha.
      // O arquivo ORIGINAL que o operador subiu (campos.origem = 'upload') tem prioridade: sempre reavalia uma pendência.
      const reprocessar = deveReprocessar(existente, cliente0, campos.origem);
      // Mesmo conteúdo com outro anexo_id (arquivo subido de novo): passa a valer o id novo, senão a extensão reenviaria sempre.
      const novoId = porAnexo ? {} : { anexo_id: campos.anexoId };
      if (!reprocessar) {
        if (!porAnexo) await supabase.from('ennychat_anexos').update(novoId).eq('id', existente.id);
        return res.json(resposta(cliente0, existente.estado, existente.motivo, existente.verificacoes, { repetido: true }));
      }
      linhaId = existente.id;
      await supabase.from('ennychat_anexos').update({ ...novoId, estado: 'processando', motivo: null, cliente_id: cliente0.id, atualizado_em: new Date().toISOString() }).eq('id', linhaId);
    } else {
      const { data, error } = await supabase.from('ennychat_anexos')
        .insert({ ...chave, sha256, estado: 'processando', cliente_id: cliente0.id }).select('id').single();
      if (error?.code === '23505') return res.json(resposta(cliente0, 'processando', null, null, { repetido: true })); // simultâneo
      if (error) throw error;
      linhaId = data.id;
    }
    const gravar = (patch) =>
      supabase.from('ennychat_anexos').update({ ...patch, atualizado_em: new Date().toISOString() }).eq('id', linhaId);

    try {
    let lido;
    try {
      lido = await lerBoletoPdf(bytes);
    } catch (err) {
      logLimitado('ennychat-leitura', 'error', '[ennychat] leitura do PDF:', descreverErro(err));
      await gravar({ estado: 'pendente_revisao', motivo: 'extracao_falhou' });
      return res.json(resposta(cliente0, 'pendente_revisao', 'extracao_falhou', null));
    }

    // Valor/vencimento opcionais do corpo só preenchem o que está vazio (mesma regra do sync).
    const extras = {};
    if (campos.valor !== null && (cliente0.valor === null || cliente0.valor === undefined)) extras.valor = campos.valor;
    if (campos.vencimento && !cliente0.vencimento) extras.vencimento = campos.vencimento;
    if (Object.keys(extras).length) await propagarDadosFatura(cliente0.id, usuarioId, extras);

    // Revalida o alvo DEPOIS da leitura (o cadastro pode ter mudado enquanto o PDF processava).
    const alvo = await clientePorFatura(usuarioId, idExterno);
    if (!alvo) {
      await gravar({ estado: 'pendente_revisao', motivo: 'alvo_ambiguo' });
      return res.json(resposta(cliente0, 'pendente_revisao', 'alvo_ambiguo', null));
    }
    const aval = avaliarVinculo({ alvo, extraido: lido, pixValido: Boolean(lido.pix) });
    // Só a FORMA do código lido (dígitos mascarados) + 3 últimos dígitos: ajuda a descobrir como o Código do boleto
    // se relaciona com a OS do EnnyChat sem gravar o número inteiro.
    const formaCodigo = lido.codigo ? { forma: String(lido.codigo).replace(/\d/g, 'N'), fim3: String(lido.codigo).replace(/\D/g, '').slice(-3) } : null;
    aval.verificacoes = { ...aval.verificacoes, diag: { ...lido.diag, codigo: formaCodigo } };

    if (aval.estado !== 'vinculado') {
      await gravar({ estado: 'pendente_revisao', motivo: aval.motivo, verificacoes: aval.verificacoes });
      return res.json(resposta(alvo, 'pendente_revisao', aval.motivo, aval.verificacoes));
    }

    const pdfPath = `${alvo.id}/${Date.now()}-ennychat.pdf`;
    const { error: upErr } = await armazenamento.from(BUCKET).upload(pdfPath, bytes, { contentType: 'application/pdf', upsert: false });
    if (upErr) throw upErr;
    const r = await propagarDadosFatura(alvo.id, usuarioId, { pdf_path: pdfPath, pdf_atualizado_em: new Date().toISOString(), pix_code: lido.pix, ...(lido.linhaDigitavel ? { linha_digitavel: lido.linhaDigitavel } : {}) });
    if (r.error) throw r.error;
    await gravar({ estado: 'vinculado', motivo: null, verificacoes: aval.verificacoes, pdf_path: pdfPath, cliente_id: alvo.id });
    await registrarNaAbaPix({ usuarioId, cliente: alvo, lido });
    return res.json(resposta(alvo, 'vinculado', null, aval.verificacoes));
    } catch (err) {
      // Falha depois do insert (storage, banco): não deixa a linha presa em 'processando'.
      await gravar({ estado: 'pendente_revisao', motivo: 'extracao_falhou' }).catch(() => {});
      throw err;
    }
  } catch (err) {
    erro500(res, err, 'anexo');
  }
});

// ---------- POST /faturas/:idExterno/bloqueio ----------
router.post('/faturas/:idExterno/bloqueio', async (req, res) => {
  try {
    const { idExterno } = req.params;
    const status = typeof req.body?.status_operador === 'string' ? req.body.status_operador : '';
    if (!idExternoValido(idExterno) || !status.trim() || status.length > 100) return res.status(400).json({ error: 'Dados inválidos.' });
    const cliente = await clientePorFatura(req.user.id, idExterno, 'id, ennychat_status');
    if (!cliente) return res.status(404).json({ error: 'Fatura não vinculada.' }); // nunca cria
    if (cliente.ennychat_status === status) return res.json({ estado: 'bloqueado' }); // já estava assim: nada a gravar
    const { error } = await supabase.from('clientes')
      .update({ ennychat_status: status, ennychat_status_em: new Date().toISOString() })
      .eq('id', cliente.id).eq('usuario_id', req.user.id);
    if (error) throw error;
    res.json({ estado: 'bloqueado' });
  } catch (err) {
    erro500(res, err, 'bloqueio');
  }
});

// Pix JÁ guardado para a fatura (o que o botão "Copiar Pix" entrega): do boleto VINCULADO (OS, nome e vencimento conferidos) ou, nas
// operadoras sem PDF (Desktop), o Pix digitado no EnnyChat e validado (CRC). Exige status aceito. null + motivo se não houver.
async function pixDaFatura(usuarioId, idExterno, cliente, aceitos) {
  if (!cliente) return { motivo: 'sem_cadastro' };
  if (!avaliarStatus(cliente.ennychat_status, aceitos).permitido) return { motivo: 'status_fora_da_lista' };
  const anexo = await ultimoAnexo(usuarioId, idExterno);
  if (anexo?.estado === 'vinculado' && cliente.pdf_path && cliente.pix_code) {
    return { pix: cliente.pix_code, linha_digitavel: cliente.linha_digitavel ?? null, origem: 'pdf' };
  }
  if (await temM33()) {
    const { data: f } = await supabase.from('ennychat_faturas').select('pix_code').eq('usuario_id', usuarioId).eq('fatura_externa_id', idExterno).maybeSingle();
    if (f?.pix_code && isValidPixPayload(f.pix_code)) return { pix: f.pix_code, linha_digitavel: null, origem: 'site' };
  }
  return { motivo: 'sem_vinculo' };
}

const hashPix = (pix) => crypto.createHash('sha256').update(pix).digest('hex').slice(0, 8);

// ---------- GET /faturas/:idExterno/estado ----------
// A extensão pergunta isto ao ABRIR a ficha: se a fatura já existe e já tem Pix pronto (e nada mudou), não reprocessa nada.
router.get('/faturas/:idExterno/estado', async (req, res) => {
  try {
    const { idExterno } = req.params;
    if (!idExternoValido(idExterno)) return res.status(400).json({ error: 'Fatura inválida.' });
    res.set('Cache-Control', 'no-store');
    const cliente = await clientePorFatura(req.user.id, idExterno, COLUNAS_ESTADO);
    const anexo = cliente ? await ultimoAnexo(req.user.id, idExterno, { verificacoes: true }) : null;
    // Fatura 2 do mesmo cliente (só registrada em ennychat_faturas): já existe, sem cadastro próprio.
    let irma = false;
    if (!cliente && (await temM33())) {
      const { data } = await supabase.from('ennychat_faturas').select('cliente_id').eq('usuario_id', req.user.id).eq('fatura_externa_id', idExterno).maybeSingle();
      irma = Boolean(data?.cliente_id);
    }
    const { status_aceitos: aceitos } = await lerConfig();
    const p = cliente ? await pixDaFatura(req.user.id, idExterno, cliente, aceitos) : { motivo: 'sem_cadastro' };
    res.json({
      sincronizado: Boolean(cliente) || irma,
      irma,
      cliente_id: cliente?.id ?? null,
      pdf: estadoPdf(anexo),
      pix: Boolean(cliente?.pix_code),
      ultimo_anexo_id: anexo?.anexo_id ?? null,
      motivo: anexo?.motivo ?? null,
      verificacoes: anexo?.verificacoes ?? null,
      atualizado_em: anexo?.atualizado_em ?? cliente?.ennychat_status_em ?? null,
      // Para a extensão decidir se NADA mudou (então só mostra o Pix guardado, sem reprocessar):
      pix_ok: Boolean(p.pix),
      pix_origem: p.origem ?? null,
      pix_hash: p.pix ? hashPix(p.pix) : null, // nunca o Pix em si
      status: cliente?.ennychat_status ?? null,
      valor: cliente?.valor ?? null,
      vencimento: cliente?.vencimento ?? null, // "DD/MM/AAAA"
      operadora: cliente?.ennychat_operadora ?? null,
    });
  } catch (err) {
    erro500(res, err, 'estado');
  }
});

// ---------- GET /faturas/:idExterno/pix ----------
// Para o botão "Copiar Pix" da extensão. Só devolve com o boleto JÁ VINCULADO (OS, nome e vencimento conferidos) e status
// aceito: se o PDF for de outra pessoa, nada sai. Somente leitura.
router.get('/faturas/:idExterno/pix', async (req, res) => {
  try {
    const { idExterno } = req.params;
    if (!idExternoValido(idExterno)) return res.status(400).json({ error: 'Fatura inválida.' });
    res.set('Cache-Control', 'no-store');
    const cliente = await clientePorFatura(req.user.id, idExterno, COLUNAS_ESTADO);
    const { status_aceitos: aceitos } = await lerConfig();
    const p = await pixDaFatura(req.user.id, idExterno, cliente, aceitos);
    if (p.pix) return res.json({ estado: 'ok', pix: p.pix, linha_digitavel: p.linha_digitavel, origem: p.origem });
    res.json({ estado: 'indisponivel', motivo: p.motivo });
  } catch (err) {
    erro500(res, err, 'pix');
  }
});

// ---------- GET /pendencias ----------
// Faturas do operador (status aceito) que ainda não têm boleto vinculado, com o motivo. Alimenta a fila de pendências da extensão.
const MOTIVO_SEM_ANEXO = (c) => (c.valor === null || c.valor === undefined ? 'aguardando_valor' : 'aguardando_pdf');
// Legado (sem a migration-35): baixa clientes + anexos + faturas e monta a fila em JS.
async function pendenciasLegado(usuarioId, aceitos, m33) {
  const [cli, anx, fat] = await Promise.all([
    buscarTodos(() => supabase.from('clientes').select(m33 ? 'id, nome, os_numero, valor, pdf_path, ennychat_fatura_id, ennychat_status, ennychat_status_em, ennychat_operadora' : 'id, nome, os_numero, valor, pdf_path, ennychat_fatura_id, ennychat_status, ennychat_status_em')
      .eq('usuario_id', usuarioId).eq('campanha', 'cobranca').not('ennychat_fatura_id', 'is', null).order('id')),
    buscarTodos(() => supabase.from('ennychat_anexos').select('fatura_externa_id, estado, motivo, atualizado_em').eq('usuario_id', usuarioId).order('id')),
    m33 ? buscarTodos(() => supabase.from('ennychat_faturas').select('fatura_externa_id, pix_code').eq('usuario_id', usuarioId).not('pix_code', 'is', null).order('id')) : Promise.resolve({ data: [] }),
  ]);
  if (cli.error) throw cli.error;
  if (anx.error) throw anx.error;
  if (fat.error) throw fat.error;
  const comPixSite = new Set((fat.data || []).map((f) => f.fatura_externa_id));
  const ultimo = new Map();
  for (const a of anx.data || []) {
    const atual = ultimo.get(a.fatura_externa_id);
    if (!atual || a.atualizado_em > atual.atualizado_em) ultimo.set(a.fatura_externa_id, a);
  }
  return (cli.data || [])
    .filter((c) => avaliarStatus(c.ennychat_status, aceitos).permitido)
    .map((c) => ({ c, a: ultimo.get(c.ennychat_fatura_id) }))
    .filter(({ c, a }) => !(a?.estado === 'vinculado' && c.pdf_path) && !comPixSite.has(c.ennychat_fatura_id))
    .map(({ c, a }) => ({
      id_externo: c.ennychat_fatura_id,
      nome: c.nome,
      os: c.os_numero,
      operadora: c.ennychat_operadora ?? null,
      estado: a?.estado ?? 'aguardando',
      motivo: a?.motivo ?? (a?.estado === 'processando' ? null : OPERADORAS_SEM_PDF.has(c.ennychat_operadora) ? (c.valor === null || c.valor === undefined ? 'aguardando_valor' : 'aguardando_pix') : MOTIVO_SEM_ANEXO(c)),
      em: a?.atualizado_em ?? c.ennychat_status_em ?? null,
    }))
    .sort((x, y) => String(y.em ?? '').localeCompare(String(x.em ?? '')))
    .slice(0, 100);
}

// [2026-12] A fila é calculada no banco (função ennychat_pendencias, migration-35) e devolve só as <=100 linhas finais; antes
// baixava as três tabelas inteiras a cada chamada. Cache de 5s por usuário (a extensão consulta a lista com frequência); qualquer
// escrita nesta rota (sync, anexo, bloqueio, config) descarta o cache, então a lista nunca fica velha depois de uma ação.
const PENDENCIAS_TTL_MS = 5_000;
router.get('/pendencias', async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    const usuarioId = req.user.id;
    const { status_aceitos: aceitos } = await lerConfig();
    const itens = await cacheCurto(`ennychat:pend:${usuarioId}:${JSON.stringify(aceitos)}`, PENDENCIAS_TTL_MS, async () => {
      const rpc = await chamarRpc('ennychat_pendencias', { p_usuario: usuarioId, p_aceitos: Array.isArray(aceitos) ? aceitos : [] });
      if (!rpc.indisponivel) {
        return (rpc.data || []).map((l) => ({
          id_externo: l.id_externo, nome: l.nome, os: l.os, operadora: l.operadora ?? null, estado: l.estado, motivo: l.motivo ?? null, em: l.em ?? null,
        }));
      }
      return pendenciasLegado(usuarioId, aceitos, await temM33());
    });
    res.json({ total: itens.length, itens });
  } catch (err) {
    erro500(res, err, 'pendencias');
  }
});

export default router;
