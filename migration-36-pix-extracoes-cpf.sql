-- migration-36-pix-extracoes-cpf.sql  [2026-12]
-- CPF/CNPJ lido no PDF do boleto (pode vir parcial/mascarado: só os dígitos que aparecem). Usado para casar a planilha do
-- supervisor quando ela NÃO tem coluna de nome (ex.: aba "PGT CLARO": NR_CONTRATO, CPF, DAT_VENCIMENTO...):
-- OS + vencimento + CPF (inteiro ou parte, tolerando dígitos faltando). Idempotente. O backend funciona sem ela (só não grava o CPF).
alter table pix_extracoes add column if not exists cpf text;
