-- =============================================================
-- FRONTEPHARMA DELIVERY - Script completo para instalación nueva
-- Pega todo este archivo en: Supabase > SQL Editor > New query > Run
-- =============================================================

-- 1. Tabla principal de clientes
-- Nota de privacidad: NO se almacena ningún medicamento ni dato médico.
create table if not exists public.clientes (
  id uuid primary key default gen_random_uuid(),
  nombre text not null check (char_length(trim(nombre)) > 0),
  telefono text,
  referencia text,
  lat double precision not null check (lat between -90 and 90),
  lng double precision not null check (lng between -180 and 180),
  estado text not null default 'guardado' check (estado in ('guardado', 'pendiente')),
  turno text,
  mensajero text,
  destino_etiqueta text,
  destino_referencia text,
  destino_lat double precision check (destino_lat is null or (destino_lat between -90 and 90)),
  destino_lng double precision check (destino_lng is null or (destino_lng between -180 and 180)),
  created_at timestamptz not null default now()
);

-- Índices para clientes
create index if not exists idx_clientes_estado_mensajero
  on public.clientes (estado, mensajero);

create index if not exists idx_clientes_nombre
  on public.clientes (nombre);

-- 2. Tabla de direcciones guardadas por cliente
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

-- Índices para direcciones (máximo una dirección principal por cliente)
create index if not exists idx_direcciones_cliente_id
  on public.direcciones (cliente_id);

create unique index if not exists idx_direcciones_unica_principal
  on public.direcciones (cliente_id)
  where principal;

-- 3. Tabla de última ubicación de cada mensajero (sin historial de recorridos)
create table if not exists public.ubicaciones_mensajeros (
  mensajero_id uuid primary key references auth.users(id) on delete cascade,
  nombre text not null check (char_length(trim(nombre)) > 0),
  lat double precision not null check (lat between -90 and 90),
  lng double precision not null check (lng between -180 and 180),
  precision_m real,
  actualizado_en timestamptz not null default now(),
  activo boolean not null default false
);

-- 4. Permisos explícitos y Row Level Security (RLS)
grant usage on schema public to authenticated;
grant select, insert, update, delete on table public.clientes to authenticated;
grant select, insert, update, delete on table public.direcciones to authenticated;
grant select, insert, update on table public.ubicaciones_mensajeros to authenticated;

alter table public.clientes enable row level security;
alter table public.direcciones enable row level security;
alter table public.ubicaciones_mensajeros enable row level security;

-- Limpiar políticas previas de clientes
drop policy if exists "usuarios autenticados" on public.clientes;
drop policy if exists "lectura usuarios autenticados" on public.clientes;
drop policy if exists "farmacia insertar clientes" on public.clientes;
drop policy if exists "farmacia actualizar clientes" on public.clientes;
drop policy if exists "farmacia eliminar clientes" on public.clientes;
drop policy if exists "mensajero marcar entregado" on public.clientes;

-- Políticas de clientes basadas en app_metadata.rol
create policy "lectura usuarios autenticados"
  on public.clientes
  for select
  to authenticated
  using (
    (auth.jwt() -> 'app_metadata' ->> 'rol') in ('farmacia', 'mensajero')
  );

create policy "farmacia insertar clientes"
  on public.clientes
  for insert
  to authenticated
  with check (
    (auth.jwt() -> 'app_metadata' ->> 'rol') = 'farmacia'
  );

create policy "farmacia actualizar clientes"
  on public.clientes
  for update
  to authenticated
  using (
    (auth.jwt() -> 'app_metadata' ->> 'rol') = 'farmacia'
  )
  with check (
    (auth.jwt() -> 'app_metadata' ->> 'rol') = 'farmacia'
  );

create policy "farmacia eliminar clientes"
  on public.clientes
  for delete
  to authenticated
  using (
    (auth.jwt() -> 'app_metadata' ->> 'rol') = 'farmacia'
  );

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

-- Limpiar políticas previas de direcciones
drop policy if exists "direcciones lectura autenticados" on public.direcciones;
drop policy if exists "direcciones farmacia insertar" on public.direcciones;
drop policy if exists "direcciones farmacia actualizar" on public.direcciones;
drop policy if exists "direcciones farmacia eliminar" on public.direcciones;

-- Políticas de direcciones basadas en app_metadata.rol
-- Farmacia: CRUD completo. Mensajero: solo lectura.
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

-- Limpiar políticas previas de ubicaciones_mensajeros
drop policy if exists "ubicaciones farmacia lectura" on public.ubicaciones_mensajeros;
drop policy if exists "ubicaciones mensajero lectura propia" on public.ubicaciones_mensajeros;
drop policy if exists "ubicaciones mensajero insertar propia" on public.ubicaciones_mensajeros;
drop policy if exists "ubicaciones mensajero actualizar propia" on public.ubicaciones_mensajeros;

-- Políticas de ubicaciones_mensajeros basadas en app_metadata.rol
-- Farmacia: solo lectura de todos. Mensajero: solo su propia fila (upsert).
create policy "ubicaciones farmacia lectura"
  on public.ubicaciones_mensajeros
  for select
  to authenticated
  using (
    (auth.jwt() -> 'app_metadata' ->> 'rol') = 'farmacia'
  );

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

-- 5. Activar Supabase Realtime para clientes, direcciones y ubicaciones_mensajeros
alter table public.clientes replica identity full;
alter table public.direcciones replica identity full;
alter table public.ubicaciones_mensajeros replica identity full;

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
