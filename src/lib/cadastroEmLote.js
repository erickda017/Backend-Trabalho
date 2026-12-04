// [2026-12] Cadastro em lote "cadastra o que é novo, localiza o que já existe" -- núcleo único usado por:
//   - POST /clientes/importar-lista (lista crua / planilha subida na tela Importar e no Disparo);
//   - POST /clientes/identificar-lista com `cadastrar_novos` (Disparo -> Colar lista);
//   - POST /clientes/resolver-telefones (Disparo -> Colar números).
// Pedido do operador: quem é colado/enviado no Disparo NÃO precisa estar cadastrado antes -- se não está, é cadastrado na hora
// (a mesma lista serve para subir os clientes) e entra no lote.
//
// Regra de duplicata (igual à importação de sempre): mesmo telefone OU mesmo contrato = o cliente já existe. Aqui, em vez de só
// "pular", devolvemos o id do cadastro existente, para o disparo poder usá-lo.
import { normalizarTelefone, normalizarVariantes } from './telefone.js';
import { digitosContrato } from './duplicadosImportacao.js';

const TAMANHO_LOTE = 100;

const faltaColunaImportadoEm = (error) =>
  error && (error.code === 'PGRST204' || error.code === '42703' || /importado_em/.test(error.message || ''));

/**
 * @param {object} p
 * @param {object} p.supabase cliente Supabase
 * @param {string} p.usuarioId dono (sempre o usuário autenticado)
 * @param {Array<{nome:string, numero:string, valor?:number|null, tipo_fatura?:string|null, data_prazo?:string|null,
 *                numero_contrato?:string|null, data_contrato?:string|null}>} p.itens
 * @param {Array<{id:string, nome?:string, telefone?:string, numero_contrato?:string}>} p.existentes cadastros já conhecidos
 *        da carteira de cobrança (o chamador decide quanto carregar: a carteira toda ou só os telefones da lista)
 * @param {boolean} [p.variantes] também considera igual o telefone com/sem o 9º dígito (não duplica "551187654321" x "5511987654321")
 * @returns {Promise<{ resultados: Array<{ item, telefone: string|null, cliente_id: string|null, criado: boolean, motivo?: string, erro?: string }>,
 *                     criados: number, jaExistiam: number }>}
 *          `resultados` na MESMA ordem de `itens`.
 */
