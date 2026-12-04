import { Router } from 'express';
import multer from 'multer';
import { supabase, BUCKET, urlProxyArquivo, urlsProxyArquivo } from '../lib/supabase.js';
import { normalizarTelefone } from '../lib/telefone.js';
import { lerPaginacao } from '../lib/paginacao.js';
import { escaparFiltroPostgrest } from '../lib/filtros.js';
import { parseListaClientes, extrairNomesEContratosDeListaCrua } from '../lib/parseListaClientes.js';
import { registrarAuditoriaExclusao } from '../lib/auditoria.js';
import { propagarDadosFatura, vincularNumero, desvincularNumero, membrosDoGrupo } from '../lib/faturaPropagacao.js';
import { casarParesComClientes, normalizarTexto } from '../lib/nomeMatch.js';
import { cancelarItensPendentesDosClientes } from '../lib/tagsEfeito.js';
import { sugerirPromocoesSpd, proximaDataMesmoDia } from '../lib/promocaoSpd.js';
import { associarPendentesAoCliente } from '../lib/faturasPendentes.js';
import { associarPixPendenteAoCliente } from '../lib/pixPersistencia.js';
import { achatarTags } from '../lib/achatarTags.js';
import { iniciarVerificacao, statusVerificacao } from '../services/verificacaoVencimentos.js';
import { nomeArquivoSeguro } from '../lib/nomeArquivoSeguro.js';
import { comTratamentoDeErroUpload } from '../lib/uploadComTratamentoDeErro.js';
import { limiteSensivel, limiteImportacaoArquivo } from '../lib/rateLimit.js';
import { armazenamento } from '../lib/armazenamento.js';
import { buscarTodos } from '../lib/buscarTodos.js';
import { statsDisparoPorCliente, rpcAusente, marcarRpcAusente, erroDeFuncaoAusente } from '../lib/consultasAgregadas.js';
import { cadastrarOuLocalizar } from '../lib/cadastroEmLote.js';
import { normalizarListaTelefones, MAX_TELEFONES_AVULSOS } from '../lib/telefonesAvulsos.js';
import { normalizarVariantes } from '../lib/telefone.js';

const router = Router();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024 }, // 20MB -- evita upload gigante travar a request
  fileFilter: (req, file, cb) => {
    if (file.mimetype !== 'application/pdf') {
      return cb(new Error('Envie um arquivo PDF'));
    }
    cb(null, true);
  },
});
const uploadPdfComTratamentoDeErro = comTratamentoDeErroUpload(upload.single('pdf'), { limiteMb: 20, logPrefixo: '[clientes]' });

// [2026-08] SEGURANÇA: bucket "faturas" agora é privado. `pdf_url` nunca é lido
// direto do banco (a coluna é deprecated, ver comment on column no schema) --
// sempre recalculamos a partir de pdf_path na hora de responder.
// `clienteComSignedUrl`/`clientesComSignedUrls` fazem isso e substituem o
// campo `pdf_url` da resposta antes de devolver ao front (que continua
// lendo `cliente.pdf_url` normalmente, sem saber da mudança).
//
// [2026-08] O valor de `pdf_url` NÃO é mais uma signed URL do Supabase --
// é um path relativo ao proxy de arquivos deste backend (ver
// `urlProxyArquivo` em lib/supabase.js e routes/arquivos.routes.js), pra
// não expor o domínio do Supabase na barra de endereço do navegador quando
// o front abre o PDF. Os nomes das funções (`*ComSignedUrl*`) ficaram
// desatualizados de propósito -- renomear tocaria em todo lugar que as
// chama só por causa do nome, sem nenhum ganho real.
async function clienteComSignedUrl(cliente) {
  if (!cliente) return cliente;
  const pdf_url = urlProxyArquivo('faturas', cliente.pdf_path);
  return { ...cliente, pdf_url };
}

async function clientesComSignedUrls(clientes) {
  const urls = urlsProxyArquivo('faturas', clientes.map((c) => c.pdf_path));
  return clientes.map((c, i) => ({ ...c, pdf_url: urls[i] }));
}


// ---------------------------------------------------------------------------
// Conversor de lista crua -- recebe o texto colado (formato NOME/contrato/CPF/
// telefone(s)/Fatura/valor) e devolve as linhas já no layout da planilha modelo
// (1 linha por telefone). Só faz o parse -- não grava nada no banco ainda,
// pra dar chance de revisar antes de importar (ver POST /importar-lista).
router.post('/converter-lista', limiteSensivel, (req, res) => {
  const { texto } = req.body || {};
  if (!texto || typeof texto !== 'string' || !texto.trim()) {
    return res.status(400).json({ error: 'Cole o texto da lista de clientes no campo "texto"' });
  }

  const { itens, avisos } = parseListaClientes(texto);
  res.json({ itens, avisos, total: itens.length });
});

