-- migration-35-performance-agregacoes.sql  [2026-12]
-- Auditoria de performance/banda: contadores e dashboards passam a ser calculados NO BANCO
-- (antes o backend baixava milhares de linhas e somava em JS -- e o PostgREST corta em 1000).
-- Idempotente (create or replace / if not exists) -- pode rodar de novo com segurança.
-- O backend tem fallback para o caminho antigo enquanto esta migration não rodou.
--
-- Funções só para o backend (service_role): nenhuma é exposta ao anon/authenticated.

-- ---------------------------------------------------------------------------
-- 1) Contadores por lote (substitui baixar todos os envio_itens e somar em JS)
-- ---------------------------------------------------------------------------
create or replace function envio_resumos(p_envio_ids uuid[])
returns table (
  envio_id uuid, total bigint, enviados bigint, entregues bigint, lidos bigint,
  falhas bigint, numeros_invalidos bigint, pendentes bigint, cancelados bigint,
  ultimo_envio_em timestamptz
)
language sql stable
as $$
  select i.envio_id,
         count(*),
         count(*) filter (where i.status = 'enviado'),
         count(*) filter (where i.status_entrega in ('entregue', 'lido')),
         count(*) filter (where i.status_entrega = 'lido'),
         count(*) filter (where i.status = 'erro'),
         count(*) filter (where i.status = 'numero_invalido'),
         count(*) filter (where i.status = 'pendente'),
         count(*) filter (where i.status = 'cancelado'),
         max(i.enviado_em)
    from envio_itens i
   where i.envio_id = any (p_envio_ids)
   group by i.envio_id
$$;

-- ---------------------------------------------------------------------------
-- 2) Dashboard (operador: p_usuario = id; supervisor/global: p_usuario = null)
--    p_inicio_hoje / p_inicio_janela já vêm calculados no fuso de São Paulo pelo backend.
-- ---------------------------------------------------------------------------
create or replace function dashboard_resumo(
  p_usuario uuid, p_inicio_hoje timestamptz, p_inicio_janela timestamptz, p_dias int default 7
)
returns jsonb
language sql stable
as $$
  with cli as (
    select count(*) as clientes,
           count(*) filter (where pdf_path is not null) as faturas,
           count(*) filter (where valor is not null) as faturas_com_valor,
           coalesce(sum(valor) filter (where valor is not null), 0) as valor_total
      from clientes
     where cliente_principal_id is null
       and (p_usuario is null or usuario_id = p_usuario)
  ), itm as (
    select count(*) filter (where i.enviado_em >= p_inicio_hoje) as disparos_hoje,
           count(*) filter (where i.status = 'enviado') as enviados,
           count(*) filter (where i.status_entrega in ('entregue', 'lido')) as entregues,
           count(*) filter (where i.status_entrega = 'lido') as lidos,
           count(*) filter (where i.status = 'erro') as falhas,
           count(*) filter (where i.status = 'numero_invalido') as numeros_invalidos,
           count(*) filter (where i.status = 'pendente') as pendentes
      from envio_itens i
      join envios e on e.id = i.envio_id
     where (p_usuario is null or e.usuario_id = p_usuario)
  ), dias as (
    select (i.enviado_em at time zone 'America/Sao_Paulo')::date as dia, count(*) as total
      from envio_itens i
      join envios e on e.id = i.envio_id
     where i.status = 'enviado'
       and i.enviado_em >= p_inicio_janela
       and (p_usuario is null or e.usuario_id = p_usuario)
     group by 1
  ), serie as (
    select jsonb_agg(jsonb_build_object('data', to_char(d, 'YYYY-MM-DD'), 'total', coalesce(x.total, 0)) order by d) as v
      from generate_series(
             (p_inicio_janela at time zone 'America/Sao_Paulo')::date,
             (p_inicio_janela at time zone 'America/Sao_Paulo')::date + (p_dias - 1),
             interval '1 day') as g(d)
      left join dias x on x.dia = g.d::date
  )
  select jsonb_build_object(
    'clientes', cli.clientes,
    'faturas', cli.faturas,
    'disparos_hoje', itm.disparos_hoje,
    'enviados', itm.enviados,
    'entregues', itm.entregues,
    'lidos', itm.lidos,
    'falhas', itm.falhas,
    'numeros_invalidos', itm.numeros_invalidos,
    'pendentes', itm.pendentes,
    'valor_medio', case when cli.faturas_com_valor > 0 then round(cli.valor_total / cli.faturas_com_valor, 2) else 0 end,
    'valor_total', round(cli.valor_total, 2),
    'faturas_com_valor', cli.faturas_com_valor,
    'serie_disparos_7dias', coalesce(serie.v, '[]'::jsonb)
  )
  from cli, itm, serie
