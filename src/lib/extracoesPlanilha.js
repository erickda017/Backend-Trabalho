// [2026-12] Extrações de Pix com "Código" (OS) lido -- fonte única do que vai para a planilha do supervisor
// (GET /supervisor/extracoes-pix e botão "Atualizar Pix na planilha"). Traz também o CPF, para casar planilhas sem coluna de nome:
// o lido no próprio PDF (pix_extracoes.cpf, migration-36) ou, na falta, o do cadastro do cliente vinculado (clientes.cpf).
import { supabase } from './supabase.js';
import { buscarTodos } from './buscarTodos.js';
import { soDigitos } from './cpfPix.js';

const BASE = 'arquivo, nome, codigo, vencimento, pix_code, usuario_id, criado_em';

export async function extracoesParaPlanilha() {
  const consulta = (colunas) => buscarTodos(() =>
    supabase
      .from('pix_extracoes')
      .select(colunas)
      .not('codigo', 'is', null)
      .not('pix_code', 'is', null)
      .order('criado_em', { ascending: false })
      .order('id', { ascending: true })
  );
  let r = await consulta(`${BASE}, cpf, clientes(cpf)`);
  // Banco sem a migration-36 (coluna cpf): segue sem CPF em vez de quebrar a planilha.
  if (r.error) r = await consulta(`${BASE}, clientes(cpf)`);
  if (r.error) r = await consulta(BASE);
  if (r.error) throw r.error;
  return (r.data || []).map(({ clientes, cpf, ...e }) => {
    const doc = soDigitos(cpf) || soDigitos(clientes?.cpf);
    return { ...e, cpf: doc || null };
  });
}