// Importa direto os itens já convertidos/revisados (upsert por telefone --
// mesmo comportamento do resto do sistema, não duplica cliente). Não grava
// PDF nenhum aqui -- isso continua casando depois pelo fluxo normal de
// Importar (zip + planilha), usando a coluna "arquivo" que esse conversor já
// deixa pronta no mesmo padrão (slug do nome).
// [2026-08] MULTI-TENANT: usuario_id sempre vem de req.user.id -- upsert
// escopado por (usuario_id, telefone), nunca só telefone (ver migration-13).
// [2026-08] SAFRAS: além de nome/telefone/valor, agora também persiste
// tipo_fatura (FPD/SPD), data_prazo e numero_contrato quando a lista crua
// trouxer essa informação (ver lib/parseListaClientes.js e
// migration-19-safras-faturas.sql). `safra` é coluna GERADA a partir de
// data_prazo -- nunca é enviada no upsert.
// [CRÍTICO] `vencimento` NÃO é preenchido a partir de `data_prazo` aqui --
// são conceitos diferentes (a data que vem na lista crua é o PRAZO final,
// não o vencimento original da fatura; o vencimento costuma ser ~30 dias
// ANTES do prazo). Preencher `vencimento` = `data_prazo` foi um bug real
// desta feature (ficava mostrando/mandando na mensagem uma data ~30 dias
// divergente da real). `vencimento` só é preenchido pela verificação real
// do PDF (ver services/verificacaoVencimentos.js) ou por cadastro manual.
router.post('/importar-lista', limiteSensivel, async (req, res) => {
  const { itens } = req.body || {};
  if (!Array.isArray(itens) || itens.length === 0) {
    return res.status(400).json({ error: 'Campo "itens" (array) é obrigatório' });
  }
  if (itens.length > 1000) {
    return res.status(413).json({ error: `Lote grande demais (${itens.length} linhas, limite 1000). Divida em partes menores.` });
  }

  // [2026-10] SÓ ADICIONA O QUE É NOVO: carrega a carteira de cobrança do operador uma vez e não regrava quem já está
  // cadastrado (mesmo telefone ou mesmo contrato) -- ver lib/duplicadosImportacao.js e lib/cadastroEmLote.js (núcleo
  // compartilhado com o Disparo: [2026-12] além de contar, devolve o id de cada cliente, novo ou já existente).
  const { data: existentes, error: existentesError } = await buscarTodos(() =>
    supabase
      .from('clientes')
      .select('id, nome, telefone, numero_contrato')
      .eq('usuario_id', req.user.id)
      .eq('campanha', 'cobranca')
      .order('id'),
  );
  if (existentesError) return res.status(500).json({ error: existentesError.message });

  const { resultados, criados: totalCriados, jaExistiam: totalJaExistiam } = await cadastrarOuLocalizar({
    supabase, usuarioId: req.user.id, itens, existentes,
  });
  const erros = resultados.filter((r) => r.erro).map((r) => ({ ...r.item, erro: r.erro }));
  const jaExistiam = resultados.filter((r) => !r.criado && r.cliente_id && !r.erro).map((r) => ({ nome: r.item.nome, motivo: r.motivo }));
  const criadosComId = resultados.filter((r) => r.criado).map((r) => ({ nome: r.item.nome, id: r.cliente_id }));

  // Mesmo comportamento do cadastro manual (POST /) -- ver comentário lá. [2026-12] Só vale a pena procurar se o
  // operador tem PDF avulso ou Pix pendente esperando (caso raro): sem isso, eram 2 consultas por cliente criado.
  if (criadosComId.length) {
    const [pend, pixPend] = await Promise.all([
      supabase.from('faturas_pendentes').select('id', { count: 'exact', head: true }).eq('usuario_id', req.user.id),
      supabase.from('pix_extracoes').select('id', { count: 'exact', head: true }).eq('usuario_id', req.user.id).is('cliente_id', null),
    ]);
    // Em caso de erro na checagem, assume que pode ter (comportamento antigo).
    const temPdfPendente = pend.error ? true : (pend.count ?? 0) > 0;
    const temPixPendente = pixPend.error ? true : (pixPend.count ?? 0) > 0;
    for (const c of criadosComId) {
      if (temPdfPendente) await associarPendentesAoCliente(c.id, c.nome, req.user.id);
      if (temPixPendente) await associarPixPendenteAoCliente(c.id, c.nome, req.user.id);
    }
  }

  res.status(201).json({
    criados: totalCriados,
    ja_existiam: totalJaExistiam,
    // Só uma amostra -- a lista inteira pode ter milhares de linhas.
    ja_existiam_amostra: jaExistiam.slice(0, 20),
    erros,
    total: itens.length,
    // [2026-12] id do cliente de cada linha (novo OU já cadastrado), na ordem enviada: o Disparo usa direto, sem
    // recarregar a carteira inteira só para descobrir ids.
    clientes: resultados.map((r) => ({ telefone: r.telefone, cliente_id: r.cliente_id, criado: r.criado })),
  });
});

// Lista clientes (paginado, com filtros busca/tag/com_pix/sem_pix)
// [2026-08] MULTI-TENANT: sempre filtrado por usuario_id -- cada operador só
// vê seus próprios clientes.
// ---------------------------------------------------------------------------
// "Importar clientes PAGOS" -- mesmo espírito de /converter-lista +
// /importar-lista (colar uma lista e deixar o sistema resolver), mas ao
// invés de CRIAR clientes, aqui a lista é só de NOMES de quem já pagou, e o
// que se quer é ACHAR esses clientes entre os já cadastrados e marcar todos
// com uma tag "Pago" (criada automaticamente se ainda não existir, já como
// `permite_disparo: false` -- então quem leva essa tag sai na hora dos
// disparos pendentes/futuros, mesmo efeito de qualquer outra tag desse tipo,
// ver lib/tagsEfeito.js e routes/tags.routes.js).
//
// Aceita 1 nome por linha (cole direto de uma planilha, uma coluna só).
// Devolve quem foi encontrado (e marcado) e quem não bateu com ninguém, pra
// o operador revisar/corrigir manualmente os que sobraram.
router.post('/importar-pagos', limiteSensivel, async (req, res) => {
  const { texto } = req.body || {};
  if (!texto || typeof texto !== 'string' || !texto.trim()) {
    return res.status(400).json({ error: 'Cole a lista de nomes no campo "texto" (1 nome por linha)' });
  }
  const usuarioId = req.user.id;

  // Mesmo reconhecimento de nome usado em "converter lista crua de clientes"
  // (ver parseListaClientes.js) -- aceita tanto colar só nomes (1 por linha)
  // quanto colar o mesmo bloco cru NOME/contrato/CPF/telefone(s)/Fatura/valor
  // do relatório de cobrança. [2026-09] Diferente de antes, o CONTRATO
  // (quando vem junto no texto colado) não é mais descartado -- é a forma
  // PRINCIPAL de achar o cliente certo (ver lib/nomeMatch.js, `casarCliente`)
  // -- evita marcar como pago o cliente ERRADO quando duas pessoas
  // cadastradas têm o mesmo nome.
  const paresColados = extrairNomesEContratosDeListaCrua(texto);
  // Dedup por nome+contrato (mesmo par pode repetir no texto colado sem
  // motivo real pra reprocessar 2x).
  const vistosDedup = new Set();
  const pares = paresColados.filter((p) => {
    const chave = `${p.nome}\u0000${p.numero_contrato ?? ''}`;
    if (vistosDedup.has(chave)) return false;
    vistosDedup.add(chave);
    return true;
  });
  if (!pares.length) return res.status(400).json({ error: 'Nenhum nome encontrado no texto colado' });
  if (pares.length > 2000) return res.status(400).json({ error: 'Máximo de 2000 nomes por importação' });

  const { data: clientes, error: clientesError } = await supabase
    .from('clientes')
    .select('id, nome, numero_contrato')
    .eq('usuario_id', usuarioId);
  if (clientesError) return res.status(500).json({ error: clientesError.message });

  // Garante a tag "Pago" (cria se ainda não existir pra este usuário --
  // mesma unique constraint de (usuario_id, lower(nome)) usada em POST /tags,
  // então uma corrida rara de criar duas é tratada como "já existe, usa ela").
  let tag = null;
  const { data: tagExistente } = await supabase
    .from('tags')
    .select('*')
    .eq('usuario_id', usuarioId)
    .ilike('nome', 'Pago')
    .maybeSingle();
  if (tagExistente) {
    tag = tagExistente;
  } else {
    const { data: tagCriada, error: tagError } = await supabase
      .from('tags')
      .insert({ usuario_id: usuarioId, nome: 'Pago', cor: '#16a34a', permite_disparo: false })
      .select()
      .single();
    if (tagError && tagError.code !== '23505') return res.status(500).json({ error: tagError.message });
    tag = tagCriada || (await supabase.from('tags').select('*').eq('usuario_id', usuarioId).ilike('nome', 'Pago').maybeSingle()).data;
  }
  if (!tag) return res.status(500).json({ error: 'Não foi possível localizar/criar a tag "Pago"' });

  // [2026-09] Nome colado bate com 2+ clientes cadastrados e não havia
  // contrato no texto pra desempatar -- não adivinha (marcar o errado como
  // pago é pior que deixar de fora pra revisão manual). Separado de
  // `nao_encontrados` pra UI poder orientar o operador a colar com o
  // contrato, em vez de só "nome não encontrado" (que sugeriria cadastrar de
  // novo, quando na real o cliente já existe, só que em duplicata de nome).
  const { encontrados, naoEncontrados, ambiguos } = casarParesComClientes(pares, clientes);

  if (encontrados.length) {
    const linhas = encontrados.map((e) => ({ cliente_id: e.cliente_id, tag_id: tag.id }));
    // upsert evita erro de unique (cliente_tags) se o cliente já tivesse a
    // tag "Pago" de uma importação anterior.
    const { error: upsertError } = await supabase.from('cliente_tags').upsert(linhas, { onConflict: 'cliente_id,tag_id', ignoreDuplicates: true });
    if (upsertError) return res.status(500).json({ error: upsertError.message });

    await cancelarItensPendentesDosClientes(encontrados.map((e) => e.cliente_id), usuarioId);
  }

  // [regra de negócio] "FPD pago entra na próxima safra como SPD" -- não
  // aplica sozinho (ver lib/promocaoSpd.js pra motivo), só sinaliza pro
  // operador confirmar cada um via POST /clientes/:id/promover-spd.
  const sugestoesSpd = encontrados.length ? await sugerirPromocoesSpd(encontrados.map((e) => e.cliente_id), usuarioId) : [];

  res.json({
    tag,
    total_colados: pares.length,
    encontrados,
    nao_encontrados: naoEncontrados,
    ambiguos,
    sugestoes_spd: sugestoesSpd,
  });
});

