import { NextResponse } from "next/server";

import { clearCerimonialSession } from "@/lib/cerimonial-auth";

export const runtime = "nodejs";
export const preferredRegion = "gru1";

export async function POST() {
  try {
    await clearCerimonialSession();
  } catch (error) {
    // O cookie ja foi removido; so a revogacao no servidor falhou (a sessao ainda expira sozinha).
    console.error("Nao foi possivel revogar a sessao no logout (cerimonial).", error);
  }
  return NextResponse.json({ success: true });
}
