import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";

import { cookies } from "next/headers";

import { getPrisma, withPrismaRetry } from "@/lib/prisma";

/**
 * Sessao das areas logadas (noivos = "admin", cerimonial = "cerimonial").
 *
 * Continua sendo uma senha compartilhada por papel, mas cada login gera uma sessao
 * propria: o cookie carrega um id aleatorio e a data de expiracao, assinados com HMAC.
 * O logout grava o id em `staff_session_revocations`, entao um cookie copiado deixa
 * de valer imediatamente; e a sessao expira sozinha depois de SESSION_TTL_MS.
 *
 * As tabelas desta lib sao gerenciadas em tempo de execucao (como rsvp_confirmations),
 * fora do schema do Prisma. Sao criadas sempre (independente de
 * ENABLE_RUNTIME_DB_SETUP), porque o login depende delas.
 */

export type StaffRole = "admin" | "cerimonial";

const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const TOKEN_VERSION = "v1";

export const LOGIN_MAX_FAILURES = 10;
export const LOGIN_WINDOW_MINUTES = 15;

const ROLE_CONFIG: Record<StaffRole, { cookie: string; passwordEnv: string; secretEnv: string }> = {
  admin: {
    cookie: "casamento_admin_session",
    passwordEnv: "ADMIN_PASSWORD",
    secretEnv: "ADMIN_SESSION_SECRET",
  },
  cerimonial: {
    cookie: "casamento_cerimonial_session",
    passwordEnv: "CERIMONIAL_PASSWORD",
    secretEnv: "CERIMONIAL_SESSION_SECRET",
  },
};

function getRoleEnv(role: StaffRole) {
  const config = ROLE_CONFIG[role];
  const password = process.env[config.passwordEnv];
  const secret = process.env[config.secretEnv];

  if (!password) throw new Error(`${config.passwordEnv} nao configurada.`);
  if (!secret) throw new Error(`${config.secretEnv} nao configurada.`);

  return { password, secret };
}

function sign(value: string, secret: string) {
  return createHmac("sha256", secret).update(value).digest("hex");
}

function safeEqual(a: string, b: string) {
  // Compara digests de tamanho fixo: nao vaza o tamanho nem o conteudo por tempo.
  const digestA = createHash("sha256").update(a).digest();
  const digestB = createHash("sha256").update(b).digest();
  return timingSafeEqual(digestA, digestB);
}

export function validateStaffPassword(role: StaffRole, password: string) {
  return safeEqual(password.trim(), getRoleEnv(role).password.trim());
}

type SessionToken = { role: StaffRole; sessionId: string; expiresAt: number };

function buildToken(session: SessionToken, secret: string) {
  const payload = `${TOKEN_VERSION}.${session.role}.${session.sessionId}.${session.expiresAt}`;
  return `${payload}.${sign(payload, secret)}`;
}

function parseToken(role: StaffRole, value: string | undefined): SessionToken | null {
  if (!value) return null;
  const parts = value.split(".");
  if (parts.length !== 5) return null;

  const [version, tokenRole, sessionId, expiresAtRaw, signature] = parts;
  if (version !== TOKEN_VERSION || tokenRole !== role || !sessionId) return null;

  const expected = sign(parts.slice(0, 4).join("."), getRoleEnv(role).secret);
  if (!safeEqual(signature, expected)) return null;

  const expiresAt = Number(expiresAtRaw);
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) return null;

  return { role, sessionId, expiresAt };
}

const globalForStaffAuth = globalThis as typeof globalThis & {
  ensureStaffAuthTablesPromise?: Promise<void>;
};

async function ensureStaffAuthTables() {
  if (!globalForStaffAuth.ensureStaffAuthTablesPromise) {
    globalForStaffAuth.ensureStaffAuthTablesPromise = withPrismaRetry(async () => {
      const prisma = getPrisma();
      await prisma.$executeRawUnsafe(`
        CREATE TABLE IF NOT EXISTS staff_session_revocations (
          session_id TEXT PRIMARY KEY,
          role TEXT NOT NULL,
          expires_at TIMESTAMPTZ(3) NOT NULL,
          created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
      `);
      await prisma.$executeRawUnsafe(`
        CREATE TABLE IF NOT EXISTS staff_login_attempts (
          id BIGSERIAL PRIMARY KEY,
          role TEXT NOT NULL,
          ip TEXT NOT NULL,
          attempted_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
      `);
      await prisma.$executeRawUnsafe(`
        CREATE INDEX IF NOT EXISTS idx_staff_login_attempts_lookup
        ON staff_login_attempts (role, ip, attempted_at);
      `);
    }).catch((error) => {
      globalForStaffAuth.ensureStaffAuthTablesPromise = undefined;
      throw error;
    });
  }

  return globalForStaffAuth.ensureStaffAuthTablesPromise;
}

