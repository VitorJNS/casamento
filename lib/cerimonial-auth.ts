import { redirect } from "next/navigation";

import {
  clearStaffSession,
  createStaffSession,
  isStaffAuthenticated,
  validateStaffPassword,
} from "@/lib/staff-auth";

// Sessao da area da cerimonial. A logica (assinatura, expiracao, revogacao) fica em lib/staff-auth.ts.

export function validateCerimonialPassword(password: string) {
  return validateStaffPassword("cerimonial", password);
}

export async function createCerimonialSession() {
  await createStaffSession("cerimonial");
}

export async function clearCerimonialSession() {
  await clearStaffSession("cerimonial");
}

export async function isCerimonialAuthenticated() {
  return isStaffAuthenticated("cerimonial");
}

export async function requireCerimonialAuth() {
  const authenticated = await isCerimonialAuthenticated();

  if (!authenticated) {
    redirect("/cerimonial");
  }
}