// [2026-09] IDENTIFICAR LISTA CRUA PRA DISPARO -- mesma lista crua colada de
// sempre (NOME/contrato/CPF/telefone(s)/Fatura/valor, ver
// lib/parseListaClientes.js), mas aqui só IDENTIFICA quem já está cadastrado
// -- NENHUM efeito colateral (não aplica tag, não cancela item pendente, não
// sugere promoção de safra -- isso é o que diferencia de /importar-pagos,
// que tem a mesma extração+casamento só que serve pra marcar como "Pago").
// O objetivo é montar rapidamente um grupo de disparo a partir de uma lista
// (ex.: relatório de inadimplência colado) sem precisar caçar cliente por
// cliente na tela de Clientes -- o front usa `encontrados[].cliente_id` pra
// pré-selecionar os destinatários na aba Disparo (ver EtapaDestinatarios em
// disparos.tsx), e o operador segue o fluxo normal (mensagem/variações/
// agendamento) a partir daí.
router.post('/identificar-lista', limiteSensivel, async (req, res) => {
  const { texto, cadastrar_novos: cadastrarNovos } = req.body || {};
  if (!texto || typeof texto !== 'string' || !texto.trim()) {
    return res.status(400).json({ error: 'Cole a lista de clientes no campo "texto"' });
  }
  const usuarioId = req.user.id;

  const paresColados = extrairNomesEContratosDeListaCrua(texto);
  const vistosDedup = new Set();
  const pares = paresColados.filter((p) => {
    const chave = `${p.nome} ${p.numero_contrato ?? ''}`;
    if (vistosDedup.has(chave)) return false;
    vistosDedup.add(chave);
    return true;
  });
  if (!pares.length) return res.status(400).json({ error: 'Nenhum nome encontrado no texto colado' });
  if (pares.length > 2000) return res.status(400).json({ error: 'Máximo de 2000 nomes por identificação' });

  // [2026-09] Escopado a campanha='cobranca' -- é a carteira que a aba
  // Disparo usa (ver useAppState/clientesPaginados.ts, sem filtro explícito
  // de campanha = 'cobranca'). Sem esse filtro, um cliente de Ativação Chip
  // podia "casar" aqui e depois sumir silenciosamente da pré-seleção (o
  // front não tem esse cliente carregado) ou, pior, ser ignorado na hora de
  // criar o envio (campanha do envio não bate com a do cliente, ver
  // resolverClienteIds em routes/envios.routes.js).
  const { data: clientes, error: clientesError } = await supabase
    .from('clientes')
    .select('id, nome, numero_contrato, telefone')
    .eq('usuario_id', usuarioId)
    .eq('campanha', 'cobranca');
  if (clientesError) return res.status(500).json({ error: clientesError.message });

  // [2026-09] `incluirTodosOsAmbiguos: true` -- diferente de /importar-pagos
  // (nunca adivinha, marcar o cliente errado como pago é caro), aqui é
  // grupo de DISPARO: pedido explícito do operador pra não deixar nome
  // ambíguo de fora, manda pra todos os candidatos daquele nome em vez de
  // exigir contrato pra desempatar.
  const { encontrados, naoEncontrados, ambiguos } = casarParesComClientes(pares, clientes, {
    incluirTodosOsAmbiguos: true,
  });

  // [2026-12] `cadastrar_novos`: quem foi colado e NÃO está cadastrado é cadastrado agora (com os dados da própria lista: nome,
  // telefone(s), contrato, valor, prazo...) e entra no lote -- "a mesma lista que uso para subir os clientes". Telefone/contrato
  // que já existam em outro cadastro não duplicam: usa o cadastro existente. Bloco sem telefone na lista não dá para cadastrar:
  // fica em `nao_encontrados`.
  let criados = 0;
  let aindaNaoEncontrados = naoEncontrados;
  const errosCadastro = [];
  if (cadastrarNovos === true && naoEncontrados.length) {
    const faltam = new Set(naoEncontrados);
    const { itens: linhas } = parseListaClientes(texto);
    const itensNovos = linhas.filter((l) => faltam.has(l.nome));
    if (itensNovos.length) {
      const { resultados, criados: n } = await cadastrarOuLocalizar({
        supabase, usuarioId, itens: itensNovos, existentes: clientes, variantes: true,
      });
      criados = n;
      const vistos = new Set(encontrados.map((e) => e.cliente_id));
      const resolvidos = new Set();
      for (const r of resultados) {
        if (r.erro) {
          errosCadastro.push({ nome: r.item.nome, erro: r.erro });
          continue;
        }
        resolvidos.add(r.item.nome);
        if (!r.cliente_id || vistos.has(r.cliente_id)) continue;
        vistos.add(r.cliente_id);
        encontrados.push({
          nome_colado: r.item.nome,
          cliente_id: r.cliente_id,
          cliente_nome: r.criado ? r.item.nome : (clientes.find((c) => c.id === r.cliente_id)?.nome ?? r.item.nome),
          cliente_telefone: r.telefone,
          ...(r.criado ? { novo: true } : {}),
        });
      }
      aindaNaoEncontrados = naoEncontrados.filter((nome) => !resolvidos.has(nome));
    }
  }

  res.json({
    total_colados: pares.length,
    encontrados,
    nao_encontrados: aindaNaoEncontrados,
    ambiguos,
    cadastrados: criados,
    erros_cadastro: errosCadastro,
  });
});

