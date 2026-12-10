import test from 'node:test';
import assert from 'node:assert/strict';

process.env.SUPABASE_URL = 'http://supabase.local';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'chave-de-teste';
const { __usarClienteDeTeste } = await import('./supabase.js');
const { criarSupabaseFalso } = await import('./email/supabaseFalso.js');
const { persistirExtracaoPix } = await import('./pixPersistencia.js');

const PIX = '00020101021226580014br.gov.bcb.pix0136123e4567-e89b-12d3-a456-4266554400005204000053039865802BR5909FULANO6008BRASILIA62070503***6304ABCD';
const base = { usuarioId: 'u1', arquivo: 'FULANO.pdf', pixCopiaCola: PIX, vencimento: '10/11/2026', codigo: '010/022067040', nome: 'FULANO' };

test('persistirExtracaoPix guarda o motivo com o erro real do OCR (letras, dígitos, _ : ;)', async () => {
  const db = criarSupabaseFalso({ tabelas: { clientes: [], pix_extracoes: [] } });
  __usarClienteDeTeste(db);
  const motivo = 'codigo_e_vencimento_nao_lidos;ocr_local_indisponivel:failed_to_fetch_cdn_failed_to_fetch_404';
  await persistirExtracaoPix({ ...base, leituraMotivo: motivo });
  assert.equal(db.__dados.pix_extracoes[0].leitura_motivo, motivo);
  await persistirExtracaoPix({ ...base, leituraMotivo: 'Texto <livre> com espaços' });
  assert.equal(db.__dados.pix_extracoes[1].leitura_motivo, undefined, 'texto fora do formato é descartado');
});

test('persistirExtracaoPix grava cpf e leitura_motivo quando o banco tem as colunas', async () => {
  const db = criarSupabaseFalso({ tabelas: { clientes: [], pix_extracoes: [] } });
  __usarClienteDeTeste(db);
  const r = await persistirExtracaoPix({ ...base, cpf: '411.101.368-62', leituraMotivo: 'vencimento_nao_lido;worker_falhou' });
  const linha = db.__dados.pix_extracoes[0];
  assert.equal(linha.cpf, '41110136862');
  assert.equal(linha.leitura_motivo, 'vencimento_nao_lido;worker_falhou');
  assert.equal(r.leitura_motivo, 'vencimento_nao_lido;worker_falhou');
});

test('persistirExtracaoPix: banco SEM as colunas opcionais (migrations 36/37) grava a extração mesmo assim', async () => {
  const db = criarSupabaseFalso({ tabelas: { clientes: [], pix_extracoes: [] }, colunasAusentes: { pix_extracoes: ['cpf', 'leitura_motivo'] } });
  __usarClienteDeTeste(db);
  await persistirExtracaoPix({ ...base, cpf: '41110136862', leituraMotivo: 'codigo_nao_lido' });
  assert.equal(db.__dados.pix_extracoes.length, 1, 'a extração não pode se perder');
  assert.equal(db.__dados.pix_extracoes[0].codigo, '010/022067040');
  assert.ok(!('cpf' in db.__dados.pix_extracoes[0]) && !('leitura_motivo' in db.__dados.pix_extracoes[0]));
});

test('persistirExtracaoPix: motivo inválido (não é código) nunca é gravado', async () => {
  const db = criarSupabaseFalso({ tabelas: { clientes: [], pix_extracoes: [] } });
  __usarClienteDeTeste(db);
  await persistirExtracaoPix({ ...base, leituraMotivo: '<script>alert(1)</script>' });
  assert.ok(!db.__dados.pix_extracoes[0].leitura_motivo);
});
