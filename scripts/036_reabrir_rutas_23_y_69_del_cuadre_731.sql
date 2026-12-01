-- =====================================================================
-- 036 — Sacar las rutas 23 y 69 de Mateo (1-dic-2026) del cuadre 731 y dejarlas
--        otra vez disponibles en Caja, con su detalle, agotados y pendientes.
--
-- QUÉ PASÓ: al cuadrar a Mateo el 1-dic, gerencia agregó por error las planillas de las
-- rutas 23 (PLN1796131317712310) y 69 (PLN1796131332715240) al cuadre agrupado 731
-- (rutas 28, 52, 23, 69). Esas dos rutas se deben cuadrar hoy aparte.
--
-- LO QUE SE VERIFICÓ (solo lectura, 1-dic-2026):
--   * El dinero del cuadre 731 es solo de 28 y 52: Esperado 1.245.090,90 =
--     (577.629,16 + 738.317,86) − devoluciones 60.856,12 − descuento 10.000. Las rutas 23 y 69
--     entraron con sus pedidos aún "pendiente" (entregado = 0), así que no sumaron nada.
--   * Los 21 pedidos de 23 y 69 (1 + 20) están en pedidos_archivo (cuadre_id 731) con sus 118
--     líneas en pedido_productos_archivo. 13 líneas incompletas = 19 unidades, que coinciden con
--     los 13 faltantes pendientes (1 + 12 filas, 1 + 18 unidades) de la tabla faltantes, que NO se
--     tocó. Agotados: 0. Ningún pedido tiene fiado, ni abonos, ni otro pedido que lo apunte.
--   * Las dos planillas siguen en estado 'alistado'; el cuadre solo las marcó cuadradas.
--
-- QUÉ HACE (una sola sentencia → todo o nada; idempotente):
--   1. Devuelve los 21 pedidos y sus líneas del archivo a pedidos / pedido_productos
--      (con su estado de alistamiento y faltantes tal como estaban) y los quita del archivo,
--      para que el próximo cuadre no los archive dos veces.
--   2. Planillas 23 y 69: cuadrado_en_caja = false, sin cuadre ni fecha de cuadre.
--   3. Cuadre 731: deja solo las rutas 28 y 52 (planillas_ids, rutas, total_cargue 1.315.947,02).
--      Efectivo, consignación, descuento, esperado y diferencia NO cambian (ya eran de 28 y 52).
--      El "entregado efectivo" de su comisión baja a 1.255.090,90 (la base comisionable no cambia).
--   4. Deja una fila en audit_log con lo que se movió.
--
-- NO TOCA: faltantes (siguen pendientes), inventario_salidas, fiados, abonos, consignaciones.
-- El trigger del cuadre solo corre al INSERTAR en cuadres_caja, así que este UPDATE no borra nada.
--
-- Si se corre dos veces, la segunda no encuentra nada en el archivo y no cambia nada.
-- =====================================================================

