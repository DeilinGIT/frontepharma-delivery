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
  lat double precision check (lat is null or (lat between -90 and 90)),
  lng double precision check (lng is null or (lng between -180 and 180)),
  estado text not null default 'guardado' check (estado in ('guardado', 'pendiente')),
  turno text,
  mensajero text,
  destino_etiqueta text,
  destino_referencia text,
  destino_lat double precision check (destino_lat is null or (destino_lat between -90 and 90)),
  destino_lng double precision check (destino_lng is null or (destino_lng between -180 and 180)),
  pago_metodo text check (pago_metodo is null or pago_metodo in ('efectivo', 'tarjeta', 'transferencia')),
  pago_total numeric(10, 2) check (pago_total is null or pago_total >= 0),
  pago_efectivo_recibido numeric(10, 2) check (pago_efectivo_recibido is null or pago_efectivo_recibido >= 0),
  pago_transferencia_confirmada boolean,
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
  lat double precision check (lat is null or (lat between -90 and 90)),
  lng double precision check (lng is null or (lng between -180 and 180)),
  principal boolean not null default false,
  ubicacion_origen text not null default 'farmacia' check (ubicacion_origen in ('farmacia', 'mensajero')),
  ubicacion_verificada boolean not null default true,
  ubicacion_agregada_por uuid references auth.users(id) on delete set null,
  ubicacion_agregada_en timestamptz,
  precision_m real,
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
    and mensajero = trim(coalesce(auth.jwt() -> 'app_metadata' ->> 'nombre', ''))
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
    and pago_metodo is null
    and pago_total is null
    and pago_efectivo_recibido is null
    and pago_transferencia_confirmada is null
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

-- 6. RPC seguro para que el mensajero agregue una ubicación faltante en la calle
create or replace function public.guardar_ubicacion_entrega(
  p_cliente_id uuid,
  p_direccion_id uuid,
  p_lat double precision,
  p_lng double precision,
  p_precision_m real default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, auth, pg_temp
as $$
declare
  v_uid uuid;
  v_rol text;
  v_mensajero_nombre text;
  v_cliente public.clientes%rowtype;
  v_dir public.direcciones%rowtype;
  v_target_dir_id uuid;
  v_dir_count integer;
  v_is_principal boolean := false;
begin
  v_uid := auth.uid();
  if v_uid is null then
    raise exception 'Debes iniciar sesión para guardar una ubicación.';
  end if;

  v_rol := auth.jwt() -> 'app_metadata' ->> 'rol';
  v_mensajero_nombre := trim(coalesce(auth.jwt() -> 'app_metadata' ->> 'nombre', ''));

  if v_rol <> 'mensajero' or v_mensajero_nombre = '' then
    raise exception 'Solo un mensajero autorizado puede agregar ubicaciones de entrega.';
  end if;

  if p_lat is null or p_lng is null
     or p_lat < 19.20 or p_lat > 19.85
     or p_lng < -72.00 or p_lng > -71.30 then
    raise exception 'Las coordenadas están fuera del rango permitido para Dajabón.';
  end if;

  if p_precision_m is not null and (p_precision_m < 0 or p_precision_m > 10000) then
    raise exception 'Valor de precisión inválido.';
  end if;

  select * into v_cliente
  from public.clientes
  where id = p_cliente_id
  for update;

  if not found then
    raise exception 'Cliente no encontrado.';
  end if;

  if v_cliente.estado <> 'pendiente' or v_cliente.mensajero is distinct from v_mensajero_nombre then
    raise exception 'Esta entrega no está pendiente o no está asignada a tu cuenta.';
  end if;

  if v_cliente.destino_lat is not null and v_cliente.destino_lng is not null then
    raise exception 'Esta entrega ya tiene ubicación y no puede modificarse.';
  end if;

  if p_direccion_id is not null then
    select * into v_dir
    from public.direcciones
    where id = p_direccion_id
      and cliente_id = p_cliente_id
    for update;

    if not found then
      raise exception 'Dirección no encontrada para este cliente.';
    end if;

    if v_dir.lat is not null and v_dir.lng is not null then
      raise exception 'Esta dirección ya tiene ubicación y no puede modificarse.';
    end if;

    update public.direcciones
    set
      lat = p_lat,
      lng = p_lng,
      ubicacion_origen = 'mensajero',
      ubicacion_verificada = false,
      ubicacion_agregada_por = v_uid,
      ubicacion_agregada_en = now(),
      precision_m = p_precision_m
    where id = v_dir.id;

    v_target_dir_id := v_dir.id;
    v_is_principal := v_dir.principal;
  else
    select * into v_dir
    from public.direcciones
    where cliente_id = p_cliente_id
      and lat is null
      and lng is null
    order by
      (lower(trim(etiqueta)) = lower(trim(coalesce(v_cliente.destino_etiqueta, '')))) desc,
      principal desc,
      created_at asc
    limit 1
    for update;

    if found then
      update public.direcciones
      set
        lat = p_lat,
        lng = p_lng,
        ubicacion_origen = 'mensajero',
        ubicacion_verificada = false,
        ubicacion_agregada_por = v_uid,
        ubicacion_agregada_en = now(),
        precision_m = p_precision_m
      where id = v_dir.id;

      v_target_dir_id := v_dir.id;
      v_is_principal := v_dir.principal;
    else
      select count(*) into v_dir_count
      from public.direcciones
      where cliente_id = p_cliente_id;

      v_is_principal := (v_dir_count = 0);

      insert into public.direcciones (
        cliente_id,
        etiqueta,
        referencia,
        lat,
        lng,
        principal,
        ubicacion_origen,
        ubicacion_verificada,
        ubicacion_agregada_por,
        ubicacion_agregada_en,
        precision_m
      )
      values (
        p_cliente_id,
        case
          when v_is_principal then 'Casa'
          else coalesce(
            nullif(trim(replace(coalesce(v_cliente.destino_etiqueta, ''), 'Sin ubicación', '')), ''),
            'Ubicación en entrega'
          )
        end,
        coalesce(v_cliente.destino_referencia, v_cliente.referencia),
        p_lat,
        p_lng,
        v_is_principal,
        'mensajero',
        false,
        v_uid,
        now(),
        p_precision_m
      )
      returning id into v_target_dir_id;
    end if;
  end if;

  update public.clientes
  set
    destino_lat = p_lat,
    destino_lng = p_lng,
    lat = case when v_is_principal and lat is null then p_lat else lat end,
    lng = case when v_is_principal and lng is null then p_lng else lng end
  where id = p_cliente_id;

  return jsonb_build_object(
    'ok', true,
    'direccion_id', v_target_dir_id,
    'lat', p_lat,
    'lng', p_lng
  );
end;
$$;

revoke all on function public.guardar_ubicacion_entrega(uuid, uuid, double precision, double precision, real) from public;
grant execute on function public.guardar_ubicacion_entrega(uuid, uuid, double precision, double precision, real) to authenticated;
