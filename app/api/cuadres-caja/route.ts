import { NextResponse } from 'next/server'
import { getSession } from '@/lib/session'
import { getDB } from '@/lib/db'
import { handleDBError } from '@/lib/db-helpers'
import { buscarReferenciasUsadas, esComprobante, referenciasRepetidasDentroDelCuadre } from '@/lib/validar-referencia'
import { efectivoPagosAdministrativosDelCuadre, OBSERVACION_PAGO_ADMINISTRATIVO } from '@/lib/comision-cuadre'
import { OBSERVACION_PAGO_ADMINISTRATIVO_DIRECTO } from '@/lib/pago-administrativo'
import { apartarPlanillas, AVISO_CUADRE_EN_CURSO } from '@/lib/candado-cuadre'

export async function POST(request: Request) {
  const sql = getDB()
  let liberarPlanillas: (() => Promise<void>) | null = null

  try {
    const session = await getSession()
    if (!session?.user) {
      return NextResponse.json({ error: 'No autenticado' }, { status: 401 })
    }

    const body = await request.json()

    const {
      entregador,
      planillaIds: planillaIdsDirectos,
      fechaDesde,
      fechaHasta,
      rutasFiltro,
      efectivoRecibido,
      billetes,
      monedas,
      consignaciones: consignacionesArray,
      nequiRecibido,
      tieneConsignacion,
      numeroConsignacion,
      banco,
      montoConsignacion,
      observaciones,
      descuento,
      motivoDescuento,
      varios,
      motivoVarios,
      cobrosVinculados,
      totalEsperado: totalEsperadoFrontend,
      fiado: fiadoFrontend,
      devoluciones: devolucionesFrontend,
      agotados: agotadosFrontend,
      repasos: repasosFrontend,
      erroresFacturacion: erroresFrontend,
    } = body

    if (!entregador) {
      return NextResponse.json({ error: 'entregador es requerido' }, { status: 400 })
    }

    if (!planillaIdsDirectos?.length && (!fechaDesde || !fechaHasta)) {
      return NextResponse.json(
        { error: 'Se requiere planillaIds o fechaDesde + fechaHasta' },
        { status: 400 }
      )
    }

    // ─── 1. OBTENER PLANILLAS ─────────────────────────────────────────────────
    let planillas: any[]

    if (planillaIdsDirectos?.length) {
      planillas = await sql`
        SELECT id, tipo_ruta, fecha, total_cargue, total_entregado,
               total_fiado, total_devolucion, total_repaso, total_agotados
        FROM planillas
        WHERE id = ANY(${planillaIdsDirectos})
      `
    } else {
      planillas = await sql`
        SELECT id, tipo_ruta, fecha, total_cargue, total_entregado,
               total_fiado, total_devolucion, total_repaso, total_agotados
        FROM planillas
        WHERE entregador = ${entregador}
          AND fecha BETWEEN ${fechaDesde}::date AND ${fechaHasta}::date
          AND cuadrado_en_caja = false
          AND estado = 'en_ruta'
          ${rutasFiltro?.length ? sql`AND tipo_ruta = ANY(${rutasFiltro})` : sql``}
        ORDER BY fecha ASC, tipo_ruta ASC
      `
    }

    if (planillas.length === 0) {
      return NextResponse.json({ error: 'No hay planillas para cuadrar' }, { status: 404 })
    }

    const planillaIds = planillas.map((p: any) => p.id)

    // Antes de revisar nada: si otro envío de estas rutas está guardando, este no sigue
    liberarPlanillas = await apartarPlanillas(planillaIds)
    if (!liberarPlanillas) {
      return NextResponse.json({ error: AVISO_CUADRE_EN_CURSO }, { status: 409 })
    }

    // ─── 2. VERIFICAR QUE NO ESTÉN YA CUADRADAS ──────────────────────────────
    const yaCuadradas = await sql`
      SELECT id FROM cuadres_caja
      WHERE planillas_ids && ${planillaIds}::text[]
      LIMIT 1
    `
    if (yaCuadradas.length > 0) {
      return NextResponse.json(
        { error: 'Una o más planillas ya fueron cuadradas anteriormente' },
        { status: 409 }
      )
    }

    // ─── 3. CALCULAR TOTALES ──────────────────────────────────────────────────
    const totalCargue = planillas.reduce((s: number, p: any) => s + Number(p.total_cargue || 0), 0)

    const totalFiadosNuevos = Number(fiadoFrontend) || 0

    const totalDevoluciones = (body.devoluciones !== undefined && body.devoluciones !== null)
      ? Number(body.devoluciones) || 0
      : planillas.reduce((s: number, p: any) => s + Number(p.total_devolucion || 0), 0)

    const totalRepasos = (body.repasos !== undefined && body.repasos !== null)
      ? Number(body.repasos) || 0
      : planillas.reduce((s: number, p: any) => s + Number(p.total_repaso || 0), 0)

    const totalAgotados = (body.agotados !== undefined && body.agotados !== null)
      ? Number(body.agotados) || 0
      : planillas.reduce((s: number, p: any) => s + Number(p.total_agotados || 0), 0)

    const totalDescuentos = Number(descuento) || 0
    const totalVarios     = Number(varios) || 0

    const totalEntregado = totalCargue - totalFiadosNuevos - totalDevoluciones - totalRepasos - totalAgotados

    // ─── 4. CALCULAR COBROS VINCULADOS ────────────────────────────────────────
    // Los pagos administrativos ya no se confirman en el cuadre de caja (se confirman en
    // Cuadre Administrativo). Si llega uno de un borrador viejo, se ignora: aplicarlo aquí
    // bajaría el fiado dos veces.
    const cobros = (cobrosVinculados || []).filter((c: any) => !c.esPagoAnticipado)
    // El efectivo de un pago administrativo (pago anticipado en efectivo) NO cuenta aquí: ya
    // entró por administración y el entregador nunca lo manipuló, así que no suma al esperado
    // ni a los cobros en efectivo del cuadre. Igual baja el fiado y deja su abono (más abajo).
    const cobrosEfectivo = cobros
      .filter((c: any) => !c.esPagoAnticipado)
      .reduce((s: number, c: any) => s + (Number(c.montoEfectivo) || 0), 0)
    const cobrosNequi    = cobros.reduce((s: number, c: any) => s + (Number(c.montoNequi) || 0), 0)
    const totalCobros    = cobrosEfectivo + cobrosNequi

    // ─── 5. FÓRMULA DE CUADRE ─────────────────────────────────────────────────
    const efectivoEsperado = Math.round((totalEntregado - totalDescuentos - totalVarios + cobrosEfectivo) * 100) / 100
    const nequiEsperado    = cobrosNequi

    const billetesVal         = Number(billetes) || 0
    const monedasVal          = Number(monedas) || 0
    const consignadoVal       = consignacionesArray?.length
      ? consignacionesArray.reduce((s: number, c: any) => s + Number(c.monto || 0), 0)
      : Number(montoConsignacion) || 0
    const nequiReal           = Number(nequiRecibido) || 0
    // Solo se suma cobrosNequi (la parte electrónica de los cobros CxC) — la parte en
    // efectivo (cobrosEfectivo) ya queda contada dentro de billetesVal/monedasVal, porque
    // el entregador la trae físicamente mezclada con la plata de la ruta.
    const totalFisicoRecibido = billetesVal + monedasVal + consignadoVal + nequiReal + cobrosNequi || Number(efectivoRecibido) || 0

    const totalEsperado = totalEsperadoFrontend !== undefined
      ? Number(totalEsperadoFrontend)
      : totalCargue - (Number(fiadoFrontend)||0) - (Number(devolucionesFrontend)||0) - (Number(agotadosFrontend)||0) - (Number(repasosFrontend)||0) - (Number(erroresFrontend)||0) - (Number(descuento)||0) - totalVarios + cobrosEfectivo + cobrosNequi

    const totalRecibido = totalFisicoRecibido
    const diferencia    = Math.round((totalRecibido - totalEsperado) * 100) / 100
    const estado        = diferencia === 0 ? 'cuadrado' : 'con_diferencia'
    const tipoCuadre    = planillaIds.length === 1 ? 'individual' : 'agrupado'

    // ─── 5b. ANTIFRAUDE: ninguna referencia (consignación o cobro CxC) puede repetirse,
    // ni contra otra fuente del sistema ni entre sí dentro de este mismo cuadre. Esta es
    // la validación real y bloqueante — la que corre en el navegador mientras caja escribe
    // es solo un aviso, no protege nada si alguien la evade.
    //
    // Misma lógica (cliente-consciente) que /api/caja/recibir-efectivo — cuadre es
    // cuadre, individual o agrupado no deberían comportarse distinto — por eso vive en
    // lib/validar-referencia.ts en vez de reimplementarse en cada endpoint.
    //
    // Solo se revisa lo que es un comprobante (tiene al menos un número). Un pago
    // administrativo en efectivo no tiene comprobante y la pantalla le ponía como
    // referencia la palabra "Efectivo": todos chocaban entre sí y con los abonos de
    // pagos administrativos ya confirmados, y el cierre se bloqueaba por un
    // "duplicado" que no aparecía en ninguna línea.
    const entradasDelCuadre: { numero: string; cliente: string; tipo: string }[] = [
      ...(consignacionesArray || []).map((c: any) => ({ numero: c.numero, cliente: c.cliente, tipo: 'consignación' })),
      ...cobros.map((c: any) => ({
        numero: c.referencia,
        cliente: c.cliente,
        tipo: c.esPagoAnticipado ? 'pago administrativo' : c.yaRegistrado ? 'cobro registrado en ruta' : 'cobro',
      })),
    ].filter((e) => esComprobante(e.numero))
    const numerosDelCuadre = entradasDelCuadre
      .map((e: any) => String(e.numero || '').trim())
      .filter((n: string) => n.length > 0)
    const repetidosEnEsteCuadre = referenciasRepetidasDentroDelCuadre(entradasDelCuadre)

    const idsConsignacionPropia = (consignacionesArray || [])
      .map((c: any) => c.origenConsignacionId)
      .filter((id: any) => id)
    const idsAbonoPropio = cobros
      .map((c: any) => c.abonoId)
      .filter((id: any) => id)

    // Si un intento anterior de este mismo cuadre se cayó a la mitad (el BEGIN/COMMIT
    // de abajo no es una transacción real), sus abonos quedaron guardados sin cuadre.
    // Al reintentar, el cobro se encontraba a sí mismo y se bloqueaba como duplicado,
    // aunque más abajo ese mismo abono se reutiliza (duplicado coherente). Se excluye
    // con el mismo criterio: misma deuda, mismos montos, misma referencia, sin cuadre.
    for (const c of cobros) {
      if (c.yaRegistrado || c.abonoId) continue
      const ref = String(c.referencia || '').trim()
      const deuda = c.esPagoAnticipado ? c.pagoAnticipadoFiadoId : c.id
      if (!esComprobante(ref) || !deuda) continue
      const coherentes = (await sql`
        SELECT id FROM abonos_fiados
        WHERE pedido_id = ${String(deuda)}
          AND monto_abono = ${Number(c.montoEfectivo) || 0}
          AND monto_nequi = ${Number(c.montoNequi) || 0}
          AND LOWER(referencia_pago) = LOWER(${ref})
          AND planilla_cobro_id IS NULL
          AND COALESCE(observaciones, '') <> ${OBSERVACION_PAGO_ADMINISTRATIVO_DIRECTO}
      `) as any[]
      idsAbonoPropio.push(...coherentes.map((a: any) => a.id))
    }
    const idsPagoAnticipadoPropio = cobros
      .filter((c: any) => c.esPagoAnticipado)
      .map((c: any) => c.pagoAnticipadoId)
      .filter((id: any) => id)

    const yaUsadasEnBD = await buscarReferenciasUsadas(numerosDelCuadre, {
      excluirConsignacionPedidoIds: idsConsignacionPropia,
      excluirAbonoFiadoIds: idsAbonoPropio,
      excluirPagoAnticipadoIds: idsPagoAnticipadoPropio,
    })

    if (repetidosEnEsteCuadre.size > 0 || yaUsadasEnBD.length > 0) {
      // Se dice en qué línea de ESTE cuadre está cada referencia, para que caja la
      // encuentre en pantalla (antes solo llegaba el número, sin decir dónde estaba).
      const describir = (numero: string, motivo: string) => {
        const lineas = entradasDelCuadre
          .filter((e) => String(e.numero || '').trim().toLowerCase() === numero)
          .map((e) => `${e.tipo}${e.cliente ? ` de ${e.cliente}` : ''}`)
        return `${numero} (${motivo}; en este cuadre: ${lineas.join(' y ') || 'sin línea'})`
      }
      const detalle = [
        ...Array.from(repetidosEnEsteCuadre).map((n) => describir(n, 'repetida para clientes distintos')),
        ...yaUsadasEnBD
          .filter((n) => !repetidosEnEsteCuadre.has(n))
          .map((n) => describir(n, 'ya registrada antes en el sistema')),
      ]
      return NextResponse.json(
        { error: `Referencia(s) duplicada(s): ${detalle.join(' · ')}. Corrija antes de confirmar el cuadre.` },
        { status: 409 }
      )
    }

    // ─── 6. TRANSACCIÓN: TODO O NADA ─────────────────────────────────────────
    await sql`BEGIN`

    try {
      // 6a. Guardar fiados nuevos — leer desde novedades_pedido (fuente de verdad real)
      const pedidosFiados = await sql`
        SELECT
          p.id, p.cliente, p.direccion, p.telefono,
          n.monto_novedad AS saldo_pendiente,
          COALESCE(n.monto_pagado, 0) AS monto_pagado,
          (n.monto_novedad + COALESCE(n.monto_pagado,0)) AS total,
          p.observaciones, pl.fecha, pl.entregador, pl.tipo_ruta,
          n.id AS novedad_id
        FROM novedades_pedido n
        JOIN pedidos p ON n.pedido_id = p.id
        JOIN planillas pl ON p.planilla_id = pl.id
        WHERE n.tipo_novedad = 'fiado_parcial'
          AND NOT EXISTS (
            SELECT 1 FROM fiados f WHERE f.pedido_id = p.id
          )
      `
      for (const pedido of pedidosFiados) {
        const saldo = Math.max(0, Number(pedido.saldo_pendiente))
        await sql`
          INSERT INTO fiados (
            pedido_id, cliente, direccion, telefono,
            monto_total, monto_pagado, saldo_pendiente,
            fecha_fiado, entregador, ruta, estado, observaciones
          ) VALUES (
            ${pedido.id}, ${pedido.cliente}, ${pedido.direccion || null},
            ${pedido.telefono || null}, ${Number(pedido.total)},
            ${Number(pedido.monto_pagado)}, ${saldo},
            ${pedido.fecha}, ${pedido.entregador}, ${pedido.tipo_ruta},
            ${saldo > 0 ? 'pendiente' : 'pagado_completo'},
            ${pedido.observaciones || null}
          )
          ON CONFLICT DO NOTHING
        `
        await sql`
          UPDATE novedades_pedido SET validado = true WHERE id = ${pedido.novedad_id}
        `
      }

      // 6b. Registrar abonos de cobros CxC
      // ids de abonos creados aquí mismo (no yaRegistrado) — se marcan con
      // planilla_cobro_id = cuadreId más abajo, apenas exista, para que no
      // vuelvan a aparecer como "ya registrado" en un cuadre futuro del mismo
      // entregador el mismo día (mismo riesgo que 6c.3 evita para consignaciones).
      const abonosFrescoIds: number[] = []
      for (const cobro of cobros) {
        const efectivo = Number(cobro.montoEfectivo) || 0
        const nequi    = Number(cobro.montoNequi) || 0
        if (!cobro.id || efectivo + nequi <= 0) continue

        if (cobro.yaRegistrado) continue

        const totalAbono = efectivo + nequi
        // El campo "Fecha" del cobro lo escribe caja a mano — sin este tope, un
        // typo de año (ej. 2028 en vez de 2026) deja el abono con una fecha
        // absurda que además lo saca del rango de búsqueda por CUTOFF/fecha.
        const fechaAbonoDigitada = cobro.fecha ? new Date(`${cobro.fecha}T12:00:00`) : null
        const fechaAbono = fechaAbonoDigitada && !isNaN(fechaAbonoDigitada.getTime()) && fechaAbonoDigitada.getTime() <= Date.now()
          ? fechaAbonoDigitada
          : new Date()

        // ── Pago anticipado ya identificado — se confirma aquí dentro del cuadre ──
        if (cobro.esPagoAnticipado) {
          if (!cobro.pagoAnticipadoId || !cobro.pagoAnticipadoFiadoId) continue

          if (cobro.pagoAnticipadoTipo === 'pedido_asesor') {
            // Pedido de asesor: solo se marca entregado, NO se crea abono
            await sql`
              UPDATE pedidos SET
                estado     = 'entregado',
                updated_at = NOW()
              WHERE id = ${String(cobro.pagoAnticipadoFiadoId)}
            `
          } else {
            // Fiado: mismo tratamiento que un cobro CxC normal sobre 'fiados'
            const fiadoIdPA = Number(cobro.pagoAnticipadoFiadoId)

            // ✅ Mismo criterio de duplicado coherente que en un cobro CxC normal —
            // ver comentario en la rama esFiadoNumerico más abajo.
            const [abonoCoherentePA] = await sql`
              SELECT id, planilla_cobro_id FROM abonos_fiados
              WHERE pedido_id = ${String(fiadoIdPA)}
                AND monto_abono = ${efectivo}
                AND monto_nequi = ${nequi}
                AND planilla_cobro_id IS NULL
              ORDER BY created_at ASC
              LIMIT 1
            `
            if (abonoCoherentePA) {
              abonosFrescoIds.push(abonoCoherentePA.id)
              await sql`
                UPDATE pagos_anticipados SET
                  estado        = 'vinculado',
                  vinculado_en  = NOW(),
                  vinculado_por = ${session.user.nombre}
                WHERE id = ${Number(cobro.pagoAnticipadoId)}
              `
              continue
            }

            const [fiadoPA] = await sql`
              SELECT id, monto_pagado, saldo_pendiente
              FROM fiados
              WHERE id = ${fiadoIdPA}
                AND (eliminado IS NULL OR eliminado = false)
                AND estado IN ('pendiente', 'abono_parcial')
            `
            if (!fiadoPA) continue

            const saldoActualPA      = Number(fiadoPA.saldo_pendiente)
            const nuevoMontoPagadoPA = Number(fiadoPA.monto_pagado) + totalAbono
            const nuevoSaldoPA       = (saldoActualPA - totalAbono) < 1 ? 0 : Math.round((saldoActualPA - totalAbono) * 100) / 100 // menos de $1 = redondeo de centavos, no una deuda viva
            const pagoCompletoPA     = nuevoSaldoPA <= 0

            await sql`
              UPDATE fiados SET
                monto_pagado    = ${nuevoMontoPagadoPA},
                saldo_pendiente = ${nuevoSaldoPA},
                estado          = ${pagoCompletoPA ? 'pagado_completo' : 'abono_parcial'},
                updated_at      = NOW()
              WHERE id = ${fiadoIdPA}
            `

            // ⚠️ A diferencia de un cobro CxC normal, este abono nace ya "confirmado
            // dentro de un cuadre" — por eso captura el id (RETURNING) y lo suma a
            // abonosFrescoIds igual que cualquier otro cobro nuevo. Sin esto quedaba
            // con planilla_cobro_id NULL para siempre: aparecía como vinculado en
            // pagos_anticipados pero nunca se marcaba como cuadrado, y reaparecía en
            // cada cuadre futuro del mismo entregador (bug confirmado en 12 pagos
            // anticipados de producción, todos con este mismo patrón).
            const [abonoFrescoPA] = await sql`
              INSERT INTO abonos_fiados (
                pedido_id, monto_abono, monto_nequi, metodo_pago,
                referencia_pago, fecha_abono, observaciones,
                entregador_cobro, origen_tabla, created_at
              ) VALUES (
                ${String(fiadoIdPA)},
                ${efectivo},
                ${nequi},
                ${nequi > 0 && efectivo > 0 ? 'mixto' : nequi > 0 ? 'nequi' : 'efectivo'},
                ${cobro.referencia?.trim() || null},
                NOW(),
                ${OBSERVACION_PAGO_ADMINISTRATIVO},
                ${entregador},
                'fiados',
                NOW()
              )
              RETURNING id
            `
            abonosFrescoIds.push(abonoFrescoPA.id)
          }

          await sql`
            UPDATE pagos_anticipados SET
              estado        = 'vinculado',
              vinculado_en  = NOW(),
              vinculado_por = ${session.user.nombre}
            WHERE id = ${Number(cobro.pagoAnticipadoId)}
          `

          continue
        }

        const esFiadoNumerico = /^\d+$/.test(String(cobro.id))

        if (esFiadoNumerico) {
          const fiadoId = Number(cobro.id)

          // ✅ Duplicado coherente: si ya existe un abono con esta misma deuda y este
          // mismo monto que TODAVÍA no se concilió en ningún cuadre, es el mismo pago
          // volviendo a pasar por el sistema (lo puso el entregador en ruta y ahora lo
          // abre caja, o el mismo cuadre lo procesó dos veces) — no un segundo pago
          // real. Se reutiliza y se vincula en vez de insertar de nuevo. Una vez que
          // el primero ya quedó conciliado (planilla_cobro_id no nulo), un monto igual
          // más adelante sí puede ser un pago legítimo distinto y no se bloquea.
          const [abonoCoherente] = await sql`
            SELECT id, planilla_cobro_id FROM abonos_fiados
            WHERE pedido_id = ${String(fiadoId)}
              AND monto_abono = ${efectivo}
              AND monto_nequi = ${nequi}
              AND planilla_cobro_id IS NULL
              AND COALESCE(observaciones, '') <> ${OBSERVACION_PAGO_ADMINISTRATIVO_DIRECTO}
            ORDER BY created_at ASC
            LIMIT 1
          `
          if (abonoCoherente) {
            abonosFrescoIds.push(abonoCoherente.id)
            continue
          }

          const [fiado] = await sql`
            SELECT id, monto_total, monto_pagado, saldo_pendiente, estado
            FROM fiados
            WHERE id = ${fiadoId}
              AND (eliminado IS NULL OR eliminado = false)
              AND estado IN ('pendiente', 'abono_parcial')
          `
          if (!fiado) continue

          const saldoActual      = Number(fiado.saldo_pendiente)
          const nuevoMontoPagado = Number(fiado.monto_pagado) + totalAbono
          const nuevoSaldo       = (saldoActual - totalAbono) < 1 ? 0 : Math.round((saldoActual - totalAbono) * 100) / 100 // menos de $1 = redondeo de centavos, no una deuda viva
          const pagoCompleto     = nuevoSaldo <= 0

          await sql`
            UPDATE fiados SET
              monto_pagado    = ${nuevoMontoPagado},
              saldo_pendiente = ${nuevoSaldo},
              estado          = ${pagoCompleto ? 'pagado_completo' : 'abono_parcial'},
              updated_at      = NOW()
            WHERE id = ${fiadoId}
          `

          // La referencia ya se validó contra fraude/duplicados en el paso 5b, para
          // todo el lote, antes de abrir esta transacción.
          const refAbono = cobro.referencia?.trim() || null

          const [abonoFresco] = await sql`
            INSERT INTO abonos_fiados (
              pedido_id, monto_abono, monto_nequi, metodo_pago,
              referencia_pago, fecha_abono, observaciones,
              entregador_cobro, origen_tabla, created_at,
              medio_pago_detalle, numero_factura
            ) VALUES (
              ${String(fiadoId)},
              ${efectivo},
              ${nequi},
              ${nequi > 0 && efectivo > 0 ? 'mixto' : nequi > 0 ? 'nequi' : 'efectivo'},
              ${refAbono},
              ${fechaAbono},
              ${'Cobro registrado en cuadre de caja'},
              ${entregador},
              'fiados',
              NOW(),
              ${cobro.medioPagoDetalle || null},
              ${cobro.numeroFactura || null}
            )
            RETURNING id
          `
          abonosFrescoIds.push(abonoFresco.id)
        } else {
          const pedidoId = String(cobro.id)

          // ✅ Mismo criterio de duplicado coherente que en la rama de fiados —
          // ver comentario arriba.
          const [abonoCoherentePedido] = await sql`
            SELECT id, planilla_cobro_id FROM abonos_fiados
            WHERE pedido_id = ${pedidoId}
              AND monto_abono = ${efectivo}
              AND monto_nequi = ${nequi}
              AND planilla_cobro_id IS NULL
              AND COALESCE(observaciones, '') <> ${OBSERVACION_PAGO_ADMINISTRATIVO_DIRECTO}
            ORDER BY created_at ASC
            LIMIT 1
          `
          if (abonoCoherentePedido) {
            abonosFrescoIds.push(abonoCoherentePedido.id)
            continue
          }

          const [pedido] = await sql`
            SELECT id, total, monto_pagado, saldo_pendiente, estado
            FROM pedidos
            WHERE id = ${pedidoId}
              AND estado = 'fiado'
          `
          if (!pedido) continue

          const saldoActual      = Number(pedido.saldo_pendiente ?? pedido.total)
          const nuevoMontoPagado = Number(pedido.monto_pagado || 0) + totalAbono
          const nuevoSaldo       = (saldoActual - totalAbono) < 1 ? 0 : Math.round((saldoActual - totalAbono) * 100) / 100 // menos de $1 = redondeo de centavos, no una deuda viva
          const pagoCompleto     = nuevoSaldo <= 0

          await sql`
            UPDATE pedidos SET
              monto_pagado    = ${nuevoMontoPagado},
              saldo_pendiente = ${nuevoSaldo},
              estado          = ${pagoCompleto ? 'pagado' : 'fiado'},
              updated_at      = NOW()
            WHERE id = ${pedidoId}
          `

          // La referencia ya se validó contra fraude/duplicados en el paso 5b.
          const refAbonoPedido = cobro.referencia?.trim() || null

          const [abonoFrescoPedido] = await sql`
            INSERT INTO abonos_fiados (
              pedido_id, monto_abono, monto_nequi, metodo_pago,
              referencia_pago, fecha_abono, observaciones,
              entregador_cobro, origen_tabla, created_at,
              medio_pago_detalle, numero_factura
            ) VALUES (
              ${pedidoId},
              ${efectivo},
              ${nequi},
              ${nequi > 0 && efectivo > 0 ? 'mixto' : nequi > 0 ? 'nequi' : 'efectivo'},
              ${refAbonoPedido},
              ${fechaAbono},
              ${'Cobro registrado en cuadre de caja'},
              ${entregador},
              'pedidos',
              NOW(),
              ${cobro.medioPagoDetalle || null},
              ${cobro.numeroFactura || null}
            )
            RETURNING id
          `
          abonosFrescoIds.push(abonoFrescoPedido.id)
        }
      }

      // 6c. Guardar cuadre
      const [cuadreResult] = await sql`
        INSERT INTO cuadres_caja (
          entregador, fecha_cuadre, fecha_desde, fecha_hasta,
          planillas_ids, rutas_nombres, rutas_cuadre, tipo_cuadre,
          total_cargue, total_esperado, total_efectivo, nequi_recibido,
          billetes, monedas,
          total_consignado, diferencia, estado, observaciones,
          tiene_consignacion, numero_consignacion, banco,
          consignaciones,
          descuento, motivo_descuento,
          varios, motivo_varios,
          agotados, fiado, devoluciones, repasos, errores_facturacion,
          cobros_efectivo, cobros_nequi, total_cobros,
          cuadrado_por
        ) VALUES (
          ${entregador},
          NOW()::date,
          ${planillas[0].fecha},
          ${planillas[planillas.length - 1].fecha},
          ${planillaIds},
          ${planillas.map((p: any) => p.tipo_ruta)},
          ${planillas.map((p: any) => p.tipo_ruta)},
          ${tipoCuadre},
          ${totalCargue},
          ${totalEsperado},
          ${totalFisicoRecibido},
          ${nequiReal},
          ${billetesVal},
          ${monedasVal},
          ${consignadoVal},
          ${diferencia},
          ${estado},
          ${observaciones || null},
          ${(consignacionesArray?.length > 0) || tieneConsignacion || false},
          ${consignacionesArray?.[0]?.numero || numeroConsignacion || null},
          ${consignacionesArray?.[0]?.banco || banco || null},
          ${JSON.stringify(consignacionesArray || [])},
          ${totalDescuentos},
          ${motivoDescuento || null},
          ${totalVarios},
          ${motivoVarios || null},
          ${totalAgotados},
          ${totalFiadosNuevos},
          ${totalDevoluciones},
          ${totalRepasos},
          0,
          ${cobrosEfectivo},
          ${cobrosNequi},
          ${totalCobros},
          null
        )
        RETURNING id
      `

      const cuadreId = cuadreResult.id

      // 6c.1b Marcar con este cuadre los abonos creados recién arriba en 6b
      // (cobros nuevos, no yaRegistrado) — sin esto quedarían con
      // planilla_cobro_id NULL y podrían reaparecer como "ya registrado" en
      // un cuadre futuro del mismo entregador el mismo día.
      if (abonosFrescoIds.length > 0) {
        await sql`
          UPDATE abonos_fiados SET
            planilla_cobro_id = ${cuadreId}
          WHERE id = ANY(${abonosFrescoIds}::int[])
        `
      }

      // 6c.2 Vincular al cuadre los abonos ya registrados (entregador en ruta O Admin)
      // ✅ FIX: vincular por abonoId exacto en vez de adivinar por fecha.
      // El bug anterior (DATE(fecha_abono)=CURRENT_DATE) dejaba huérfano
      // cualquier abono cuyo cuadre se cerrara un día distinto al del abono,
      // y eso causó conteos duplicados cuando se reconciliaba manualmente.
      const cobrosYaRegistrados = cobros.filter((c: any) => c.yaRegistrado && c.id)
      if (cobrosYaRegistrados.length > 0) {
        for (const cobro of cobrosYaRegistrados) {
          if (cobro.abonoId) {
            // Vínculo exacto — preferido, sin ambigüedad
            await sql`
              UPDATE abonos_fiados SET
                planilla_cobro_id = ${cuadreId}
              WHERE id = ${Number(cobro.abonoId)}
                AND planilla_cobro_id IS NULL
            `
          } else {
            // Fallback legado (abonos sin abonoId, flujo antiguo) —
            // se mantiene por compatibilidad pero ya no es la vía principal
            await sql`
              UPDATE abonos_fiados SET
                planilla_cobro_id = ${cuadreId}
              WHERE pedido_id = ${String(Number(cobro.id))}
                AND entregador_cobro = ${entregador}
                AND planilla_cobro_id IS NULL
                AND COALESCE(observaciones, '') <> ${OBSERVACION_PAGO_ADMINISTRATIVO_DIRECTO}
                AND DATE(fecha_abono AT TIME ZONE 'America/Bogota') = CURRENT_DATE
            `
          }
        }
      }

      // 6c.3 Marcar como usadas las consignaciones que el entregador registró en ruta
      // (botón "Transferencia") y que quedaron incluidas en este cuadre — evita que
      // vuelvan a precargarse en un cuadre futuro.
      const origenesConsignacion = (consignacionesArray || [])
        .map((c: any) => c.origenConsignacionId)
        .filter((id: any) => id)
      if (origenesConsignacion.length > 0) {
        await sql`
          UPDATE consignaciones_pedido SET
            cuadre_caja_id = ${cuadreId}
          WHERE id = ANY(${origenesConsignacion}::int[])
            AND cuadre_caja_id IS NULL
        `
      }

      // 6d. Marcar planillas como cuadradas
      await sql`
        UPDATE planillas
        SET cuadrado_en_caja = true,
            cuadre_caja_id   = ${cuadreId},
            fecha_cuadre     = NOW(),
            updated_at       = NOW()
        WHERE id = ANY(${planillaIds})
      `

      // 6e. Comisión
      const [configComision] = await sql`
        SELECT porcentaje_comision FROM comisiones_config
        WHERE entregador = ${entregador} AND activo = true
        LIMIT 1
      `
      if (configComision) {
        const porcentaje       = Number(configComision.porcentaje_comision)
        // Base = Recibido (lo que entregó) + efectivo de pagos administrativos, que no lo
        // trae él pero es cobro suyo. Antes este cuadre usaba lo Entregado (sin cobros),
        // distinto de editar el cuadre, del cuadre individual y de recalcular.
        const efectivoAdministrativo = await efectivoPagosAdministrativosDelCuadre(cuadreId)
        const baseComisionable = Math.round((totalFisicoRecibido + efectivoAdministrativo) * 100) / 100
        const montoComision    = Math.round(baseComisionable * (porcentaje / 100) * 100) / 100
        await sql`
          INSERT INTO comisiones (
            entregador, fecha, planilla_id,
            total_entregas_efectivas, total_devoluciones,
            base_comisionable, porcentaje_aplicado, monto_comision,
            estado, cuadre_agrupado_id
          ) VALUES (
            ${entregador},
            (NOW() AT TIME ZONE 'America/Bogota')::date,
            NULL,
            ${totalEntregado},
            ${totalDevoluciones},
            ${baseComisionable},
            ${porcentaje},
            ${montoComision},
            'pendiente',
            ${cuadreId}
          )
        `
      }

      await sql`COMMIT`

      return NextResponse.json({
        success: true,
        cuadreId,
        tipoCuadre,
        mensaje: `Cuadre registrado correctamente — ${planillaIds.length} planilla(s), ${cobros.filter((c: any) => (Number(c.montoEfectivo)||0) + (Number(c.montoNequi)||0) > 0).length} cobro(s) procesado(s)`,
        resumen: {
          totalCargue, totalEntregado, totalFiadosNuevos,
          totalDevoluciones, totalRepasos, totalAgotados,
          cobrosEfectivo, cobrosNequi, totalCobros,
          efectivoEsperado, nequiEsperado,
          totalFisicoRecibido, nequiReal,
          diferencia, estado,
        },
        planillasCuadradas: planillaIds.length,
        fiadosGuardados:    pedidosFiados.length,
      })

    } catch (txError) {
      await sql`ROLLBACK`
      throw txError
    }

  } catch (error) {
    console.error('[CUADRE CAJA POST] ERROR:', error)
    return handleDBError(error, 'CUADRE CAJA POST')
  } finally {
    await liberarPlanillas?.()
  }
}