// [2026-12] "Colar números" no Disparo: cada número vira um cliente da carteira de cobrança -- o que já existe (mesmo telefone,
// com ou sem o 9º dígito) é só localizado; o que não existe é cadastrado na hora (nome provisório "Cliente (11) 99999-9999",
// que o operador corrige depois na tela Clientes). Devolve os ids para o front montar o lote de clientes normalmente.
router.post('/resolver-telefones', limiteSensivel, async (req, res) => {
  const { telefones } = req.body || {};
  if (!Array.isArray(telefones) && typeof telefones !== 'string') {
    return res.status(400).json({ error: 'Campo "telefones" (lista) é obrigatório' });
  }
  const { validos, invalidos, repetidos } = normalizarListaTelefones(telefones);
  if (!validos.length) {
    return res.status(400).json({ error: 'nenhum número válido na lista', invalidos: invalidos.slice(0, 50) });
  }
  if (validos.length > MAX_TELEFONES_AVULSOS) {
    return res.status(400).json({ error: `lista grande demais (${validos.length} números, limite ${MAX_TELEFONES_AVULSOS}). Divida em partes.` });
  }
  const usuarioId = req.user.id;

  // Só os telefones da lista (e suas variantes com/sem 9º dígito): não baixa a carteira inteira por causa de uma colagem.
  const procurados = [...new Set(validos.flatMap((t) => normalizarVariantes(t)))];
  const existentes = [];
  for (let i = 0; i < procurados.length; i += 100) {
    const { data, error } = await supabase
      .from('clientes').select('id, nome, telefone, numero_contrato')
      .eq('usuario_id', usuarioId).eq('campanha', 'cobranca').in('telefone', procurados.slice(i, i + 100));
    if (error) return res.status(500).json({ error: error.message });
    existentes.push(...(data || []));
  }
  const nomePorId = new Map(existentes.map((c) => [c.id, c.nome]));

  const { resultados, criados } = await cadastrarOuLocalizar({
    supabase,
    usuarioId,
    itens: validos.map((numero) => ({ nome: `Cliente ${formatarTelefoneBr(numero)}`, numero })),
    existentes,
    variantes: true,
  });
  const itens = [];
  const erros = [];
  const vistos = new Set();
  for (const r of resultados) {
    if (r.erro || !r.cliente_id) {
      erros.push({ telefone: r.telefone, erro: r.erro ?? 'não foi possível cadastrar' });
      continue;
    }
    if (vistos.has(r.cliente_id)) continue; // dois números (com/sem 9) do mesmo cadastro
    vistos.add(r.cliente_id);
    itens.push({ cliente_id: r.cliente_id, telefone: r.telefone, nome: r.criado ? r.item.nome : (nomePorId.get(r.cliente_id) ?? r.item.nome), criado: r.criado });
  }
  res.json({ itens, criados, existentes: itens.length - criados, invalidos: invalidos.slice(0, 50), total_invalidos: invalidos.length, repetidos, erros });
});

// "5511999999999" -> "(11) 99999-9999" (nome provisório de cliente cadastrado só pelo número).
function formatarTelefoneBr(tel) {
  const d = String(tel).replace(/^55/, '');
  if (d.length === 11) return `(${d.slice(0, 2)}) ${d.slice(2, 7)}-${d.slice(7)}`;
  if (d.length === 10) return `(${d.slice(0, 2)}) ${d.slice(2, 6)}-${d.slice(6)}`;
  return tel;
}

// [CRÍTICO] "Rodar verificação" de vencimento -- varre os PDFs já anexados
// (`pdf_path`) e tenta achar a data de vencimento real impressa no boleto
// via OCR (mesmo Worker/lógica do Extrator de PIX, ver
// services/verificacaoVencimentos.js). NUNCA mexe em `data_prazo` -- só
// preenche `vencimento`, que é um dado diferente (ver comentário em
// POST /importar-lista). Roda em background (job em memória, 1 por
// usuário) -- devolve na hora, o front consulta o progresso pelo GET abaixo.
router.post('/verificar-vencimentos', (req, res) => {
  const apenasPendentes = req.body?.apenas_pendentes !== false;
  const estado = iniciarVerificacao(req.user.id, { apenasPendentes });
  res.status(202).json(estado);
});

router.get('/verificar-vencimentos/status', (req, res) => {
  res.json(statusVerificacao(req.user.id));
});

