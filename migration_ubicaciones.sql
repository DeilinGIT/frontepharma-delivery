-- =============================================================
-- FRONTEPHARMA DELIVERY - Migración: Seguimiento en vivo de mensajeros
-- Agrega SOLO la tabla ubicaciones_mensajeros, su RLS y Realtime.
-- NO modifica ni borra las tablas existentes (clientes / direcciones).
-- =============================================================

begin;

-- 1. Tabla con únicamente la última posición de cada mensajero (sin historial)
create table if not exists public.ubicaciones_mensajeros (
  mensajero_id uuid primary key references auth.users(id) on delete cascade,
  nombre text not null check (char_length(trim(nombre)) > 0),
  lat double precision not null check (lat between -90 and 90),
  lng double precision not null check (lng between -180 and 180),
  precision_m real,
  actualizado_en timestamptz not null default now(),
  activo boolean not null default false
);

-- 2. Permisos explícitos y Row Level Security (RLS)
grant usage on schema public to authenticated;
grant select, insert, update on table public.ubicaciones_mensajeros to authenticated;

alter table public.ubicaciones_mensajeros enable row level security;

drop policy if exists "ubicaciones farmacia lectura" on public.ubicaciones_mensajeros;
drop policy if exists "ubicaciones mensajero lectura propia" on public.ubicaciones_mensajeros;
drop policy if exists "ubicaciones mensajero insertar propia" on public.ubicaciones_mensajeros;
drop policy if exists "ubicaciones mensajero actualizar propia" on public.ubicaciones_mensajeros;

-- Farmacia: solo lectura de todos los mensajeros
create policy "ubicaciones farmacia lectura"
  on public.ubicaciones_mensajeros
  for select
  to authenticated
  using (
    (auth.jwt() -> 'app_metadata' ->> 'rol') = 'farmacia'
  );

-- Mensajero: solo puede ver, insertar y actualizar SU propia fila (necesario para upsert).
-- Nunca puede leer ni modificar filas de otros mensajeros.
create policy "ubicaciones mensajero lectura propia"
  on public.ubicaciones_mensajeros
  for select
  to authenticated
  using (
    (auth.jwt() -> 'app_metadata' ->> 'rol') = 'mensajero'
    and mensajero_id = auth.uid()
  );

create policy "ubicaciones mensajero insertar propia"
  on public.ubicaciones_mensajeros
  for insert
  to authenticated
  with check (
    (auth.jwt() -> 'app_metadata' ->> 'rol') = 'mensajero'
    and mensajero_id = auth.uid()
  );

create policy "ubicaciones mensajero actualizar propia"
  on public.ubicaciones_mensajeros
  for update
  to authenticated
  using (
    (auth.jwt() -> 'app_metadata' ->> 'rol') = 'mensajero'
    and mensajero_id = auth.uid()
  )
  with check (
    (auth.jwt() -> 'app_metadata' ->> 'rol') = 'mensajero'
    and mensajero_id = auth.uid()
  );

-- 3. Activar Supabase Realtime para ubicaciones_mensajeros
alter table public.ubicaciones_mensajeros replica identity full;

do $$
begin
  if not exists (
    select 1
    from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'ubicaciones_mensajeros'
  ) then
    alter publication supabase_realtime add table public.ubicaciones_mensajeros;
  end if;
end $$;

commit;
