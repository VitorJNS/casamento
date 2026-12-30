import { redirect } from "next/navigation";

import {
  clearStaffSession,
  createStaffSession,
  isStaffAuthenticated,
  validateStaffPassword,
} from "@/lib/staff-auth";

// Sessao da area dos noivos. A logica (assinatura, expiracao, revogacao) fica em lib/staff-auth.ts.

export function validateAdminPassword(password: string) {
  return validateStaffPassword("admin", password);
}

export async function createAdminSession() {
  await createStaffSession("admin");
}

export async function clearAdminSession() {
  await clearStaffSession("admin");
}

export async function isAdminAuthenticated() {
  return isStaffAuthenticated("admin");
}

export async function requireAdminAuth() {
  const authenticated = await isAdminAuthenticated();

  if (!authenticated) {
    redirect("/admin");
  }
}