export async function GET(request: Request) {
  try {
    const session = await getSession()
    if (!session?.user) {
      return NextResponse.json({ error: 'No autenticado' }, { status: 401 })
    }

    const { searchParams } = new URL(request.url)
    const entregador = searchParams.get('entregador')
    const fechaDesde = searchParams.get('fechaDesde')
    const fechaHasta = searchParams.get('fechaHasta')
    // familia: primera palabra del nombre del entregador. Un mismo entregador aparece con nombres
    // distintos según el grupo de rutas ("Alfonso 72 - 84", "Alfonso 6C-7B-93"…).
    const familia = searchParams.get('familia')?.trim() || ''

    const sql = getDB()

    // Lista de nombres de entregador que tienen cuadres (para el filtro del Historial).
    if (searchParams.get('listar') === 'entregadores') {
      const filas = (await sql`
        SELECT DISTINCT entregador FROM cuadres_caja WHERE entregador IS NOT NULL AND entregador <> '' ORDER BY entregador
      `) as any[]
      return NextResponse.json({ success: true, entregadores: filas.map((f) => f.entregador) })
    }

    const cuadres = await sql`
      SELECT *
      FROM cuadres_caja
      WHERE true
        ${entregador ? sql`AND entregador = ${entregador}` : sql``}
        ${familia ? sql`AND (entregador ILIKE ${familia + ' %'} OR entregador ILIKE ${familia})` : sql``}
        ${fechaDesde ? sql`AND fecha_desde >= ${fechaDesde}::date` : sql``}
        ${fechaHasta ? sql`AND fecha_hasta <= ${fechaHasta}::date` : sql``}
      ORDER BY fecha_cuadre DESC
      LIMIT ${familia ? 400 : 100}
    `

    // Detalle de quién pagó: cada cobro (abono) ligado a estos cuadres con el nombre del
    // cliente, y el cliente de cada consignación cuando quedó vacío en el cuadre pero se
    // conoce por otra fuente (consignación de ruta o pago anticipado). Es solo lectura; si
    // algo falla, el listado sigue funcionando sin el detalle.
    const cobrosPorCuadre = new Map<number, any[]>()
    const clientePorReferencia = new Map<string, string>()
    try {
      const ids = cuadres.map((c: any) => Number(c.id)).filter((n: number) => Number.isFinite(n))
      if (ids.length > 0) {
        const abonos = await sql`
          SELECT af.planilla_cobro_id AS cuadre_id, af.id, af.pedido_id, af.origen_tabla,
                 COALESCE(f.cliente, p.cliente) AS cliente,
                 COALESCE(af.monto_abono, 0) AS monto_efectivo,
                 COALESCE(af.monto_nequi, 0) AS monto_electronico,
                 af.metodo_pago, af.referencia_pago, af.fecha_abono, af.observaciones
          FROM abonos_fiados af
          LEFT JOIN fiados f ON af.origen_tabla = 'fiados' AND f.id::text = af.pedido_id
          LEFT JOIN pedidos p ON af.origen_tabla = 'pedidos' AND p.id = af.pedido_id
          WHERE af.planilla_cobro_id = ANY(${ids}::int[])
          ORDER BY af.planilla_cobro_id, af.id
        `
        for (const a of abonos as any[]) {
          const k = Number(a.cuadre_id)
          if (!cobrosPorCuadre.has(k)) cobrosPorCuadre.set(k, [])
          cobrosPorCuadre.get(k)!.push({
            id: a.id,
            cliente: a.cliente || null,
            metodo: a.metodo_pago || null,
            referencia: a.referencia_pago || null,
            monto_efectivo: Number(a.monto_efectivo) || 0,
            monto_electronico: Number(a.monto_electronico) || 0,
            administrativo: String(a.observaciones || '').startsWith('Cuadre administrativo'),
            fecha: a.fecha_abono || null,
          })
        }

        const refs = Array.from(new Set(
          cuadres.flatMap((c: any) => Array.isArray(c.consignaciones) ? c.consignaciones : [])
            .filter((x: any) => x?.numero && !String(x?.cliente || '').trim())
            .map((x: any) => String(x.numero).toLowerCase())
        ))
        if (refs.length > 0) {
          const fuentes = await sql`
            SELECT LOWER(numero) AS ref, cliente FROM consignaciones_pedido
            WHERE LOWER(numero) = ANY(${refs}::text[]) AND cliente IS NOT NULL AND cliente <> ''
            UNION ALL
            SELECT LOWER(referencia) AS ref, cliente FROM pagos_anticipados
            WHERE LOWER(referencia) = ANY(${refs}::text[]) AND cliente IS NOT NULL AND cliente <> ''
          `
          for (const f of fuentes as any[]) clientePorReferencia.set(String(f.ref), String(f.cliente))
        }
      }
    } catch (e) {
      console.error('[CUADRE CAJA GET] No se pudo armar el detalle de cobros:', e)
    }

    const cuadresConDetalle = cuadres.map((c: any) => ({
      ...c,
      detalle_cobros: cobrosPorCuadre.get(Number(c.id)) || [],
      consignaciones: Array.isArray(c.consignaciones)
        ? c.consignaciones.map((x: any) => ({
            ...x,
            cliente: String(x?.cliente || '').trim() || clientePorReferencia.get(String(x?.numero || '').toLowerCase()) || '',
          }))
        : c.consignaciones,
    }))

    return NextResponse.json({ success: true, cuadres: cuadresConDetalle })

  } catch (error) {
    return handleDBError(error, 'CUADRE CAJA GET')
  }
}
