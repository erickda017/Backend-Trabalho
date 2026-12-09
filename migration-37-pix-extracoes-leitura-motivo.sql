-- migration-37-pix-extracoes-leitura-motivo.sql  [2026-12]
-- Por que o Código/vencimento de um PDF não foi lido (ex.: "vencimento_nao_lido;ocr_local_indisponivel;worker_falhou").
-- A tela de Pix mostra o motivo em vez de um "não lido" seco. Opcional: o backend funciona sem ela (só não guarda o motivo). Idempotente.
alter table pix_extracoes add column if not exists leitura_motivo text;
