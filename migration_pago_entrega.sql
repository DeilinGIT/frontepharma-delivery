-- =============================================================
-- FRONTEPHARMA DELIVERY - Migración: Información de pago opcional
-- en cada pedido / entrega (moneda: RD$, sin borrar datos)
-- Ejecuta en: Supabase > SQL Editor > New query > Run
-- =============================================================

begin;

-- 1. Agregar columnas opcionales (nullable) de pago junto a destino_* en clientes
--    Nota de privacidad: nunca se guardan números de tarjeta ni datos bancarios.
--    Nota: la devuelta no se almacena; se calcula como pago_efectivo_recibido - pago_total.
alter table public.clientes
  add column if not exists pago_metodo text,
  add column if not exists pago_total numeric(10, 2),
  add column if not exists pago_efectivo_recibido numeric(10, 2),
  add column if not exists pago_transferencia_confirmada boolean;

-- 2. Restricciones que solo se evalúan cuando el dato existe (todos nullable)
--    Se usa pago_efectivo_recibido >= 0 para permitir guardar con aviso de advertencia
--    cuando el monto recibido es menor al total a cobrar.
alter table public.clientes drop constraint if exists clientes_pago_metodo_check;
alter table public.clientes drop constraint if exists clientes_pago_total_check;
alter table public.clientes drop constraint if exists clientes_pago_efectivo_recibido_check;

alter table public.clientes
  add constraint clientes_pago_metodo_check
    check (pago_metodo is null or pago_metodo in ('efectivo', 'tarjeta', 'transferencia')),
  add constraint clientes_pago_total_check
    check (pago_total is null or pago_total >= 0),
  add constraint clientes_pago_efectivo_recibido_check
    check (pago_efectivo_recibido is null or pago_efectivo_recibido >= 0);

-- 3. Actualizar política RLS del mensajero:
--    - La farmacia lee y edita libremente los campos pago_* (política "farmacia actualizar clientes").
--    - El mensajero solo puede leerlos en sus entregas y NO puede modificarlos:
--      únicamente puede limpiarlos a NULL junto con destino_* al marcar la entrega como completada.
drop policy if exists "mensajero marcar entregado" on public.clientes;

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

commit;
