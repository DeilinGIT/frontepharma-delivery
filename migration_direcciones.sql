-- =============================================================
-- FRONTEPHARMA DELIVERY - Migración a múltiples direcciones y destinos
-- Ejecuta este archivo en Supabase > SQL Editor > New query > Run
-- si YA tenías la tabla "clientes" con datos. NO borra ningún dato.
-- =============================================================

begin;

-- 1. Agregar columnas de destino en la tabla clientes existente
alter table public.clientes
  add column if not exists destino_etiqueta text,
  add column if not exists destino_referencia text,
  add column if not exists destino_lat double precision,
  add column if not exists destino_lng double precision;

-- Restricciones de rango para destino_lat y destino_lng (idempotente)
do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'clientes_destino_lat_check'
  ) then
    alter table public.clientes
      add constraint clientes_destino_lat_check
      check (destino_lat is null or (destino_lat between -90 and 90));
  end if;

  if not exists (
    select 1 from pg_constraint where conname = 'clientes_destino_lng_check'
  ) then
    alter table public.clientes
      add constraint clientes_destino_lng_check
      check (destino_lng is null or (destino_lng between -180 and 180));
  end if;
end $$;

-- 2. Crear la tabla direcciones
create table if not exists public.direcciones (
  id uuid primary key default gen_random_uuid(),
  cliente_id uuid not null references public.clientes(id) on delete cascade,
  etiqueta text not null check (char_length(trim(etiqueta)) > 0),
  referencia text,
  lat double precision not null check (lat between -90 and 90),
  lng double precision not null check (lng between -180 and 180),
  principal boolean not null default false,
  created_at timestamptz not null default now()
);

create index if not exists idx_direcciones_cliente_id
  on public.direcciones (cliente_id);

create unique index if not exists idx_direcciones_unica_principal
  on public.direcciones (cliente_id)
  where principal;

-- 3. Migrar los clientes existentes a su dirección principal "Casa"
-- Solo inserta si el cliente aún no tiene ninguna dirección registrada.
insert into public.direcciones (cliente_id, etiqueta, referencia, lat, lng, principal)
select
  c.id,
  'Casa',
  c.referencia,
  c.lat,
  c.lng,
  true
from public.clientes c
where not exists (
  select 1
  from public.direcciones d
  where d.cliente_id = c.id
);

-- Si hay entregas actualmente pendientes sin destino_*, completarlas con su dirección principal
update public.clientes
set
  destino_etiqueta = coalesce(destino_etiqueta, 'Casa'),
  destino_referencia = coalesce(destino_referencia, referencia),
  destino_lat = coalesce(destino_lat, lat),
  destino_lng = coalesce(destino_lng, lng)
where estado = 'pendiente'
  and (destino_lat is null or destino_lng is null);

-- 4. Permisos explícitos y RLS en direcciones + actualizar política de mensajero en clientes
grant usage on schema public to authenticated;
grant select, insert, update, delete on table public.clientes to authenticated;
grant select, insert, update, delete on table public.direcciones to authenticated;

alter table public.direcciones enable row level security;

drop policy if exists "mensajero marcar entregado" on public.clientes;
create policy "mensajero marcar entregado"
  on public.clientes
  for update
  to authenticated
  using (
    (auth.jwt() -> 'app_metadata' ->> 'rol') = 'mensajero'
    and estado = 'pendiente'
  )
  with check (
    (auth.jwt() -> 'app_metadata' ->> 'rol') = 'mensajero'
    and estado = 'guardado'
    and turno is null
    and mensajero is null
    and destino_etiqueta is null
    and destino_referencia is null
    and destino_lat is null
    and destino_lng is null
  );

drop policy if exists "direcciones lectura autenticados" on public.direcciones;
drop policy if exists "direcciones farmacia insertar" on public.direcciones;
drop policy if exists "direcciones farmacia actualizar" on public.direcciones;
drop policy if exists "direcciones farmacia eliminar" on public.direcciones;

create policy "direcciones lectura autenticados"
  on public.direcciones
  for select
  to authenticated
  using (
    (auth.jwt() -> 'app_metadata' ->> 'rol') in ('farmacia', 'mensajero')
  );

create policy "direcciones farmacia insertar"
  on public.direcciones
  for insert
  to authenticated
  with check (
    (auth.jwt() -> 'app_metadata' ->> 'rol') = 'farmacia'
  );

create policy "direcciones farmacia actualizar"
  on public.direcciones
  for update
  to authenticated
  using (
    (auth.jwt() -> 'app_metadata' ->> 'rol') = 'farmacia'
  )
  with check (
    (auth.jwt() -> 'app_metadata' ->> 'rol') = 'farmacia'
  );

create policy "direcciones farmacia eliminar"
  on public.direcciones
  for delete
  to authenticated
  using (
    (auth.jwt() -> 'app_metadata' ->> 'rol') = 'farmacia'
  );

-- 5. Activar Realtime en direcciones (y asegurar clientes)
alter table public.clientes replica identity full;
alter table public.direcciones replica identity full;

do $$
begin
  if not exists (
    select 1
    from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'clientes'
  ) then
    alter publication supabase_realtime add table public.clientes;
  end if;

  if not exists (
    select 1
    from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'direcciones'
  ) then
    alter publication supabase_realtime add table public.direcciones;
  end if;
end $$;

commit;
