-- =====================================================================
-- Buzz CRM + Agente de IA — Esquema multimarca (Supabase / Postgres)
-- Fase 1. Ejecutar como migración. Requiere extensiones pgcrypto y vector.
--
-- Convenciones:
--  * Toda tabla de negocio lleva brand_id y se protege con RLS.
--  * El backend y el agente usan la service_role key (saltan RLS), por eso
--    TODA validación de reglas de negocio (descuentos, permisos, pagos) debe
--    hacerse en el servidor, nunca solo en el prompt.
--  * Los secretos (tokens de WhatsApp y Mercado Pago) NO se leen desde el
--    cliente: payment_accounts y whatsapp_accounts no tienen políticas RLS
--    para usuarios, solo la service_role puede leerlos. Cífralos en la app
--    o con Supabase Vault antes de guardarlos.
-- =====================================================================

create extension if not exists pgcrypto;
create extension if not exists vector;

-- ---------------------------------------------------------------------
-- Utilidades
-- ---------------------------------------------------------------------
create or replace function set_updated_at() returns trigger
language plpgsql as $$
begin
  new.updated_at = now();
  return new;
end $$;

-- ---------------------------------------------------------------------
-- Marcas y miembros
-- ---------------------------------------------------------------------
create table brands (
  id          uuid primary key default gen_random_uuid(),
  name        text not null,
  slug        text not null unique,
  timezone    text not null default 'America/Lima',
  currency    text not null default 'PEN',
  tone_prompt text,                       -- tono y reglas de la marca para el agente
  settings    jsonb not null default '{}',
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

create table brand_members (
  brand_id   uuid not null references brands(id) on delete cascade,
  user_id    uuid not null references auth.users(id) on delete cascade,
  role       text not null check (role in ('owner','admin','seller','viewer')),
  created_at timestamptz not null default now(),
  primary key (brand_id, user_id)
);
create index on brand_members (user_id);

create or replace function is_brand_member(p_brand uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from brand_members
    where brand_id = p_brand and user_id = auth.uid()
  );
$$;

-- ---------------------------------------------------------------------
-- Integraciones por marca (SOLO service_role)
-- ---------------------------------------------------------------------
create table whatsapp_accounts (
  id               uuid primary key default gen_random_uuid(),
  brand_id         uuid not null references brands(id) on delete cascade,
  phone_number_id  text not null unique,   -- id del número en Meta Cloud API
  waba_id          text,
  display_phone    text,
  access_token_enc text not null,          -- cifrado
  app_secret_enc   text,                   -- para validar X-Hub-Signature-256
  status           text not null default 'active',
  created_at       timestamptz not null default now()
);
create index on whatsapp_accounts (brand_id);

create table payment_accounts (
  id                 uuid primary key default gen_random_uuid(),
  brand_id           uuid not null references brands(id) on delete cascade,
  provider           text not null default 'mercadopago' check (provider in ('mercadopago')),
  public_key         text,
  access_token_enc   text not null,        -- cifrado
  webhook_secret_enc text not null,        -- "firma secreta" del panel de Mercado Pago
  live_mode          boolean not null default false,
  status             text not null default 'active',
  created_at         timestamptz not null default now(),
  unique (brand_id, provider)
);

-- ---------------------------------------------------------------------
-- Contactos
-- ---------------------------------------------------------------------
create table contacts (
  id             uuid primary key default gen_random_uuid(),
  brand_id       uuid not null references brands(id) on delete cascade,
  phone          text not null,            -- E.164, ej. +51972306985
  name           text,
  email          text,
  tags           text[] not null default '{}',
  attributes     jsonb not null default '{}',
  agent_summary  text,                     -- memoria persistente del agente sobre el contacto
  opt_in         boolean not null default false,
  opt_in_at      timestamptz,
  opted_out_at   timestamptz,
  source         text,                     -- ej. 'meta_ads', 'organico'
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  unique (brand_id, phone)
);
create index on contacts using gin (tags);

-- ---------------------------------------------------------------------
-- Pipelines editables
-- ---------------------------------------------------------------------
create table pipelines (
  id         uuid primary key default gen_random_uuid(),
  brand_id   uuid not null references brands(id) on delete cascade,
  name       text not null,
  is_default boolean not null default false,
  created_at timestamptz not null default now()
);
create unique index pipelines_one_default on pipelines (brand_id) where is_default;

create table stages (
  id          uuid primary key default gen_random_uuid(),
  brand_id    uuid not null references brands(id) on delete cascade,
  pipeline_id uuid not null references pipelines(id) on delete cascade,
  name        text not null,
  position    int  not null,
  -- 'semantic' le dice al sistema qué significa la etapa aunque el usuario la renombre
  semantic    text not null default 'open'
    check (semantic in ('open','quote','payment_pending','verification','paid','won','lost')),
  unique (pipeline_id, position)
);

create table deals (
  id           uuid primary key default gen_random_uuid(),
  brand_id     uuid not null references brands(id) on delete cascade,
  contact_id   uuid not null references contacts(id) on delete cascade,
  pipeline_id  uuid not null references pipelines(id),
  stage_id     uuid not null references stages(id),
  title        text not null,
  amount       numeric(12,2) not null default 0,
  currency     text not null default 'PEN',
  status       text not null default 'open' check (status in ('open','won','lost')),
  lost_reason  text,
  assigned_to  uuid references auth.users(id),   -- null mientras lo lleva el agente
  closed_at    timestamptz,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);
create index on deals (brand_id, stage_id);
create index on deals (contact_id);

-- ---------------------------------------------------------------------
-- Conversaciones y mensajes
-- ---------------------------------------------------------------------
create table conversations (
  id               uuid primary key default gen_random_uuid(),
  brand_id         uuid not null references brands(id) on delete cascade,
  contact_id       uuid not null references contacts(id) on delete cascade,
  whatsapp_account_id uuid references whatsapp_accounts(id),
  channel          text not null default 'whatsapp',
  status           text not null default 'open' check (status in ('open','closed')),
  -- quién atiende: el agente, una persona, o nadie (pausado)
  handler          text not null default 'agent' check (handler in ('agent','human','paused')),
  assigned_to      uuid references auth.users(id),
  last_inbound_at  timestamptz,            -- la ventana de 24h se calcula: last_inbound_at + 24h
  last_message_at  timestamptz,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);
create index on conversations (brand_id, last_message_at desc);
create unique index on conversations (brand_id, contact_id, channel) where status = 'open';

create table messages (
  id              uuid primary key default gen_random_uuid(),
  brand_id        uuid not null references brands(id) on delete cascade,
  conversation_id uuid not null references conversations(id) on delete cascade,
  direction       text not null check (direction in ('in','out')),
  sender_type     text not null check (sender_type in ('contact','agent','human','system')),
  sender_user_id  uuid references auth.users(id),
  msg_type        text not null default 'text'
    check (msg_type in ('text','image','audio','video','document','template','interactive','location','other')),
  body            text,
  media           jsonb,
  template_name   text,
  wa_message_id   text,                    -- id de WhatsApp, para idempotencia
  status          text not null default 'received'
    check (status in ('received','queued','sent','delivered','read','failed')),
  error           text,
  created_at      timestamptz not null default now()
);
create index on messages (conversation_id, created_at);
create unique index messages_wa_unique on messages (brand_id, wa_message_id) where wa_message_id is not null;

-- ---------------------------------------------------------------------
-- Catálogo, conocimiento y cotizaciones
-- ---------------------------------------------------------------------
create table products (
  id          uuid primary key default gen_random_uuid(),
  brand_id    uuid not null references brands(id) on delete cascade,
  sku         text,
  name        text not null,
  description text,
  price       numeric(12,2) not null check (price >= 0),
  currency    text not null default 'PEN',
  active      boolean not null default true,
  attributes  jsonb not null default '{}',
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  unique (brand_id, sku)
);

-- La dimensión (1024) depende del modelo de embeddings que uses; ajústala.
create table knowledge_chunks (
  id         uuid primary key default gen_random_uuid(),
  brand_id   uuid not null references brands(id) on delete cascade,
  source     text not null,                -- ej. 'faq', 'politicas', 'catalogo'
  content    text not null,
  embedding  vector(1024),
  created_at timestamptz not null default now()
);
create index on knowledge_chunks using hnsw (embedding vector_cosine_ops);
create index on knowledge_chunks (brand_id);

create table quotes (
  id               uuid primary key default gen_random_uuid(),
  brand_id         uuid not null references brands(id) on delete cascade,
  deal_id          uuid not null references deals(id) on delete cascade,
  number           text,
  status           text not null default 'draft'
    check (status in ('draft','sent','accepted','expired','cancelled')),
  subtotal         numeric(12,2) not null default 0,
  discount_amount  numeric(12,2) not null default 0,
  total            numeric(12,2) not null default 0,
  currency         text not null default 'PEN',
  valid_until      timestamptz,
  created_by_type  text not null default 'agent' check (created_by_type in ('agent','human')),
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);
create index on quotes (deal_id);

create table quote_items (
  id           uuid primary key default gen_random_uuid(),
  brand_id     uuid not null references brands(id) on delete cascade,
  quote_id     uuid not null references quotes(id) on delete cascade,
  product_id   uuid references products(id),
  description  text not null,
  quantity     numeric(10,2) not null check (quantity > 0),
  unit_price   numeric(12,2) not null check (unit_price >= 0),
  discount_pct numeric(5,2) not null default 0 check (discount_pct between 0 and 100)
);
create index on quote_items (quote_id);

-- ---------------------------------------------------------------------
-- Pagos (Mercado Pago, Checkout Pro) — nuestro id = external_reference
-- ---------------------------------------------------------------------
create table payments (
  id                      uuid primary key default gen_random_uuid(),  -- se envía como external_reference
  brand_id                uuid not null references brands(id) on delete cascade,
  deal_id                 uuid not null references deals(id) on delete cascade,
  quote_id                uuid references quotes(id),
  provider                text not null default 'mercadopago'
    check (provider in ('mercadopago','manual_transfer','yape_plin','cash')),
  amount                  numeric(12,2) not null check (amount > 0),   -- monto ESPERADO
  currency                text not null default 'PEN',
  status                  text not null default 'pending'
    check (status in ('pending','in_process','approved','rejected','cancelled','refunded','charged_back','awaiting_verification')),
  mp_preference_id        text,
  mp_payment_id           text unique,
  checkout_url            text,            -- init_point que se envía por WhatsApp
  expires_at              timestamptz,
  paid_amount             numeric(12,2),   -- monto realmente cobrado (de la API de MP)
  paid_at                 timestamptz,
  -- verificación manual (Yape/Plin/transferencia con captura)
  voucher_media           jsonb,
  verified_by             uuid references auth.users(id),
  verified_at             timestamptz,
  raw                     jsonb,           -- última respuesta de la API del proveedor
  created_at              timestamptz not null default now(),
  updated_at              timestamptz not null default now()
);
create index on payments (brand_id, status);
create index on payments (deal_id);

-- Bitácora de webhooks. La unicidad evita procesar dos veces la misma notificación.
create table payment_events (
  id               uuid primary key default gen_random_uuid(),
  brand_id         uuid references brands(id) on delete cascade,
  provider         text not null default 'mercadopago',
  topic            text,                    -- 'payment', etc.
  resource_id      text,                    -- data.id
  request_id       text,                    -- header x-request-id
  signature_valid  boolean not null,
  payload          jsonb,
  processed_at     timestamptz,
  error            text,
  created_at       timestamptz not null default now()
);
create unique index payment_events_dedupe
  on payment_events (provider, resource_id, request_id)
  where request_id is not null;

-- ---------------------------------------------------------------------
-- Traspaso a humano
-- ---------------------------------------------------------------------
create table handoffs (
  id              uuid primary key default gen_random_uuid(),
  brand_id        uuid not null references brands(id) on delete cascade,
  deal_id         uuid references deals(id) on delete set null,
  conversation_id uuid references conversations(id) on delete set null,
  reason          text not null
    check (reason in ('paid','payment_verification','customer_request','agent_escalation','approval_needed','complaint')),
  summary         text not null,            -- resumen generado por el agente
  status          text not null default 'pending' check (status in ('pending','accepted','done')),
  assigned_to     uuid references auth.users(id),
  created_at      timestamptz not null default now(),
  accepted_at     timestamptz,
  done_at         timestamptz
);
create index on handoffs (brand_id, status);

-- ---------------------------------------------------------------------
-- Agente: permisos, aprobaciones, ejecuciones y auditoría
-- ---------------------------------------------------------------------
create table agent_policies (
  id        uuid primary key default gen_random_uuid(),
  brand_id  uuid not null references brands(id) on delete cascade,
  action    text not null,                 -- ej. 'apply_discount','send_broadcast','delete_contact'
  mode      text not null check (mode in ('auto','approval','forbidden')),
  limits    jsonb not null default '{}',   -- ej. {"max_discount_pct": 10}
  unique (brand_id, action)
);

create table agent_runs (
  id              uuid primary key default gen_random_uuid(),
  brand_id        uuid not null references brands(id) on delete cascade,
  conversation_id uuid references conversations(id) on delete set null,
  contact_id      uuid references contacts(id) on delete set null,
  trigger         text not null,           -- 'inbound_message','timer','stage_change','payment','manual'
  model           text,
  input_tokens    int,
  output_tokens   int,
  cost_usd        numeric(10,5),
  status          text not null default 'running' check (status in ('running','done','error')),
  error           text,
  started_at      timestamptz not null default now(),
  finished_at     timestamptz
);
create index on agent_runs (brand_id, started_at desc);

create table agent_actions (               -- registro de auditoría de cada herramienta usada
  id         uuid primary key default gen_random_uuid(),
  brand_id   uuid not null references brands(id) on delete cascade,
  run_id     uuid not null references agent_runs(id) on delete cascade,
  tool       text not null,
  args       jsonb,
  result     jsonb,
  ok         boolean not null default true,
  created_at timestamptz not null default now()
);
create index on agent_actions (run_id);

create table approval_requests (
  id          uuid primary key default gen_random_uuid(),
  brand_id    uuid not null references brands(id) on delete cascade,
  run_id      uuid references agent_runs(id) on delete set null,
  action      text not null,
  payload     jsonb not null,
  status      text not null default 'pending' check (status in ('pending','approved','rejected','expired')),
  decided_by  uuid references auth.users(id),
  decided_at  timestamptz,
  created_at  timestamptz not null default now()
);
create index on approval_requests (brand_id, status);

-- Seguimientos y recordatorios que el agente (o una persona) programa
create table scheduled_jobs (
  id              uuid primary key default gen_random_uuid(),
  brand_id        uuid not null references brands(id) on delete cascade,
  contact_id      uuid references contacts(id) on delete cascade,
  conversation_id uuid references conversations(id) on delete cascade,
  kind            text not null,           -- 'followup','reminder','broadcast_step'
  run_at          timestamptz not null,
  payload         jsonb not null default '{}',
  status          text not null default 'pending' check (status in ('pending','running','done','cancelled','error')),
  created_at      timestamptz not null default now()
);
create index on scheduled_jobs (status, run_at);

-- ---------------------------------------------------------------------
-- Triggers updated_at
-- ---------------------------------------------------------------------
do $$
declare t text;
begin
  foreach t in array array['brands','contacts','deals','conversations','products','quotes','payments']
  loop
    execute format('create trigger trg_%I_updated before update on %I
                    for each row execute function set_updated_at()', t, t);
  end loop;
end $$;

-- ---------------------------------------------------------------------
-- RLS: los miembros de la marca ven y editan lo suyo
-- ---------------------------------------------------------------------
alter table brands        enable row level security;
alter table brand_members enable row level security;

create policy brands_select on brands for select using (is_brand_member(id));
create policy brands_update on brands for update using (
  exists (select 1 from brand_members m
          where m.brand_id = brands.id and m.user_id = auth.uid() and m.role in ('owner','admin'))
);
create policy members_select on brand_members for select using (is_brand_member(brand_id));

do $$
declare t text;
begin
  foreach t in array array[
    'contacts','pipelines','stages','deals','conversations','messages',
    'products','knowledge_chunks','quotes','quote_items','payments',
    'handoffs','agent_policies','agent_runs','agent_actions',
    'approval_requests','scheduled_jobs'
  ]
  loop
    execute format('alter table %I enable row level security', t);
    execute format('create policy %I on %I for select using (is_brand_member(brand_id))',
                   t || '_select', t);
    execute format('create policy %I on %I for insert with check (is_brand_member(brand_id))',
                   t || '_insert', t);
    execute format('create policy %I on %I for update using (is_brand_member(brand_id))',
                   t || '_update', t);
  end loop;
end $$;

-- Sin políticas = solo service_role (secretos y bitácora de webhooks)
alter table whatsapp_accounts enable row level security;
alter table payment_accounts  enable row level security;
alter table payment_events    enable row level security;

-- Realtime para la bandeja y el kanban
-- alter publication supabase_realtime add table messages, conversations, deals, handoffs;
