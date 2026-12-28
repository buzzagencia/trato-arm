-- =====================================================================
-- Migracion 2 (fase 1a): permisos para el panel, zona de etapas,
-- marcas piloto con su pipeline y Realtime.
-- =====================================================================

-- Zona de cada etapa: 'agent' (la mueve el agente) o 'team' (solo personas)
alter table stages add column if not exists zone text not null default 'agent'
  check (zone in ('agent','team'));

-- ---------------------------------------------------------------------
-- Permisos de la API para usuarios autenticados (el panel).
-- Las politicas RLS de la migracion 1 siguen decidiendo QUE filas ve cada uno.
-- Las tablas de secretos y la bitacora de webhooks NO se exponen.
-- ---------------------------------------------------------------------
revoke all on all tables in schema public from anon;
grant usage on schema public to authenticated;

grant select, update on brands to authenticated;
grant select on brand_members to authenticated;
grant select, insert, update on
  contacts, pipelines, stages, deals, conversations, messages, products,
  knowledge_chunks, quotes, quote_items, payments, handoffs,
  agent_policies, agent_runs, agent_actions, approval_requests, scheduled_jobs
to authenticated;

revoke all on whatsapp_accounts, payment_accounts, payment_events from anon, authenticated;

-- ---------------------------------------------------------------------
-- Marcas piloto (editar el tono desde el panel o con un UPDATE)
-- ---------------------------------------------------------------------
insert into brands (name, slug, tone_prompt) values
  ('Hotel Yemaya', 'yemaya', 'Calido, cercano y tranquilo. Trata de tu. Mensajes cortos.'),
  ('angel.masig',  'masig',  'Directo, cercano y profesional. Trata de tu. Mensajes cortos.')
on conflict (slug) do nothing;

-- Pipeline por defecto para cada marca que aun no tenga uno
do $$
declare
  b record;
  p uuid;
begin
  for b in select id from brands where not exists (select 1 from pipelines where brand_id = brands.id) loop
    insert into pipelines (brand_id, name, is_default) values (b.id, 'Ventas', true) returning id into p;
    insert into stages (brand_id, pipeline_id, name, position, semantic, zone) values
      (b.id, p, 'Nuevo',          1, 'open',            'agent'),
      (b.id, p, 'Calificado',     2, 'open',            'agent'),
      (b.id, p, 'Cotizado',       3, 'quote',           'agent'),
      (b.id, p, 'Pago pendiente', 4, 'payment_pending', 'agent'),
      (b.id, p, 'Por verificar',  5, 'verification',    'team'),
      (b.id, p, 'Pagado',         6, 'paid',            'team'),
      (b.id, p, 'Entregado',      7, 'won',             'team');
  end loop;
end $$;

-- ---------------------------------------------------------------------
-- Realtime para la bandeja y el pipeline
-- ---------------------------------------------------------------------
do $$
begin
  alter publication supabase_realtime add table messages, conversations, deals, handoffs;
exception when duplicate_object then null;
end $$;