router.get('/', async (req, res) => {
  const { busca, tag, com_pix, sem_pix, com_pdf, sem_pdf, recebeu_disparo, safra, tipo_fatura, cadastrado_de, cadastrado_ate } = req.query;
  const { from, to } = lerPaginacao(req.query, { perPageDefault: 1000, perPageMax: 5000 });
  // [2026-09] ATIVAÇÃO CHIP: campanha separa as duas carteiras (ver
  // migration-25-ativacao-chip.sql) -- sem filtro explícito, sempre
  // 'cobranca' (comportamento de sempre, a tela de Clientes nunca passa esse
  // parâmetro). A tela de Ativação Chip passa ?campanha=chip_ativacao.
  const campanha = req.query.campanha === 'chip_ativacao' ? 'chip_ativacao' : 'cobranca';

  // [2026-12] Filtro "recebeu disparo": o banco resolve (função clientes_por_disparo, migration-35, devolve SETOF clientes
  // e aceita os mesmos filtros/ordem/paginação). Antes montava listas de até 20 mil ids de lotes e de clientes e as mandava
  // na URL do `.in()` -- estourava o limite e truncava em 1000. Sem a migration, cai no caminho antigo.
  const filtroDisparo = recebeu_disparo === 'true' || recebeu_disparo === 'false';
  const campos = '*, cliente_tags(tags(id, nome, cor))';
  const montarBase = (viaRpc) =>
    viaRpc
      ? supabase
          .rpc('clientes_por_disparo', { p_usuario: req.user.id, p_recebeu: recebeu_disparo === 'true' }, { count: 'exact' })
          .select(campos)
          .eq('campanha', campanha)
          .order('nome')
      : supabase.from('clientes').select(campos, { count: 'exact' }).eq('usuario_id', req.user.id).eq('campanha', campanha).order('nome');

  // Filtros comuns às duas formas de montar a query (com ou sem a função do banco).
  const REGEX_DATA_ISO = /^\d{4}-\d{2}-\d{2}$/;
  const aplicarFiltros = (q) => {
    if (busca) {
      const buscaEscapada = escaparFiltroPostgrest(busca);
      q = q.or(`nome.ilike.%${buscaEscapada}%,telefone.ilike.%${buscaEscapada}%`);
    }
    if (com_pix === 'true' || com_pix === '1') q = q.not('pix_code', 'is', null);
    if (sem_pix === 'true' || sem_pix === '1') q = q.is('pix_code', null);
    // com_pdf/sem_pdf: usado pela "rodar verificação" do Extrator de Pix, que
    // busca quem tem PDF mas ainda não tem Pix (ver routes/pix.tsx).
    if (com_pdf === 'true' || com_pdf === '1') q = q.not('pdf_path', 'is', null);
    if (sem_pdf === 'true' || sem_pdf === '1') q = q.is('pdf_path', null);
    // [2026-08] SAFRAS: filtro por mês/ano de prazo ('YYYY-MM', ver
    // migration-19-safras-faturas.sql) e por tipo de fatura (FPD/SPD) -- usado
    // pela tela /safras pra listar quem compõe uma safra específica.
    if (safra) q = q.eq('safra', safra);
    if (tipo_fatura === 'FPD' || tipo_fatura === 'SPD') q = q.eq('tipo_fatura', tipo_fatura);
    // [2026-09] Filtro por DATA DE CADASTRO (`created_at`, timestamptz) --
    // usado pela Ativação Chip (lista paginada no servidor). `cadastrado_de`/
    // `cadastrado_ate` vêm sempre "YYYY-MM-DD" (de um `<input type="date">`);
    // Brasil não observa horário de verão desde 2019 (mesma premissa fixa de
    // -03:00 usada em dispatchQueue.js).
    if (cadastrado_de && REGEX_DATA_ISO.test(cadastrado_de)) q = q.gte('created_at', `${cadastrado_de}T00:00:00-03:00`);
    if (cadastrado_ate && REGEX_DATA_ISO.test(cadastrado_ate)) q = q.lte('created_at', `${cadastrado_ate}T23:59:59.999-03:00`);
    return q;
  };

  // Filtro por tag: cliente_tags não tem usuario_id próprio, mas a query principal já restringe o dono
  // (`usuario_id`), então um cliente_id de outro usuário que aparecesse aqui não vazaria.
  let clienteIdsPorTag = null;
  if (tag) {
    const { data: relacoes, error: tagError } = await supabase.from('cliente_tags').select('cliente_id').eq('tag_id', tag);
    if (tagError) return res.status(500).json({ error: tagError.message });
    clienteIdsPorTag = (relacoes || []).map((r) => r.cliente_id);
    if (!clienteIdsPorTag.length) return res.json({ itens: [], total: 0 });
  }

  // Caminho antigo do filtro "recebeu disparo" (só roda sem a migration-35): resolve o conjunto de ids antes da query.
  // Frágil (ids na URL, teto de 1000 linhas) -- por isso a função do banco existe.
  const idsComDisparoLegado = async () => {
    const { data: envios } = await supabase.from('envios').select('id').eq('usuario_id', req.user.id).limit(20000);
    const envioIds = (envios || []).map((e) => e.id);
    if (!envioIds.length) return [];
    const { data: itens } = await supabase.from('envio_itens').select('cliente_id').in('envio_id', envioIds).eq('status', 'enviado').limit(20000);
    return [...new Set((itens || []).map((i) => i.cliente_id).filter(Boolean))];
  };

  const executar = async (viaRpc) => {
    let q = montarBase(viaRpc);
    q = aplicarFiltros(q);
    if (clienteIdsPorTag) q = q.in('id', clienteIdsPorTag);
    if (filtroDisparo && !viaRpc) {
      const comDisparo = await idsComDisparoLegado();
      if (recebeu_disparo === 'true') {
        if (!comDisparo.length) return { data: [], count: 0, error: null };
        q = q.in('id', comDisparo);
      } else if (comDisparo.length) {
        q = q.not('id', 'in', `(${comDisparo.join(',')})`);
      }
    }
    return q.range(from, to);
  };

  let resultado = await executar(filtroDisparo && !rpcAusente('clientes_por_disparo'));
  if (filtroDisparo && erroDeFuncaoAusente(resultado.error)) {
    marcarRpcAusente('clientes_por_disparo');
    resultado = await executar(false);
  }
  const { data, error, count } = resultado;
  if (error) return res.status(500).json({ error: error.message });

  const clientesBase = (data || []).map(achatarTags);

  // Contagem de disparos recebidos + status/data do ÚLTIMO envio, por cliente
  // (só da página atual, pra não pesar a listagem inteira numa carteira
  // grande) -- mostrados como badge/coluna na tela de Clientes (que agora
  // também absorve a antiga tela de Faturas, ver CONTEXTO.md).
  // [bug] `ultimo_envio_status`/`ultimo_envio_em` (tipados em lib/types.ts)
  // nunca eram calculados em lugar nenhum do backend -- toda tela que os lia
  // (ficha do cliente, ex-tela /faturas) sempre via "Sem envio"/"—", mesmo
  // pra quem já tinha recebido disparo de verdade. Calculado aqui a partir da
  // mesma consulta a envio_itens que já buscava a contagem, pegando por
  // cliente o item de `created_at` mais recente (qualquer status -- "último
  // envio" inclui erro/número inválido, não só sucesso).
  const idsDaPagina = clientesBase.map((c) => c.id);
  // [2026-12] Função do banco (migration-35) em vez de baixar os itens de TODOS os lotes do usuário; ver lib/consultasAgregadas.js.
  const statsPorCliente = idsDaPagina.length ? await statsDisparoPorCliente(req.user.id, idsDaPagina) : new Map();

  const clientes = await clientesComSignedUrls(
    clientesBase.map((c) => {
      const st = statsPorCliente.get(c.id);
      return {
        ...c,
        disparos_recebidos: st?.enviados || 0,
        ultimo_envio_em: st?.ultimo_em ?? null,
        ultimo_envio_status: st?.ultimo_status ?? null,
      };
    }),
  );
  // [2026-09 CRÍTICO] Antes devolvia só o array (`res.json(clientes)`), sem
  // `total` -- acima do perPageDefault (1000), a lista vinha CORTADA sem
  // nenhum sinal disso pro front perceber (filtro/contagem/"selecionar
  // todos"/dashboard operavam sobre uma fatia da carteira). Mesmo padrão já
  // usado em GET /supervisor/faturas -- ver lib/clientesPaginados.ts no
  // front, que pagina até trazer tudo usando esse total.
  res.json({ itens: clientes, total: count ?? clientes.length });
});

