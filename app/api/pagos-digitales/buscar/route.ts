import { NextRequest, NextResponse } from 'next/server'
import { getDB } from '@/lib/db'
import { getSession } from '@/lib/session'
import { handleDBError } from '@/lib/db-helpers'

// Una anotación = una línea en alguno de los 4 lugares. Un pago normal deja varias (lo registra el
// entregador y caja lo cuenta; o entra por Cuadre Administrativo y baja el fiado): se muestran en
// una sola fila. Solo salen filas aparte, marcadas, cuando está contado o descontado dos veces.
type Anotacion = {
  tipo: 'ruta' | 'cuadre' | 'cobro' | 'admin'
  referencia: string
  banco: string
  monto: number
  cliente: string
  fecha: string
  entregador: string
  paso: string
  cuadreId?: number | null
  deuda?: string
  // Cobro que sumó plata nueva en un cuadre (no el que solo baja un fiado con plata ya contada)
  sumaEnCuadre?: boolean
}

const dia = (v: any) => (v ? String(v).slice(0, 10) : '')
const fechaCorta = (f: string) => f.split('-').reverse().join('/')
const clave = (referencia: string) => String(referencia || '').trim().toLowerCase()
const tieneNumeros = (referencia: string) => /\d/.test(String(referencia || ''))
// Sin el número de ruta del inicio, para comparar nombres anotados de formas distintas
const nombre = (cliente: string) => cliente.toLowerCase().replace(/^\s*\d+[a-z]?\s+/, '').replace(/\s+/g, ' ').trim()

function anotaciones([enRuta, enCuadres, enAbonos, enAdministrativo]: any[][]): Anotacion[] {
  return [
    ...enRuta.map(({ fila }): Anotacion => ({
      tipo: 'ruta',
      referencia: fila.numero || '',
      banco: fila.banco || '',
      monto: Number(fila.monto) || 0,
      cliente: fila.cliente || '',
      fecha: dia(fila.fecha),
      entregador: fila.entregador || '',
      cuadreId: fila.cuadre_caja_id || null,
      paso: `Lo registró ${fila.registrado_por || fila.entregador || 'el entregador'}`,
    })),
    ...enCuadres.map(({ id, entregador, fecha_cuadre, fila }): Anotacion => ({
      tipo: 'cuadre',
      referencia: fila.numero || '',
      banco: fila.banco || '',
      monto: Number(fila.monto) || 0,
      cliente: fila.cliente || '',
      fecha: /^\d{4}-\d{2}-\d{2}/.test(String(fila.fecha || '')) ? dia(fila.fecha) : fecha_cuadre,
      entregador: entregador || '',
      cuadreId: id,
      paso: `Caja lo contó en el cuadre #${id} del ${fechaCorta(fecha_cuadre)}`,
    })),
    ...enAbonos.map(({ fila, cliente, registrado_nombre }): Anotacion => {
      // Los abonos que nacen en Cuadre Administrativo no suman en ningún cuadre
      const administrativo = /administrativo confirmado/i.test(fila.observaciones || '')
      const cuadre = fila.planilla_cobro_id ? ` en el cuadre #${fila.planilla_cobro_id}` : ''
      return {
        tipo: 'cobro',
        referencia: fila.referencia_pago || '',
        banco: fila.medio_pago_detalle || '',
        monto: Number(fila.monto_nequi) || Number(fila.monto_abono) || 0,
        cliente: cliente || '',
        fecha: dia(fila.fecha_abono),
        entregador: fila.entregador_cobro || '',
        deuda: `${fila.origen_tabla}:${fila.pedido_id}`,
        sumaEnCuadre: !!fila.planilla_cobro_id && !administrativo && !/ya contado/i.test(fila.observaciones || ''),
        paso: administrativo
          ? 'Se descontó del fiado desde Cuadre Administrativo'
          : `Cobro de fiado${registrado_nombre ? ` anotado por ${registrado_nombre}` : ''}${cuadre || ' (sin cuadre)'}`,
      }
    }),
    ...enAdministrativo.map(({ fila, registrado_nombre }): Anotacion => {
      const estado = fila.estado === 'vinculado' ? 'confirmado' : fila.estado === 'identificado' ? 'identificado, sin confirmar' : 'pendiente'
      return {
        tipo: 'admin',
        referencia: fila.referencia || '',
        banco: fila.medio_pago || '',
        monto: Number(fila.monto) || 0,
        cliente: fila.cliente || '',
        fecha: dia(fila.fecha_pago || fila.registrado_en),
        entregador: fila.entregador_vinculado || '',
        paso: `Cuadre Administrativo: ${estado}${registrado_nombre ? ` · anotó ${registrado_nombre}` : ''}`,
      }
    }),
  ]
}

