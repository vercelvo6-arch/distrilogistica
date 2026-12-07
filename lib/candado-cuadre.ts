import { getDB } from '@/lib/db'

// Aparta las planillas mientras se guarda su cuadre, para que dos envíos del mismo cuadre
// (doble clic, dos computadores) no se guarden a la vez. Hace falta porque revisar "¿ya está
// cuadrada?" no basta: los dos envíos preguntan antes de que alguno termine, y el driver de Neon
// no tiene transacciones reales. Tabla: scripts/037_candado_cuadre.sql.
//
// Devuelve la función que las libera, o null si otro envío las tiene apartadas.
export async function apartarPlanillas(planillaIds: string[]): Promise<(() => Promise<void>) | null> {
  const sql = getDB()
  const ficha = crypto.randomUUID()
  const ids = [...new Set(planillaIds.map(String))].sort()

  const liberar = async () => {
    try {
      await sql`DELETE FROM cuadres_en_curso WHERE ficha = ${ficha}`
    } catch (error) {
      // No se pierde el cuadre por esto: el apartado vence solo a los 3 minutos
      console.error('[CANDADO CUADRE] No se pudo liberar:', error)
    }
  }

  try {
    // Una sola sentencia: si dos llegan juntas, la base deja pasar solo a una
    const apartadas = (await sql`
      INSERT INTO cuadres_en_curso (planilla_id, ficha)
      SELECT planilla_id, ${ficha} FROM unnest(${ids}::text[]) AS pedidas(planilla_id)
      ORDER BY planilla_id
      ON CONFLICT (planilla_id) DO UPDATE SET ficha = EXCLUDED.ficha, apartada_en = NOW()
        WHERE cuadres_en_curso.apartada_en < NOW() - INTERVAL '3 minutes'
      RETURNING planilla_id
    `) as any[]

    if (apartadas.length < ids.length) {
      await liberar()
      return null
    }
    return liberar
  } catch (error: any) {
    // Si todavía no se ha corrido el script 037, caja sigue funcionando como antes
    if (error?.code === '42P01' || /cuadres_en_curso.*does not exist/i.test(error?.message || '')) {
      console.warn('[CANDADO CUADRE] Falta correr scripts/037_candado_cuadre.sql')
      return async () => {}
    }
    throw error
  }
}

export const AVISO_CUADRE_EN_CURSO =
  'Este cuadre ya se está guardando. Espere un momento y revise el historial antes de volver a intentar.'