// Busca um cliente específico
router.get('/:id', async (req, res) => {
  const { id } = req.params;
  const { data, error } = await supabase
    .from('clientes')
    .select('*, cliente_tags(tags(id, nome, cor))')
    .eq('id', id)
    .eq('usuario_id', req.user.id)
    .maybeSingle();

  if (error) return res.status(500).json({ error: error.message });
  if (!data) return res.status(404).json({ error: 'Cliente não encontrado' });
  const vinculados = await membrosDoGrupo(id, req.user.id);
  res.json({ ...(await clienteComSignedUrl(achatarTags(data))), vinculados });
});

// Cria cliente (sem PDF ainda)
router.post('/', async (req, res) => {
  const { nome, telefone, valor, vencimento, campanha } = req.body;

  if (!nome || !telefone) {
    return res.status(400).json({ error: 'nome e telefone são obrigatórios' });
  }
  if (campanha !== undefined && campanha !== 'cobranca' && campanha !== 'chip_ativacao') {
    return res.status(400).json({ error: "campanha deve ser 'cobranca' ou 'chip_ativacao'" });
  }

  // aceita "150,00" (padrão BR) além de "150.00" -- coluna no banco é numérica e rejeita vírgula
  const valorNormalizado = valor ? String(valor).trim().replace(',', '.') : null;
  const telefoneNormalizado = normalizarTelefone(telefone);
  if (!telefoneNormalizado) {
    return res.status(400).json({ error: 'telefone inválido' });
  }

  const { data, error } = await supabase
    .from('clientes')
    .insert({
      usuario_id: req.user.id,
      nome,
      telefone: telefoneNormalizado,
      valor: valorNormalizado,
      vencimento,
      ...(campanha ? { campanha } : {}),
    })
    .select()
    .single();

  // 23505 = já existe cliente com este telefone nesta carteira (índice único).
  if (error?.code === '23505') {
    return res.status(409).json({ error: 'Já existe um cliente com este telefone nesta carteira.' });
  }
  if (error) return res.status(500).json({ error: error.message });

  // [2026-08] "Upload de faturas avulsas, sem planilha": se já existir um
  // PDF avulso esperando por um cliente com este nome (subido antes deste
  // cadastro existir), associa agora -- ver lib/faturasPendentes.js.
  // Best-effort: nunca falha a criação do cliente por causa disso.
  // [2026-09 CRÍTICO] Só faz sentido pra campanha 'cobranca' -- PDF/Pix não
  // existe pra Ativação Chip. Sem essa checagem, um cliente de chip recém-
  // criado (esta rota aceita `campanha` no corpo) podia "roubar" um PDF/Pix
  // pendente de um cliente de cobrança de nome parecido que ainda nem tinha
  // sido cadastrado.
  if (data.campanha === 'cobranca') {
    await associarPendentesAoCliente(data.id, data.nome, req.user.id);
    // [2026-09] Mesma ideia, pra Pix já extraído sem cliente ainda (ver
    // lib/pixPersistencia.js, associarPixPendenteAoCliente).
    await associarPixPendenteAoCliente(data.id, data.nome, req.user.id);
  }

  res.status(201).json({ ...data, tags: [] });
});

// Upload/associação do PDF da fatura a um cliente.
// [2026-08] O backend NÃO extrai mais o Pix do PDF (removido @napi-rs/canvas +
// jsQR + pdfjs-dist daqui). O navegador já fatia o PDF e chama o Cloudflare
// Worker de OCR ANTES de mandar o arquivo pra cá (ver
// frontend/src/lib/pixWorkerClient.ts) -- os campos pixCode/valor/vencimento/
// linhaDigitavel, se enviados no body junto do arquivo, já vêm prontos do
// Worker; esta rota só guarda o PDF no Storage e persiste o que recebeu.
// [2026-09] `limiteImportacaoArquivo`, não `limiteSensivel` -- esta rota é
// chamada 1 vez POR ARQUIVO dentro do fluxo em lote do Extrator de Pix (ver
// routes/pix.tsx, `extrair()`, batches de 10), não só manualmente 1 PDF por
// vez na ficha do cliente. Ver comentário completo em lib/rateLimit.js.
router.post('/:id/pdf', limiteImportacaoArquivo, uploadPdfComTratamentoDeErro, async (req, res) => {
  const { id } = req.params;
  if (!req.file) return res.status(400).json({ error: 'arquivo pdf não enviado' });

  // Confirma que o cliente é do usuário autenticado ANTES de gravar qualquer
  // coisa no Storage -- sem isso, um id de cliente de outro usuário (mesmo
  // que difícil de adivinhar, é um UUID) permitiria sobrescrever o PDF dele.
  const { data: donoCliente } = await supabase.from('clientes').select('id').eq('id', id).eq('usuario_id', req.user.id).maybeSingle();
  if (!donoCliente) return res.status(404).json({ error: 'Cliente não encontrado' });

  const caminho = `${id}/${Date.now()}-${nomeArquivoSeguro(req.file.originalname)}`;

  const { error: uploadError } = await armazenamento
    .from(BUCKET)
    .upload(caminho, req.file.buffer, { contentType: 'application/pdf', upsert: true });

  if (uploadError) return res.status(500).json({ error: uploadError.message });

  // Não grava mais getPublicUrl() -- o bucket é privado, uma URL "pública"
  // dele nem funcionaria. pdf_path é a fonte da verdade; a URL assinada é
  // calculada sob demanda em cada resposta (clienteComSignedUrl abaixo).
  const { pixCode, valor, vencimento, linhaDigitavel } = req.body || {};

  // [2026-08] NÚMEROS VINCULADOS: se este cliente tiver outro(s) número(s)
  // apontando pra ele (ou apontar pra outro), o PDF/pix/valor/vencimento
  // valem pro grupo inteiro, não só pra esta linha -- ver
  // lib/faturaPropagacao.js e migration-15.
  const { data, error } = await propagarDadosFatura(id, req.user.id, {
    pdf_path: caminho,
    pix_code: pixCode || null,
    ...(valor ? { valor } : {}),
    ...(vencimento ? { vencimento } : {}),
    ...(linhaDigitavel ? { linha_digitavel: linhaDigitavel } : {}),
    pdf_atualizado_em: new Date().toISOString(),
  });

  if (error) return res.status(500).json({ error: error.message });
  const clienteAtualizado = (data || []).find((c) => c.id === id) || data?.[0];
  res.json(await clienteComSignedUrl(achatarTags(clienteAtualizado)));
});

