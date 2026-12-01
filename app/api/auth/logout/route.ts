import { cookies } from "next/headers"
import { NextResponse } from "next/server"
import { deleteSession } from "@/lib/session"

// Cierra la sesión: borra la sesión en la base y la cookie. Los botones "Salir" de cada rol llaman aquí
// (POST /api/auth/logout). Si algo falla igual se responde bien: el usuario ya quiere salir.
export async function POST() {
  try {
    await deleteSession()
  } catch (error) {
    console.error("[LOGOUT] Error cerrando la sesión:", error)
    // Si la base falló, al menos se borra la cookie de este navegador.
    try {
      ;(await cookies()).delete("session_token")
    } catch {}
  }
  return NextResponse.json({ success: true })
}
