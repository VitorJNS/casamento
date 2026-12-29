import { NextResponse } from "next/server";
import { z } from "zod";

import {
  clearLoginFailures,
  clearStaffSession,
  createStaffSession,
  getClientIp,
  isLoginBlocked,
  LOGIN_WINDOW_MINUTES,
  recordLoginFailure,
  type StaffRole,
  validateStaffPassword,
} from "@/lib/staff-auth";

const loginSchema = z.object({
  password: z.string().min(1).max(200),
});

const OTHER_ROLE: Record<StaffRole, StaffRole> = { admin: "cerimonial", cerimonial: "admin" };

/** Fluxo de login compartilhado pelas rotas /api/admin/login e /api/cerimonial/login. */
export async function handleStaffLogin(
  request: Request,
  role: StaffRole,
  successBody: Record<string, unknown>,
) {
  try {
    const body = await request.json().catch(() => {
      throw new z.ZodError([{ code: "custom", path: [], message: "JSON invalido.", input: undefined }]);
    });
    const payload = loginSchema.parse(body);
    const ip = getClientIp(request);

    if (await isLoginBlocked(role, ip)) {
      return NextResponse.json(
        {
          error: {
            code: "TOO_MANY_ATTEMPTS",
            message: `Muitas tentativas de login. Aguarde ${LOGIN_WINDOW_MINUTES} minutos e tente novamente.`,
          },
        },
        { status: 429, headers: { "Retry-After": String(LOGIN_WINDOW_MINUTES * 60) } },
      );
    }

    if (!validateStaffPassword(role, payload.password)) {
      await recordLoginFailure(role, ip);
      return NextResponse.json(
        { error: { code: "INVALID_CREDENTIALS", message: "Senha invalida." } },
        { status: 401 },
      );
    }

    await clearLoginFailures(role, ip);
    // Logar num papel encerra a sessao do outro neste navegador.
    await clearStaffSession(OTHER_ROLE[role]);
    await createStaffSession(role);

    return NextResponse.json(successBody);
  } catch (error) {
    if (error instanceof z.ZodError) {
      return NextResponse.json(
        { error: { code: "INVALID_REQUEST", message: "Informe a senha.", details: error.flatten() } },
        { status: 400 },
      );
    }

    console.error(`Falha no login (${role}).`, error);
    return NextResponse.json(
      { error: { code: `${role.toUpperCase()}_LOGIN_FAILED`, message: "Nao foi possivel realizar o login." } },
      { status: 500 },
    );
  }
}
