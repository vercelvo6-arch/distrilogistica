-- Evita que un mismo cuadre de caja se guarde dos veces (doble clic o dos computadores a la vez).
-- Pasó con los cuadres 384/385, 700/701 y 722/723.
--
-- Crea una tabla donde se anotan las rutas MIENTRAS se está guardando su cuadre; se borran
-- apenas termina. No toca ningún dato que ya exista. Correrlo dos veces no hace nada.
CREATE TABLE IF NOT EXISTS cuadres_en_curso (
  planilla_id TEXT PRIMARY KEY,
  ficha       TEXT NOT NULL,
  apartada_en TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