function armarPagos(todas: Anotacion[]) {
  // Mismo comprobante y mismo valor = el mismo pago. Los repartos (-1, -2) son referencias distintas.
  const grupos = new Map<string, Anotacion[]>()
  todas.forEach((a, i) => {
    const k = tieneNumeros(a.referencia) ? `${clave(a.referencia)}|${Math.round(a.monto)}` : `sin-${i}`
    grupos.set(k, [...(grupos.get(k) || []), a])
  })

  return [...grupos.values()].flatMap((grupo) => {
    const de = (tipo: Anotacion['tipo']) => grupo.filter((a) => a.tipo === tipo)
    const rutas = de('ruta')
    const cuadres = de('cuadre')
    const cobros = de('cobro')
    const admins = de('admin')

    const porDeuda = new Map<string, Anotacion[]>()
    cobros.forEach((c) => porDeuda.set(c.deuda!, [...(porDeuda.get(c.deuda!) || []), c]))
    const vecesMismaDeuda = Math.max(0, ...[...porDeuda.values()].map((l) => l.length))
    const contadas = [...cuadres, ...cobros.filter((c) => c.sumaEnCuadre)]
    const clientes = new Set([...cobros, ...admins].map((a) => nombre(a.cliente)).filter(Boolean))

    const motivo =
      cuadres.length > 1 || contadas.length > Math.max(1, porDeuda.size) || (cuadres.length > 0 && contadas.length > 1)
        ? 'Contado más de una vez en caja'
        : vecesMismaDeuda > 1
          ? 'Descontado dos veces de la misma deuda'
          : admins.length > 1 || rutas.length > 1
            ? 'Anotado más de una vez'
            : clientes.size > 1
              ? 'Usado para clientes distintos'
              : ''

    // Sin problema: una fila (o una por deuda, si un comprobante se repartió entre dos facturas del cliente)
    const filas: Anotacion[][] = motivo
      ? Array.from({ length: Math.max(2, contadas.length, rutas.length, admins.length, cobros.length) }, () => [])
      : Array.from({ length: Math.max(1, porDeuda.size) }, () => [])
    const repartir = (lista: Anotacion[]) => lista.forEach((a, i) => filas[i % filas.length].push(a))
    repartir(rutas)
    repartir(admins)
    repartir(cobros)
    repartir(cuadres)

    return filas.filter((f) => f.length > 0).map((f) => {
      const primero = (campo: 'banco' | 'cliente' | 'entregador') => f.map((a) => a[campo]).find(Boolean) || ''
      const pasos = f.map((a) => {
        if (a.tipo !== 'ruta' || cuadres.length > 0) return a.paso
        return `${a.paso} · ${a.cuadreId ? `quedó en el cuadre #${a.cuadreId}` : 'todavía sin cuadrar'}`
      })
      return {
        referencia: f[0].referencia,
        banco: primero('banco'),
        monto: f[0].monto,
        cliente: primero('cliente'),
        fecha: f.map((a) => a.fecha).filter(Boolean).sort()[0] || '',
        entregador: primero('entregador'),
        pasos,
        alerta: motivo,
      }
    })
  }).sort((a, b) => b.fecha.localeCompare(a.fecha))
}

