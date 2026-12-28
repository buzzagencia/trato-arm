-- =====================================================================
-- Migracion 3: cuentas propias del panel (auto-registro), membresias
-- y funcion para crear una marca nueva con su pipeline.
-- Estas tablas las usa SOLO el servidor (conexion directa). Se activa RLS
-- sin politicas para que la API publica de Supabase no pueda leerlas.
-- =====================================================================

create table if not exists app_users (
  id         uuid primary key default gen_random_uuid(),
  email      text not null,
  pass_hash  text not null,
  name       text,
  created_at timestamptz not null default now()
);
create unique index if not exists app_users_email_key on app_users (lower(email));

create table if not exists app_members (
  user_id    uuid not null references app_users(id) on delete cascade,
  brand_id   uuid not null references brands(id) on delete cascade,
  role       text not null default 'owner' check (role in ('owner','admin','seller','viewer')),
  created_at timestamptz not null default now(),
  primary key (user_id, brand_id)
);
create index if not exists app_members_brand on app_members (brand_id);

-- Membresia de cada marca. 'trial' = prueba gratis; 'active' = pagada.
create table if not exists memberships (
  brand_id           uuid primary key references brands(id) on delete cascade,
  plan               text not null default 'trial',
  status             text not null default 'trial' check (status in ('trial','active','past_due','canceled')),
  trial_ends_at      timestamptz,
  current_period_end timestamptz,
  mp_subscription_id text,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now()
);

alter table app_users   enable row level security;
alter table app_members enable row level security;
alter table memberships enable row level security;
revoke all on app_users, app_members, memberships from anon, authenticated;

-- Las marcas piloto (Yemaya, masig) ya existen: les damos membresia activa sin vencimiento.
insert into memberships (brand_id, plan, status)
select id, 'interna', 'active' from brands
on conflict (brand_id) do nothing;

-- Pipeline por defecto de una marca (el mismo de la migracion 2)
create or replace function seed_brand_pipeline(p_brand uuid) returns void
language plpgsql as $$
declare p uuid;
begin
  if exists (select 1 from pipelines where brand_id = p_brand) then return; end if;
  insert into pipelines (brand_id, name, is_default) values (p_brand, 'Ventas', true) returning id into p;
  insert into stages (brand_id, pipeline_id, name, position, semantic, zone) values
    (p_brand, p, 'Nuevo',          1, 'open',            'agent'),
    (p_brand, p, 'Calificado',     2, 'open',            'agent'),
    (p_brand, p, 'Cotizado',       3, 'quote',           'agent'),
    (p_brand, p, 'Pago pendiente', 4, 'payment_pending', 'agent'),
    (p_brand, p, 'Por verificar',  5, 'verification',    'team'),
    (p_brand, p, 'Pagado',         6, 'paid',            'team'),
    (p_brand, p, 'Entregado',      7, 'won',             'team');
end $$;
