"use client"

import { useEffect, useState } from "react"
import { Card } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Search } from "lucide-react"
import { formatCOP } from "@/lib/format-utils"

interface PagoEncontrado {
  referencia: string
  banco: string
  monto: number
  cliente: string
  fecha: string
  entregador: string
  pasos: string[]
  alerta: string
}

const fechaCorta = (f: string) => (f ? f.split("-").reverse().join("/") : "-")

export function BuscarPagosView() {
  const [texto, setTexto] = useState("")
  const [resultados, setResultados] = useState<PagoEncontrado[]>([])
  const [hayMas, setHayMas] = useState(false)
  const [buscando, setBuscando] = useState(false)
  const [error, setError] = useState("")
  const consulta = texto.trim()

  // Busca sola mientras se escribe: espera un momento a que se deje de teclear y descarta
  // las respuestas de lo que ya se cambió.
  useEffect(() => {
    setError("")
    if (consulta.length < 3) {
      setResultados([])
      setHayMas(false)
      setBuscando(false)
      return
    }
    setBuscando(true)
    const control = new AbortController()
    const espera = setTimeout(async () => {
      try {
        const res = await fetch(`/api/pagos-digitales/buscar?q=${encodeURIComponent(consulta)}`, { signal: control.signal })
        const data = await res.json()
        if (!res.ok) throw new Error(data.error || "No se pudo buscar")
        setResultados(data.resultados || [])
        setHayMas(!!data.hayMas)
        setBuscando(false)
      } catch (err) {
        if (control.signal.aborted) return
        setResultados([])
        setError((err as Error).message)
        setBuscando(false)
      }
    }, 300)
    return () => {
      clearTimeout(espera)
      control.abort()
    }
  }, [consulta])

  return (
    <Card className="p-4 md:p-6 space-y-4">
      <div>
        <h2 className="text-lg font-bold">Buscar pagos digitales</h2>
        <p className="text-sm text-muted-foreground">Nequi, Bancolombia o cualquier banco. Solo consulta: no cambia nada.</p>
      </div>

      <div className="relative">
        <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
        <Input
          autoFocus
          className="pl-9"
          placeholder="Escriba la referencia (completa o una parte) o el nombre del cliente"
          value={texto}
          onChange={(e) => setTexto(e.target.value)}
        />
      </div>

      {error ? (
        <p className="text-sm text-red-600">{error}</p>
      ) : consulta.length < 3 ? (
        <p className="text-sm text-muted-foreground">Escriba al menos 3 letras o números.</p>
      ) : buscando ? (
        <p className="text-sm text-muted-foreground">Buscando...</p>
      ) : resultados.length === 0 ? (
        <p className="text-sm text-muted-foreground">No hay ningún pago digital con &quot;{consulta}&quot;.</p>
      ) : (
        <>
          <p className="text-sm text-muted-foreground">
            {resultados.length} {resultados.length === 1 ? "resultado" : "resultados"}. Cada pago sale una sola vez; en rojo, los
            que están anotados dos veces y hay que revisar.
            {hayMas && " Hay más resultados: escriba más para afinar."}
          </p>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b text-left">
                  <th className="py-2 pr-3">Referencia</th>
                  <th className="py-2 pr-3">Banco</th>
                  <th className="py-2 pr-3 text-right">Valor</th>
                  <th className="py-2 pr-3">Cliente</th>
                  <th className="py-2 pr-3">Fecha</th>
                  <th className="py-2 pr-3">Entregador</th>
                  <th className="py-2">Qué pasó con el pago</th>
                </tr>
              </thead>
              <tbody>
                {resultados.map((r, i) => (
                  <tr key={i} className={`border-b align-top ${r.alerta ? "bg-red-50 text-red-800" : "hover:bg-muted/50"}`}>
                    <td className="py-2 pr-3 font-mono text-xs">{r.referencia || "Sin referencia"}</td>
                    <td className="py-2 pr-3">{r.banco || "-"}</td>
                    <td className="py-2 pr-3 text-right font-semibold whitespace-nowrap">{formatCOP(r.monto)}</td>
                    <td className="py-2 pr-3">{r.cliente || "-"}</td>
                    <td className="py-2 pr-3 whitespace-nowrap">{fechaCorta(r.fecha)}</td>
                    <td className="py-2 pr-3">{r.entregador || "-"}</td>
                    <td className="py-2">
                      {r.alerta && <p className="font-semibold">⚠ {r.alerta}: revisar</p>}
                      {r.pasos.map((paso, j) => (
                        <p key={j}>{paso}</p>
                      ))}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </Card>
  )
}