// Atualiza cliente
router.put('/:id', async (req, res) => {
  const { id } = req.params;
  const {
    nome, telefone, valor, vencimento, tipo_fatura, data_prazo, numero_contrato, data_contrato,
    // [2026-09] ATIVAÇÃO CHIP: campos exclusivos dessa campanha (ver
    // migration-25-ativacao-chip.sql) -- ficam undefined/ignorados pra
    // clientes de cobrança, que nunca mandam esses campos.
    telefone_2, telefone_3, operadora, os_numero, cpf, cidade, bko_responsavel, vendedor,
  } = req.body;

  if (tipo_fatura !== undefined && tipo_fatura !== null && tipo_fatura !== 'FPD' && tipo_fatura !== 'SPD') {
    return res.status(400).json({ error: "tipo_fatura deve ser 'FPD', 'SPD' ou null" });
  }

  // `valor` só entra no update se foi de fato enviado no body -- antes,
  // `valor ? ... : null` recaía em `null` sempre que o campo vinha
  // ausente/undefined (não só quando o usuário queria limpá-lo), então
  // qualquer PUT parcial que não reenviasse o valor (ex: editar só o nome via
  // outra tela/integração) apagava silenciosamente o valor já cadastrado do
  // cliente. Agora só grava algo em `valor` quando a chave foi enviada; para
  // limpar de propósito, o chamador ainda pode mandar `valor: ""`/`null`.
  const valorFoiEnviado = Object.prototype.hasOwnProperty.call(req.body, 'valor');
  const valorNormalizado = valor ? String(valor).trim().replace(',', '.') : null;
  const telefoneNormalizado = telefone ? normalizarTelefone(telefone) : undefined;
  if (telefone && !telefoneNormalizado) {
    return res.status(400).json({ error: 'telefone inválido' });
  }

  // nome/telefone são por linha (não propagam pro grupo); valor/vencimento
  // são dados da FATURA e propagam pros números vinculados (ver
  // lib/faturaPropagacao.js) -- gravados juntos numa mesma chamada, senão o
  // grupo ficaria com valor/vencimento divergente entre os números.
  const telefone2Normalizado = telefone_2 !== undefined ? (telefone_2 ? normalizarTelefone(telefone_2) : null) : undefined;
  const telefone3Normalizado = telefone_3 !== undefined ? (telefone_3 ? normalizarTelefone(telefone_3) : null) : undefined;

  const { error: errorProprios } = await supabase
    .from('clientes')
    .update({
      ...(nome !== undefined ? { nome } : {}),
      ...(telefoneNormalizado ? { telefone: telefoneNormalizado } : {}),
      // Campos de Ativação Chip -- só entram no update se enviados.
      ...(telefone2Normalizado !== undefined ? { telefone_2: telefone2Normalizado } : {}),
      ...(telefone3Normalizado !== undefined ? { telefone_3: telefone3Normalizado } : {}),
      ...(operadora !== undefined ? { operadora } : {}),
      ...(os_numero !== undefined ? { os_numero } : {}),
      ...(cpf !== undefined ? { cpf } : {}),
      ...(cidade !== undefined ? { cidade } : {}),
      ...(bko_responsavel !== undefined ? { bko_responsavel } : {}),
      ...(vendedor !== undefined ? { vendedor } : {}),
    })
    .eq('id', id)
    .eq('usuario_id', req.user.id);
  if (errorProprios) return res.status(500).json({ error: errorProprios.message });

  const { data, error } = await propagarDadosFatura(id, req.user.id, {
    ...(valorFoiEnviado ? { valor: valorNormalizado } : {}),
    ...(vencimento !== undefined ? { vencimento } : {}),
    ...(tipo_fatura !== undefined ? { tipo_fatura } : {}),
    ...(data_prazo !== undefined ? { data_prazo } : {}),
    ...(numero_contrato !== undefined ? { numero_contrato } : {}),
    ...(data_contrato !== undefined ? { data_contrato } : {}),
  });
  if (error) return res.status(500).json({ error: error.message });

  const { data: atualizado, error: buscaError } = await supabase
    .from('clientes')
    .select('*, cliente_tags(tags(id, nome, cor))')
    .eq('id', id)
    .eq('usuario_id', req.user.id)
    .maybeSingle();
  if (buscaError) return res.status(500).json({ error: buscaError.message });
  if (!atualizado) return res.status(404).json({ error: 'Cliente não encontrado' });
  res.json(await clienteComSignedUrl(achatarTags(atualizado)));
});