$$;

-- ---------------------------------------------------------------------------
-- 3) Supervisor: resumo por operador (clientes "pessoas" = linhas principais)
-- ---------------------------------------------------------------------------
create or replace function supervisor_resumo_operadores()
returns table (
  usuario_id uuid, total_clientes bigint, com_pdf bigint, com_pix bigint,
  disparos_em_andamento bigint, disparos_concluidos bigint,
  enviados bigint, entregues bigint, lidos bigint, falhas bigint, pendentes bigint
)
language sql stable
as $$
  with cli as (
    select usuario_id, count(*) as total, count(*) filter (where pdf_path is not null) as com_pdf,
           count(*) filter (where pix_code is not null) as com_pix
      from clientes where cliente_principal_id is null group by usuario_id
  ), env as (
    select usuario_id,
           count(*) filter (where status in ('em_andamento', 'pendente', 'pausado', 'agendado')) as em_andamento,
           count(*) filter (where status = 'concluido') as concluidos
      from envios group by usuario_id
  ), itm as (
    select e.usuario_id,
           count(*) filter (where i.status = 'enviado') as enviados,
           count(*) filter (where i.status_entrega in ('entregue', 'lido')) as entregues,
           count(*) filter (where i.status_entrega = 'lido') as lidos,
           count(*) filter (where i.status in ('erro', 'numero_invalido')) as falhas,
           count(*) filter (where i.status = 'pendente') as pendentes
      from envio_itens i join envios e on e.id = i.envio_id group by e.usuario_id
  )
  select p.id,
         coalesce(cli.total, 0), coalesce(cli.com_pdf, 0), coalesce(cli.com_pix, 0),
         coalesce(env.em_andamento, 0), coalesce(env.concluidos, 0),
         coalesce(itm.enviados, 0), coalesce(itm.entregues, 0), coalesce(itm.lidos, 0),
         coalesce(itm.falhas, 0), coalesce(itm.pendentes, 0)
    from perfis p
    left join cli on cli.usuario_id = p.id
    left join env on env.usuario_id = p.id
    left join itm on itm.usuario_id = p.id
$$;

-- ---------------------------------------------------------------------------
-- 4) Clientes: filtro "recebeu disparo" sem mandar milhares de ids na URL.
--    Devolve SETOF clientes: o PostgREST permite encadear filtros/ordem/embed/paginação.
-- ---------------------------------------------------------------------------
create or replace function clientes_por_disparo(p_usuario uuid, p_recebeu boolean)
returns setof clientes
language sql stable
as $$
  select c.*
    from clientes c
   where c.usuario_id = p_usuario
     and exists (
           select 1 from envio_itens i join envios e on e.id = i.envio_id
            where i.cliente_id = c.id and i.status = 'enviado' and e.usuario_id = p_usuario
         ) = p_recebeu
$$;

-- Disparos recebidos + último envio, por cliente (só da página pedida).
create or replace function clientes_stats_disparo(p_usuario uuid, p_cliente_ids uuid[])
returns table (
  cliente_id uuid, enviados bigint, ultimo_enviado_em timestamptz,
  ultimo_created_at timestamptz, ultimo_status text, ultimo_status_entrega text
)
language sql stable
as $$
  select distinct on (i.cliente_id)
         i.cliente_id,
         count(*) filter (where i.status = 'enviado') over (partition by i.cliente_id),
         i.enviado_em, i.created_at, i.status, i.status_entrega
    from envio_itens i
    join envios e on e.id = i.envio_id
   where e.usuario_id = p_usuario and i.cliente_id = any (p_cliente_ids)
   order by i.cliente_id, i.created_at desc
