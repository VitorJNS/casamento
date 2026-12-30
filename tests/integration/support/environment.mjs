// Sobe o ambiente isolado usado pela suite de integracao e pelo robo de teste:
// Postgres temporario + mock InfinitePay/Resend + `next dev` proprio.
// Nunca usa o banco nem as chaves do .env.local.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import EmbeddedPostgres from "embedded-postgres";

import { TEST_ENV } from "./harness.mjs";
import { createMockServer } from "./mock-server.mjs";

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function killTree(child) {
  if (!child || child.exitCode !== null) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  } else {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
  }
}

/**
 * Sobe tudo e devolve { baseUrl, prisma, mock, logFile, stop }.
 * Em caso de erro no meio do caminho, derruba o que ja tinha subido antes de relancar.
 */
export async function startTestEnvironment({ logPrefix = "casamento-integration" } = {}) {
  const cleanups = [];
  async function stop() {
    while (cleanups.length) {
      const fn = cleanups.pop();
      try {
        await fn();
      } catch (error) {
        console.error("Falha na limpeza:", error?.message ?? error);
      }
    }
  }

  const logFile = path.join(os.tmpdir(), `${logPrefix}-${Date.now()}.log`);

  try {
    // 1. Postgres temporario (UTF-8: o catalogo de presentes tem emojis)
    const pgPort = await freePort();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "casamento-it-pg-"));
    const pg = new EmbeddedPostgres({
      databaseDir: dataDir,
      user: "qa",
      password: "qa",
      port: pgPort,
      persistent: false,
      initdbFlags: ["--encoding=UTF8", "--locale=C"],
      onLog: () => {},
      onError: () => {},
    });
    await pg.initialise();
    await pg.start();
    cleanups.push(async () => {
      await pg.stop();
      fs.rmSync(dataDir, { recursive: true, force: true });
    });
    await pg.createDatabase("casamento_test");
    const databaseUrl = `postgresql://qa:qa@127.0.0.1:${pgPort}/casamento_test`;

    const push = spawnSync(process.execPath, ["node_modules/prisma/build/index.js", "db", "push", "--skip-generate"], {
      env: { ...process.env, DATABASE_URL: databaseUrl },
      encoding: "utf8",
    });
    if (push.status !== 0) throw new Error(`prisma db push falhou:\n${push.stdout}\n${push.stderr}`);

    // 2. Mock InfinitePay + Resend
    const appPort = await freePort();
    const baseUrl = `http://127.0.0.1:${appPort}`;
    const mock = createMockServer({ appBaseUrl: baseUrl, webhookToken: TEST_ENV.INFINITEPAY_WEBHOOK_SECRET });
    const mockPort = await freePort();
    await mock.listen(mockPort);
    cleanups.push(() => mock.close());
    const mockUrl = `http://127.0.0.1:${mockPort}`;

    // 3. next dev isolado
    const serverEnv = {
      ...process.env,
      ...TEST_ENV,
      NODE_ENV: "development",
      NEXT_DIST_DIR: ".next/integration",
      NEXT_TELEMETRY_DISABLED: "1",
      DATABASE_URL: databaseUrl,
      ENABLE_RUNTIME_DB_SETUP: "true",
      INFINITEPAY_API_BASE_URL: mockUrl,
      RESEND_API_BASE_URL: mockUrl,
      NEXT_PUBLIC_SITE_URL: baseUrl,
    };
    const log = fs.openSync(logFile, "w");
    const next = spawn(process.execPath, ["node_modules/next/dist/bin/next", "dev", "-p", String(appPort), "-H", "127.0.0.1"], {
      env: serverEnv,
      stdio: ["ignore", log, log],
      detached: process.platform !== "win32",
    });
    cleanups.push(() => killTree(next));

    const deadline = Date.now() + 240_000;
    for (;;) {
      if (next.exitCode !== null) throw new Error(`next dev terminou (codigo ${next.exitCode}). Log: ${logFile}`);
      try {
        const response = await fetch(`${baseUrl}/api/rsvp?name=ab`);
        if (response.status === 400) break;
      } catch {
        // ainda subindo
      }
      if (Date.now() > deadline) throw new Error(`next dev nao respondeu a tempo. Log: ${logFile}`);
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }

    // 4. Cliente Prisma apontando para o banco de teste
    process.env.DATABASE_URL = databaseUrl;
    const { PrismaClient } = await import("@prisma/client");
    const prisma = new PrismaClient({ datasourceUrl: databaseUrl });
    cleanups.push(() => prisma.$disconnect());

    return { baseUrl, mockUrl, prisma, mock, logFile, stop };
  } catch (error) {
    await stop();
    error.logFile = logFile;
    throw error;
  }
}
