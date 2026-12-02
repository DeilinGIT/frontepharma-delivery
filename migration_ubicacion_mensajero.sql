-- =============================================================
-- FRONTEPHARMA DELIVERY - Migración: Pedidos sin ubicación y
-- captura de ubicación por el mensajero (sin borrar datos)
-- Ejecuta en: Supabase > SQL Editor > New query > Run
-- =============================================================

begin;

-- 1. Permitir lat/lng nulos en clientes (para clientes creados sin ubicación)
--    y asegurar destino_lat/destino_lng nulos en entregas sin ubicación
alter table public.clientes
  alter column lat drop not null,
  alter column lng drop not null,
  alter column destino_lat drop not null,
  alter column destino_lng drop not null;

-- Actualizar checks de lat/lng en clientes para aceptar NULL
alter table public.clientes drop constraint if exists clientes_lat_check;
alter table public.clientes drop constraint if exists clientes_lng_check;
alter table public.clientes drop constraint if exists clientes_destino_lat_check;
alter table public.clientes drop constraint if exists clientes_destino_lng_check;

alter table public.clientes
  add constraint clientes_lat_check check (lat is null or (lat between -90 and 90)),
  add constraint clientes_lng_check check (lng is null or (lng between -180 and 180)),
  add constraint clientes_destino_lat_check check (destino_lat is null or (destino_lat between -90 and 90)),
  add constraint clientes_destino_lng_check check (destino_lng is null or (destino_lng between -180 and 180));

-- 2. Permitir lat/lng nulos en direcciones y agregar columnas de origen/verificación
alter table public.direcciones
  alter column lat drop not null,
  alter column lng drop not null;

alter table public.direcciones drop constraint if exists direcciones_lat_check;
alter table public.direcciones drop constraint if exists direcciones_lng_check;

alter table public.direcciones
  add constraint direcciones_lat_check check (lat is null or (lat between -90 and 90)),
  add constraint direcciones_lng_check check (lng is null or (lng between -180 and 180));

alter table public.direcciones
  add column if not exists ubicacion_origen text not null default 'farmacia',
  add column if not exists ubicacion_verificada boolean not null default true,
  add column if not exists ubicacion_agregada_por uuid references auth.users(id) on delete set null,
  add column if not exists ubicacion_agregada_en timestamptz,
  add column if not exists precision_m real;

alter table public.direcciones drop constraint if exists direcciones_ubicacion_origen_check;
alter table public.direcciones
  add constraint direcciones_ubicacion_origen_check
  check (ubicacion_origen in ('farmacia', 'mensajero'));

-- 3. Función RPC segura para que el mensajero agregue la ubicación faltante
--    de una entrega pendiente asignada a él (sin poder modificar datos ni
--    sobrescribir ubicaciones ya existentes).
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
  -- Validar usuario autenticado y rol "mensajero" en app_metadata
  v_uid := auth.uid();
  if v_uid is null then
    raise exception 'Debes iniciar sesión para guardar una ubicación.';
  end if;

  v_rol := auth.jwt() -> 'app_metadata' ->> 'rol';
  v_mensajero_nombre := trim(coalesce(auth.jwt() -> 'app_metadata' ->> 'nombre', ''));

  if v_rol <> 'mensajero' or v_mensajero_nombre = '' then
    raise exception 'Solo un mensajero autorizado puede agregar ubicaciones de entrega.';
  end if;

  -- Validar rango razonable alrededor de Dajabón, República Dominicana
  if p_lat is null or p_lng is null
     or p_lat < 19.20 or p_lat > 19.85
     or p_lng < -72.00 or p_lng > -71.30 then
    raise exception 'Las coordenadas están fuera del rango permitido para Dajabón.';
  end if;

  if p_precision_m is not null and (p_precision_m < 0 or p_precision_m > 10000) then
    raise exception 'Valor de precisión inválido.';
  end if;

  -- Bloquear y validar la entrega pendiente del cliente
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

  -- No permitir sobrescribir una entrega que ya tiene ubicación
  if v_cliente.destino_lat is not null and v_cliente.destino_lng is not null then
    raise exception 'Esta entrega ya tiene ubicación y no puede modificarse.';
  end if;

  -- Buscar o crear la dirección destino sin ubicación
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
    -- Buscar una dirección existente sin ubicación (priorizando la etiqueta del destino o principal)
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

  -- Actualizar únicamente el destino de la entrega (y lat/lng principales solo si eran nulos)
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

commit;