async function isRevoked(sessionId: string) {
  await ensureStaffAuthTables();
  const rows = await withPrismaRetry(() =>
    getPrisma().$queryRawUnsafe<Array<{ found: number }>>(
      "SELECT 1 AS found FROM staff_session_revocations WHERE session_id = $1 LIMIT 1",
      sessionId,
    ),
  );
  return rows.length > 0;
}

export async function createStaffSession(role: StaffRole) {
  const store = await cookies();
  const { secret } = getRoleEnv(role);
  const token = buildToken({ role, sessionId: randomUUID(), expiresAt: Date.now() + SESSION_TTL_MS }, secret);

  store.set(ROLE_CONFIG[role].cookie, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: SESSION_TTL_MS / 1000,
  });
}

/** Remove o cookie e, se a sessao for valida, revoga-a no servidor. */
export async function clearStaffSession(role: StaffRole) {
  const store = await cookies();
  const session = parseToken(role, store.get(ROLE_CONFIG[role].cookie)?.value);
  store.delete(ROLE_CONFIG[role].cookie);

  if (!session) return;

  await ensureStaffAuthTables();
  await withPrismaRetry(async () => {
    const prisma = getPrisma();
    await prisma.$executeRawUnsafe(
      `INSERT INTO staff_session_revocations (session_id, role, expires_at)
       VALUES ($1, $2, $3) ON CONFLICT (session_id) DO NOTHING`,
      session.sessionId,
      role,
      new Date(session.expiresAt),
    );
    // Revogacoes de sessoes ja expiradas nao servem mais para nada.
    await prisma.$executeRawUnsafe("DELETE FROM staff_session_revocations WHERE expires_at < CURRENT_TIMESTAMP");
  });
}

export async function isStaffAuthenticated(role: StaffRole) {
  const store = await cookies();
  const session = parseToken(role, store.get(ROLE_CONFIG[role].cookie)?.value);
  if (!session) return false;
  return !(await isRevoked(session.sessionId));
}

// ---------- limite de tentativas de login ----------

export function getClientIp(request: Request) {
  const forwarded = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return forwarded || request.headers.get("x-real-ip")?.trim() || "desconhecido";
}

export async function isLoginBlocked(role: StaffRole, ip: string) {
  await ensureStaffAuthTables();
  const [row] = await withPrismaRetry(() =>
    getPrisma().$queryRawUnsafe<Array<{ failures: number }>>(
      `SELECT COUNT(*)::int AS failures
       FROM staff_login_attempts
       WHERE role = $1 AND ip = $2
         AND attempted_at > CURRENT_TIMESTAMP - ($3 || ' minutes')::interval`,
      role,
      ip,
      String(LOGIN_WINDOW_MINUTES),
    ),
  );
  return (row?.failures ?? 0) >= LOGIN_MAX_FAILURES;
}

export async function recordLoginFailure(role: StaffRole, ip: string) {
  await ensureStaffAuthTables();
  await withPrismaRetry(async () => {
    const prisma = getPrisma();
    await prisma.$executeRawUnsafe("INSERT INTO staff_login_attempts (role, ip) VALUES ($1, $2)", role, ip);
    await prisma.$executeRawUnsafe(
      "DELETE FROM staff_login_attempts WHERE attempted_at < CURRENT_TIMESTAMP - INTERVAL '1 day'",
    );
  });
}

export async function clearLoginFailures(role: StaffRole, ip: string) {
  await ensureStaffAuthTables();
  await withPrismaRetry(() =>
    getPrisma().$executeRawUnsafe("DELETE FROM staff_login_attempts WHERE role = $1 AND ip = $2", role, ip),
  );
}