export async function cadastrarOuLocalizar({ supabase, usuarioId, itens, existentes = [], variantes = false }) {
  const porTelefone = new Map(); // telefone (ou variante) -> { id, nome }
  const porContrato = new Map(); // dígitos do contrato -> { id, nome }
  const guardarTelefone = (telefone, ref) => {
    if (!telefone) return;
    for (const t of variantes ? normalizarVariantes(telefone) : [telefone]) if (!porTelefone.has(t)) porTelefone.set(t, ref);
  };
  const guardarContrato = (contrato, ref) => {
    const c = digitosContrato(contrato);
    if (c && !porContrato.has(c)) porContrato.set(c, ref);
  };
  for (const e of existentes) {
    const ref = { id: e.id, nome: e.nome ?? null };
    guardarTelefone(e.telefone, ref);
    guardarContrato(e.numero_contrato, ref);
  }

  // 1ª passada (tudo em memória): erro | já existe | novo | repetido dentro da própria lista.
  const resultados = new Array(itens.length);
  const novos = []; // { indice, item, telefone }
  const referenciaNovo = new Map(); // telefone/contrato de um "novo" -> posição em `novos` (repetido na própria lista)
  itens.forEach((item, indice) => {
    const telefone = normalizarTelefone(item?.numero);
    if (!item?.nome || !telefone) {
      resultados[indice] = { item, telefone: telefone || null, cliente_id: null, criado: false, erro: 'nome ou telefone inválido' };
      return;
    }
    const contrato = digitosContrato(item.numero_contrato);
    const existente =
      [...(variantes ? normalizarVariantes(telefone) : [telefone])].map((t) => porTelefone.get(t)).find(Boolean) ||
      (contrato ? porContrato.get(contrato) : null);
    if (existente) {
      const motivo = porTelefone.has(telefone) || (variantes && normalizarVariantes(telefone).some((t) => porTelefone.has(t)))
        ? 'telefone já cadastrado'
        : 'contrato já cadastrado';
      resultados[indice] = { item, telefone, cliente_id: existente.id, criado: false, motivo };
      return;
    }
    const repetido = referenciaNovo.get(`t:${telefone}`) ?? (contrato ? referenciaNovo.get(`c:${contrato}`) : undefined);
    if (repetido !== undefined) {
      resultados[indice] = { item, telefone, cliente_id: null, criado: false, motivo: 'repetido na lista', _ref: repetido };
      return;
    }
    const posicao = novos.length;
    referenciaNovo.set(`t:${telefone}`, posicao);
    if (contrato) referenciaNovo.set(`c:${contrato}`, posicao);
    novos.push({ indice, item, telefone });
  });

  // `campanha` explícita ('cobranca') -- nunca grava a carteira de Ativação Chip. `importado_em` (migration-29) marca
  // a data; se a migration não rodou a coluna não existe e o PostgREST recusa o insert inteiro -- regrava sem ela.
  const linhaDe = ({ item, telefone }, extra) => ({
    usuario_id: usuarioId,
    campanha: 'cobranca',
    nome: item.nome,
    telefone,
    valor: item.valor ?? null,
    tipo_fatura: item.tipo_fatura ?? null,
    data_prazo: item.data_prazo ?? null,
    numero_contrato: item.numero_contrato ?? null,
    data_contrato: item.data_contrato ?? null,
    ...extra,
  });

  const idPorPosicao = new Array(novos.length).fill(null);
  const erroPorPosicao = new Array(novos.length).fill(null);
  const motivoExistentePorPosicao = new Array(novos.length).fill(null);

  const gravarUm = async (n, posicao) => {
    const gravar = (extra) => supabase.from('clientes').insert(linhaDe(n, extra)).select('id').single();
    let { data, error } = await gravar({ importado_em: new Date().toISOString() });
    if (faltaColunaImportadoEm(error)) ({ data, error } = await gravar({}));
    if (error) {
      if (error.code === '23505') {
        // Índice único (telefone/contrato): outra importação gravou o mesmo cliente entre a leitura e este insert. É um
        // cliente que já existe: localiza o id em vez de tratar como erro.
        const { data: achado } = await supabase.from('clientes').select('id').eq('usuario_id', usuarioId).eq('campanha', 'cobranca').eq('telefone', n.telefone).limit(1).maybeSingle();
        if (achado?.id) {
          idPorPosicao[posicao] = achado.id;
          motivoExistentePorPosicao[posicao] = 'já cadastrado';
        } else erroPorPosicao[posicao] = error.message;
      } else erroPorPosicao[posicao] = error.message;
      return;
    }
    idPorPosicao[posicao] = data.id;
  };

  // Inserção em lotes (antes: 1 insert + consultas de associação por cliente). Lote que falhar cai no insert linha a linha.
  for (let i = 0; i < novos.length; i += TAMANHO_LOTE) {
    const bloco = novos.slice(i, i + TAMANHO_LOTE);
    const agora = new Date().toISOString();
    const tentar = (extra) => supabase.from('clientes').insert(bloco.map((n) => linhaDe(n, extra))).select('id, telefone');
    let { data, error } = await tentar({ importado_em: agora });
    if (faltaColunaImportadoEm(error)) ({ data, error } = await tentar({}));
    if (error) {
      for (let k = 0; k < bloco.length; k++) await gravarUm(bloco[k], i + k);
    } else {
      const idPorTel = new Map((data || []).map((r) => [r.telefone, r.id]));
      bloco.forEach((n, k) => {
        const id = idPorTel.get(n.telefone);
        if (id) idPorPosicao[i + k] = id;
        else erroPorPosicao[i + k] = 'não foi possível confirmar a gravação';
      });
    }
  }

  let criados = 0;
  novos.forEach((n, posicao) => {
    const id = idPorPosicao[posicao];
    if (id && !motivoExistentePorPosicao[posicao]) {
      resultados[n.indice] = { item: n.item, telefone: n.telefone, cliente_id: id, criado: true };
      criados++;
    } else if (id) {
      resultados[n.indice] = { item: n.item, telefone: n.telefone, cliente_id: id, criado: false, motivo: motivoExistentePorPosicao[posicao] };
    } else {
      resultados[n.indice] = { item: n.item, telefone: n.telefone, cliente_id: null, criado: false, erro: erroPorPosicao[posicao] ?? 'erro ao gravar' };
    }
  });
  // Repetidos dentro da própria lista apontam para o mesmo cliente do primeiro.
  for (const r of resultados) {
    if (r._ref !== undefined) {
      const origem = resultados[novos[r._ref].indice];
      r.cliente_id = origem.cliente_id;
      if (!r.cliente_id) r.erro = origem.erro;
      delete r._ref;
    }
  }
  // Contagem de existentes = tudo que apontou para cadastro anterior (inclui os que já estavam na carteira).
  const jaExistiam = resultados.filter((r) => !r.criado && r.cliente_id && !r.erro).length;

  return { resultados, criados, jaExistiam };
}
