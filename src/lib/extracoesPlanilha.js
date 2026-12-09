// [2026-12] Extrações de Pix para a planilha do supervisor (GET /supervisor/extracoes-pix e botão "Atualizar Pix na planilha").
// - COM "Código" (OS) lido: são as que podem casar.
// - SEM Código lido: só servem de DICA no relatório ("achei o PDF desse cliente, mas o Código não foi lido") -- o casamento as ignora.
// Traz também o CPF (pix_extracoes.cpf, migration-36, ou o do cliente vinculado) para planilhas sem coluna de nome.
import { supabase } from './supabase.js';
import { buscarTodos } from './buscarTodos.js';
import { soDigitos } from './cpfPix.js';

const BASE = 'arquivo, nome, codigo, vencimento, pix_code, usuario_id, criado_em';
const MAX_SEM_CODIGO = 3000;

// Roda `montar(colunas)` com o CPF e, se o banco não tiver a coluna (migration-36), sem ele.
async function comFallbackDeColunas(montar) {
  let r = await montar(`${BASE}, cpf, clientes(cpf)`);
  if (r.error) r = await montar(`${BASE}, clientes(cpf)`);
  if (r.error) r = await montar(BASE);
  if (r.error) throw r.error;
  return r.data || [];
}

const comCpf = ({ clientes, cpf, ...e }) => ({ ...e, cpf: soDigitos(cpf) || soDigitos(clientes?.cpf) || null });

export async function extracoesParaPlanilha() {
  const comCodigo = await comFallbackDeColunas((colunas) => buscarTodos(() =>
    supabase.from('pix_extracoes').select(colunas)
      .not('codigo', 'is', null).not('pix_code', 'is', null)
      .order('criado_em', { ascending: false }).order('id', { ascending: true })
  ));
  // Dicas: PDFs extraídos SEM Código (limitado -- só ajudam a explicar por que uma linha não casou).
  let semCodigo = [];
  try {
    semCodigo = await comFallbackDeColunas((colunas) =>
      supabase.from('pix_extracoes').select(colunas)
        .is('codigo', null).not('pix_code', 'is', null)
        .order('criado_em', { ascending: false }).limit(MAX_SEM_CODIGO)
    );
  } catch {
    semCodigo = []; // dica é opcional: nunca derruba a atualização
  }
  return [...comCodigo, ...semCodigo].map(comCpf);
}