// GET /api/pagos-digitales/buscar?q=...
// Busca un pago digital (cualquier banco o billetera) en TODOS los lugares donde queda anotado.
// Solo consulta: no cambia nada.
//
// El texto se compara con la referencia sin importar mayúsculas, espacios ni guiones
// ("m 123-45" encuentra "M12345-2") y con el nombre del cliente.
export async function GET(request: NextRequest) {
  try {
    const session = await getSession()
    if (!session?.user) {
      return NextResponse.json({ error: 'No autenticado' }, { status: 401 })
    }
    if (session.user.rol !== 'administrador') {
      return NextResponse.json({ error: 'Solo el administrador puede buscar pagos' }, { status: 403 })
    }

    const q = (new URL(request.url).searchParams.get('q') || '').trim()
    if (q.length < 3) {
      return NextResponse.json({ resultados: [], hayMas: false })
    }

    const referencia = q.toLowerCase().replace(/[^a-z0-9]/g, '')
    // Una referencia lleva números; si el texto no los tiene, es un nombre y no se compara con referencias.
    const patronRef = /\d/.test(referencia) ? `%${referencia}%` : null
    const patronCliente = `%${q.replace(/[\\%_]/g, '\\$&')}%`

    const sql = getDB()
    const TOPE = 40

    // Cada consulta trae lo que coincide con el texto, o las referencias exactas que se le pidan
    const consultar = (patronRef: string | null, patronCliente: string | null, exactas: string[], tope: number) => Promise.all([
      // 1. Transferencias y consignaciones que registra el entregador
      sql`
        SELECT to_jsonb(cp) AS fila
        FROM consignaciones_pedido cp
        WHERE regexp_replace(lower(cp.numero), '[^a-z0-9]', '', 'g') LIKE ${patronRef}::text
           OR cp.cliente ILIKE ${patronCliente}
           OR lower(trim(cp.numero)) = ANY(${exactas}::text[])
        ORDER BY cp.fecha DESC
        LIMIT ${tope}
      `,
      // 2. Consignaciones contadas por caja en el cuadre (agrupado: lista; individual: un solo número)
      sql`
        SELECT cc.id, cc.entregador, to_char(cc.fecha_cuadre, 'YYYY-MM-DD') AS fecha_cuadre, e.elem AS fila
        FROM cuadres_caja cc
        CROSS JOIN LATERAL jsonb_array_elements(
          CASE
            WHEN jsonb_typeof(cc.consignaciones) = 'array' AND jsonb_array_length(cc.consignaciones) > 0
              THEN cc.consignaciones
            WHEN COALESCE(cc.numero_consignacion, '') <> ''
              THEN jsonb_build_array(jsonb_build_object(
                     'numero', cc.numero_consignacion, 'banco', cc.banco, 'monto', cc.total_consignado))
            ELSE '[]'::jsonb
          END
        ) AS e(elem)
        WHERE regexp_replace(lower(COALESCE(e.elem->>'numero', '')), '[^a-z0-9]', '', 'g') LIKE ${patronRef}::text
           OR e.elem->>'cliente' ILIKE ${patronCliente}
           OR lower(trim(e.elem->>'numero')) = ANY(${exactas}::text[])
        ORDER BY cc.fecha_cuadre DESC, cc.id DESC
        LIMIT ${tope}
      `,
      // 3. Cobros de fiados (en ruta, en el cuadre o desde la pantalla de Fiados)
      sql`
        SELECT to_jsonb(af) AS fila, COALESCE(f.cliente, p.cliente) AS cliente, u.nombre AS registrado_nombre
        FROM abonos_fiados af
        LEFT JOIN fiados f ON af.origen_tabla = 'fiados' AND f.id::text = af.pedido_id::text
        LEFT JOIN pedidos p ON af.origen_tabla = 'pedidos' AND p.id::text = af.pedido_id::text
        LEFT JOIN usuarios u ON u.id::text = af.registrado_por::text
        WHERE (COALESCE(af.monto_nequi, 0) > 0 OR COALESCE(af.metodo_pago, 'efectivo') <> 'efectivo')
          AND (regexp_replace(lower(COALESCE(af.referencia_pago, '')), '[^a-z0-9]', '', 'g') LIKE ${patronRef}::text
               OR COALESCE(f.cliente, p.cliente) ILIKE ${patronCliente}
               OR lower(trim(af.referencia_pago)) = ANY(${exactas}::text[]))
        ORDER BY af.fecha_abono DESC
        LIMIT ${tope}
      `,
      // 4. Cuadre Administrativo
      sql`
        SELECT to_jsonb(pa) AS fila, u.nombre AS registrado_nombre
        FROM pagos_anticipados pa
        LEFT JOIN usuarios u ON u.id::text = pa.registrado_por::text
        WHERE COALESCE(pa.medio_pago, '') NOT ILIKE 'efectivo'
          AND (regexp_replace(lower(COALESCE(pa.referencia, '')), '[^a-z0-9]', '', 'g') LIKE ${patronRef}::text
               OR pa.cliente ILIKE ${patronCliente}
               OR lower(trim(pa.referencia)) = ANY(${exactas}::text[]))
        ORDER BY pa.fecha_pago DESC NULLS LAST
        LIMIT ${tope}
      `,
    ]) as Promise<any[][]>

    // 1) Qué coincide con lo escrito. 2) Todas las anotaciones de esas referencias, aunque en
    // alguna no esté el nombre buscado: así cada pago se arma completo.
    const coincidencias = await consultar(patronRef, patronCliente, [], TOPE)
    const hayMas = coincidencias.some((l) => l.length === TOPE)
    const encontradas = anotaciones(coincidencias)
    const exactas = [...new Set(encontradas.filter((a) => tieneNumeros(a.referencia)).map((a) => clave(a.referencia)))]
    const completas = exactas.length ? anotaciones(await consultar(null, null, exactas, 1000)) : []

    const resultados = armarPagos([...completas, ...encontradas.filter((a) => !tieneNumeros(a.referencia))])

    return NextResponse.json({ resultados, hayMas })
  } catch (error) {
    return handleDBError(error, 'PAGOS_DIGITALES_BUSCAR')
  }
}