// Vincula outro cliente (outro número de telefone) como o MESMO cliente --
// a partir daqui, PDF/pix/valor/vencimento gravados em qualquer um dos dois
// valem pro grupo inteiro (ver lib/faturaPropagacao.js e migration-15).
// Nome/telefone de cada linha continuam próprios, não mudam.
router.post('/:id/vincular/:outroId', async (req, res) => {
  const { id, outroId } = req.params;
  try {
    await vincularNumero(id, outroId, req.user.id);
    const { data } = await supabase
      .from('clientes')
      .select('*, cliente_tags(tags(id, nome, cor))')
      .eq('id', id)
      .eq('usuario_id', req.user.id)
      .maybeSingle();
    const vinculados = await membrosDoGrupo(id, req.user.id);
    res.json({ ...(await clienteComSignedUrl(achatarTags(data))), vinculados });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Desvincula este cliente do grupo -- volta a ser um número independente
// (não apaga nada, só para de espelhar a fatura dali pra frente).
router.delete('/:id/vincular', async (req, res) => {
  const { id } = req.params;
  try {
    await desvincularNumero(id, req.user.id);
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Grava só o Pix (sem mexer no PDF) -- usado pela "rodar verificação" do
// Extrator de Pix, que roda o QR de novo em cima do PDF já salvo de quem
// tem PDF mas ainda não tem Pix, e só precisa persistir o código achado.
// Propaga pro grupo igual ao upload de PDF.
router.patch('/:id/pix', async (req, res) => {
  const { id } = req.params;
  const { pixCode } = req.body || {};
  if (!pixCode || typeof pixCode !== 'string') {
    return res.status(400).json({ error: 'pixCode é obrigatório' });
  }

  const { data, error } = await propagarDadosFatura(id, req.user.id, { pix_code: pixCode });
  if (error) return res.status(500).json({ error: error.message });
  const clienteAtualizado = (data || []).find((c) => c.id === id) || data?.[0];
  if (!clienteAtualizado) return res.status(404).json({ error: 'Cliente não encontrado' });
  res.json(await clienteComSignedUrl(achatarTags(clienteAtualizado)));
});

// Histórico de envios de um cliente específico
router.get('/:id/historico', async (req, res) => {
  const { id } = req.params;

  // Confirma dono antes de listar histórico (envio_itens não tem usuario_id
  // próprio -- passa pela referência cliente_id -> clientes.usuario_id).
  const { data: donoCliente } = await supabase.from('clientes').select('id').eq('id', id).eq('usuario_id', req.user.id).maybeSingle();
  if (!donoCliente) return res.status(404).json({ error: 'Cliente não encontrado' });

  const { data, error } = await supabase
    .from('envio_itens')
    .select('id, status, status_entrega, erro, enviado_em, created_at, envios(template_mensagem, created_at)')
    .eq('cliente_id', id)
    .order('created_at', { ascending: false });

  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

// [regra de negócio] Confirma a promoção FPD -> SPD de um cliente (ver
// lib/promocaoSpd.js). Só aplica quando o operador chama explicitamente --
// nunca é automático. Body opcional `data_prazo` (YYYY-MM-DD) sobrescreve a
// data sugerida, pro caso do operador já saber o vencimento real do SPD
// (vindo do relatório de cobrança) em vez de usar a estimativa "mesmo dia do
// mês seguinte".
router.post('/:id/promover-spd', async (req, res) => {
  const { id } = req.params;
  const { data_prazo: dataPrazoOverride } = req.body || {};

  const { data: cliente, error: buscaError } = await supabase
    .from('clientes')
    .select('id, tipo_fatura, data_prazo')
    .eq('id', id)
    .eq('usuario_id', req.user.id)
    .maybeSingle();
  if (buscaError) return res.status(500).json({ error: buscaError.message });
  if (!cliente) return res.status(404).json({ error: 'Cliente não encontrado' });

  const novaData = dataPrazoOverride || proximaDataMesmoDia(cliente.data_prazo);
  if (!novaData) {
    return res.status(400).json({ error: 'Não foi possível calcular a nova data de prazo -- informe "data_prazo" no corpo da requisição' });
  }

  // [CRÍTICO] Não sobrescreve `vencimento` aqui -- é o prazo do NOVO ciclo
  // (SPD), não o vencimento real da fatura (ver comentário em
  // POST /importar-lista sobre por que esses dois campos são diferentes).
  // O vencimento do SPD só é conhecido de verdade quando o PDF/boleto dessa
  // fatura for anexado e verificado.
  const { data, error } = await propagarDadosFatura(id, req.user.id, {
    tipo_fatura: 'SPD',
    data_prazo: novaData,
  });
  if (error) return res.status(500).json({ error: error.message });
  const clienteAtualizado = (data || []).find((c) => c.id === id) || data?.[0];
  if (!clienteAtualizado) return res.status(404).json({ error: 'Cliente não encontrado' });
  res.json(await clienteComSignedUrl(achatarTags(clienteAtualizado)));
});

// Remove cliente (e o PDF associado no Storage, se houver).
// [2026-08] SEGURANÇA: registra em auditoria_exclusoes quem apagou, quando e
// os dados do cliente removido (nome/telefone/path do PDF) -- rastreabilidade
// exigida pra operações sobre dados pessoais (LGPD). req.user vem do
// middleware requireAuth (token Supabase Auth já validado antes de chegar
// aqui). [2026-08] MULTI-TENANT: só apaga se o cliente for do usuário logado.
router.delete('/:id', async (req, res) => {
  const { id } = req.params;

  const { data: cliente } = await supabase
    .from('clientes')
    .select('nome, telefone, pdf_path')
    .eq('id', id)
    .eq('usuario_id', req.user.id)
    .maybeSingle();

  if (!cliente) return res.status(404).json({ error: 'Cliente não encontrado' });

  // [2026-09] `envio_itens`/`tratativas` são `on delete cascade` a partir de
  // `clientes` (ver supabase-schema.sql / migration-20) -- apagar o cliente
  // some com todo o histórico de disparo e de tratativa de cobrança JUNTO,
  // sem deixar rastro nenhum. Conta ANTES de apagar (depois não tem mais
  // como) só pra registrar quantos itens se perderam na mesma linha de
  // auditoria -- não impede a exclusão, só documenta o que ela levou junto.
  const [{ count: enviosApagados }, { count: tratativasApagadas }] = await Promise.all([
    supabase.from('envio_itens').select('id', { count: 'exact', head: true }).eq('cliente_id', id),
    supabase.from('tratativas').select('id', { count: 'exact', head: true }).eq('cliente_id', id),
  ]);

  const { error } = await supabase.from('clientes').delete().eq('id', id).eq('usuario_id', req.user.id);
  if (error) return res.status(500).json({ error: error.message });

  await registrarAuditoriaExclusao({
    entidade: 'cliente',
    entidadeId: id,
    usuario: req.user,
    detalhes: {
      nome: cliente.nome,
      telefone: cliente.telefone,
      pdf_path: cliente.pdf_path || null,
      envio_itens_apagados_em_cascata: enviosApagados ?? 0,
      tratativas_apagadas_em_cascata: tratativasApagadas ?? 0,
    },
  });

  if (cliente.pdf_path) {
    const { error: storageError } = await armazenamento.from(BUCKET).remove([cliente.pdf_path]);
    if (storageError) console.error('[clientes] erro ao remover pdf do storage:', storageError.message);
  }

  res.json({ ok: true });
});

export default router;