$$;

-- ---------------------------------------------------------------------------
-- 5) Extensão EnnyChat: fila de pendências calculada no banco (antes: baixava clientes +
--    anexos + faturas INTEIROS a cada chamada). plpgsql: não exige ennychat_faturas/colunas
--    da migration-33 na hora de criar.
-- ---------------------------------------------------------------------------
create or replace function ennychat_pendencias(p_usuario uuid, p_aceitos text[])
returns table (id_externo text, nome text, os text, operadora text, estado text, motivo text, em timestamptz)
language plpgsql stable
as $$
begin
  return query
  select c.ennychat_fatura_id, c.nome, c.os_numero, c.ennychat_operadora,
         coalesce(a.estado, 'aguardando'),
         coalesce(
           a.motivo,
           case
             when a.estado = 'processando' then null
             when c.ennychat_operadora = 'desktop' then case when c.valor is null then 'aguardando_valor' else 'aguardando_pix' end
             else case when c.valor is null then 'aguardando_valor' else 'aguardando_pdf' end
           end),
         coalesce(a.atualizado_em, c.ennychat_status_em)
    from clientes c
    left join lateral (
      select x.estado, x.motivo, x.atualizado_em
        from ennychat_anexos x
       where x.usuario_id = p_usuario and x.fatura_externa_id = c.ennychat_fatura_id
       order by x.atualizado_em desc limit 1
    ) a on true
   where c.usuario_id = p_usuario
     and c.campanha = 'cobranca'
     and c.ennychat_fatura_id is not null
     and c.ennychat_status = any (p_aceitos)
     and not (a.estado = 'vinculado' and c.pdf_path is not null)
     and not exists (
           select 1 from ennychat_faturas f
            where f.usuario_id = p_usuario and f.fatura_externa_id = c.ennychat_fatura_id and f.pix_code is not null)
   order by coalesce(a.atualizado_em, c.ennychat_status_em) desc nulls last
   limit 100;
end;
$$;

-- ---------------------------------------------------------------------------
-- 6) Permissões: só o backend (service_role) chama estas funções
-- ---------------------------------------------------------------------------
revoke all on function envio_resumos(uuid[]) from public, anon, authenticated;
revoke all on function dashboard_resumo(uuid, timestamptz, timestamptz, int) from public, anon, authenticated;
revoke all on function supervisor_resumo_operadores() from public, anon, authenticated;
revoke all on function clientes_por_disparo(uuid, boolean) from public, anon, authenticated;
revoke all on function clientes_stats_disparo(uuid, uuid[]) from public, anon, authenticated;
revoke all on function ennychat_pendencias(uuid, text[]) from public, anon, authenticated;
grant execute on function envio_resumos(uuid[]) to service_role;
grant execute on function dashboard_resumo(uuid, timestamptz, timestamptz, int) to service_role;
grant execute on function supervisor_resumo_operadores() to service_role;
grant execute on function clientes_por_disparo(uuid, boolean) to service_role;
grant execute on function clientes_stats_disparo(uuid, uuid[]) to service_role;
grant execute on function ennychat_pendencias(uuid, text[]) to service_role;

-- ---------------------------------------------------------------------------
-- 7) Índices que faltavam
-- ---------------------------------------------------------------------------
-- Listagem de lotes (por usuário + campanha, mais recentes primeiro).
create index if not exists envios_usuario_campanha_created_idx on envios (usuario_id, campanha, created_at desc);
-- Itens por lote + cliente (histórico por cliente, filtros do Histórico).
create index if not exists envio_itens_envio_cliente_idx on envio_itens (envio_id, cliente_id);
-- Contagem de "enviados hoje"/série do dashboard: só linhas enviadas.
create index if not exists envio_itens_enviado_parcial_idx on envio_itens (enviado_em) where status = 'enviado';
-- Tela de Clientes: usuário + campanha ordenado por nome.
create index if not exists clientes_usuario_campanha_nome_idx on clientes (usuario_id, campanha, nome);
-- Fila de pendências da extensão.
create index if not exists clientes_usuario_ennychat_status_idx on clientes (usuario_id, ennychat_status) where ennychat_fatura_id is not null;