WITH constantes AS (
  SELECT 731 AS cuadre_id,
         ARRAY['PLN1796131317712310', 'PLN1796131332715240']::text[] AS planillas
),
-- 1a. Pedidos de vuelta a la tabla viva
restaurar_pedidos AS (
  INSERT INTO pedidos
  SELECT (jsonb_populate_record(NULL::pedidos, to_jsonb(a))).*
  FROM pedidos_archivo a, constantes c
  WHERE a.cuadre_id = c.cuadre_id
    AND a.planilla_id = ANY (c.planillas)
  ON CONFLICT DO NOTHING
  RETURNING id
),
-- 1b. Sus líneas de producto
restaurar_lineas AS (
  INSERT INTO pedido_productos
  SELECT (jsonb_populate_record(NULL::pedido_productos, to_jsonb(pa))).*
  FROM pedido_productos_archivo pa
  JOIN pedidos_archivo a ON a.id = pa.pedido_id, constantes c
  WHERE a.cuadre_id = c.cuadre_id
    AND a.planilla_id = ANY (c.planillas)
  ON CONFLICT DO NOTHING
  RETURNING id
),
-- 1c. Quitarlos del archivo (para no duplicarlos cuando se cuadren de nuevo)
borrar_lineas_archivo AS (
  DELETE FROM pedido_productos_archivo pa
  USING pedidos_archivo a, constantes c
  WHERE a.id = pa.pedido_id
    AND a.cuadre_id = c.cuadre_id
    AND a.planilla_id = ANY (c.planillas)
  RETURNING pa.id
),
borrar_pedidos_archivo AS (
  DELETE FROM pedidos_archivo a
  USING constantes c
  WHERE a.cuadre_id = c.cuadre_id
    AND a.planilla_id = ANY (c.planillas)
  RETURNING a.id
),
-- 2. Planillas otra vez sin cuadrar
reabrir_planillas AS (
  UPDATE planillas pl
  SET cuadrado_en_caja = false,
      cuadre_caja_id   = NULL,
      fecha_cuadre     = NULL,
      fecha_cuadre_caja = NULL,
      updated_at       = NOW()
  FROM constantes c
  WHERE pl.id = ANY (c.planillas)
    AND pl.cuadre_caja_id = c.cuadre_id
  RETURNING pl.id
),
-- 3. El cuadre 731 queda solo con 28 y 52
ajustar_cuadre AS (
  UPDATE cuadres_caja cc
  SET planillas_ids = ARRAY(SELECT x FROM unnest(cc.planillas_ids) x WHERE x <> ALL (c.planillas)),
      rutas_cuadre  = ARRAY(SELECT x FROM unnest(cc.rutas_cuadre)  x WHERE x NOT IN ('23', '69')),
      rutas_nombres = ARRAY(SELECT x FROM unnest(cc.rutas_nombres) x WHERE x NOT IN ('23', '69')),
      total_cargue  = ROUND(cc.total_cargue - 40550 - 2936476.46, 2),
      updated_at    = NOW()
  FROM constantes c
  WHERE cc.id = c.cuadre_id
    AND cc.planillas_ids && c.planillas
  RETURNING cc.id
),
ajustar_comision AS (
  UPDATE comisiones co
  SET total_entregas_efectivas = ROUND(co.total_entregas_efectivas - 40550 - 2936476.46, 2),
      updated_at = NOW()
  FROM constantes c
  WHERE co.cuadre_agrupado_id = c.cuadre_id
    AND EXISTS (SELECT 1 FROM ajustar_cuadre)
  RETURNING co.id
)
INSERT INTO audit_log (user_id, user_email, action, details)
SELECT 'sistema', 'script-036', 'reabrir_planillas_de_cuadre',
       jsonb_build_object(
         'cuadre', 731,
         'planillas', (SELECT planillas FROM constantes),
         'pedidos_devueltos', (SELECT count(*) FROM restaurar_pedidos),
         'lineas_devueltas', (SELECT count(*) FROM restaurar_lineas),
         'planillas_reabiertas', (SELECT count(*) FROM reabrir_planillas),
         'cuadre_ajustado', (SELECT count(*) FROM ajustar_cuadre))
WHERE EXISTS (SELECT 1 FROM restaurar_pedidos)
   OR EXISTS (SELECT 1 FROM reabrir_planillas)
   OR EXISTS (SELECT 1 FROM ajustar_cuadre);

-- =====================================================================
-- PARA VERIFICAR (solo lectura), después de correrlo:
--   SELECT id, tipo_ruta, estado, cuadrado_en_caja, cuadre_caja_id,
--          (SELECT count(*) FROM pedidos p WHERE p.planilla_id = pl.id) AS pedidos
--   FROM planillas pl WHERE id IN ('PLN1796131317712310','PLN1796131332715240');
--   -- esperado: 23 → 1 pedido; 69 → 20 pedidos; ambas cuadrado_en_caja = false
--   SELECT id, planillas_ids, rutas_cuadre, total_cargue, total_esperado, diferencia
--   FROM cuadres_caja WHERE id = 731;
--   -- esperado: 2 planillas, rutas {28,52}, total_cargue 1315947.02, esperado y diferencia iguales
-- =====================================================================
