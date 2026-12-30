// Suite de integracao: sobe Postgres temporario + mock InfinitePay/Resend + `next dev`
// proprio, roda os cenarios e derruba tudo. Nunca usa o banco nem as chaves do .env.local.
//
//   npm run test:integration              # todas as suites
//   npm run test:integration -- payments  # so as suites cujo nome contem "payments"
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { startTestEnvironment } from "./support/environment.mjs";
import { createContext, runSuites } from "./support/harness.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
process.chdir(root);

const SUITES = ["payments", "rsvp", "auth", "misc"];
const filters = process.argv.slice(2);
const selected = SUITES.filter(
  (name) =>
    fs.existsSync(path.join(root, "tests", "integration", `${name}.test.mjs`)) &&
    (filters.length === 0 || filters.some((filter) => name.includes(filter))),
);

let environment = null;
process.on("SIGINT", async () => {
  await environment?.stop();
  process.exit(130);
});

let exitCode = 1;

try {
  environment = await startTestEnvironment();
  const { baseUrl, prisma, mock, logFile } = environment;

  const ctx = createContext({ baseUrl, prisma, mock });
  const suites = [];
  for (const name of selected) {
    const suiteModule = await import(`./${name}.test.mjs`);
    suites.push({ name, register: suiteModule.default });
  }

  const failed = await runSuites(suites, ctx);
  exitCode = failed.length === 0 ? 0 : 1;
  if (failed.length) console.log(`\nLog do servidor: ${logFile}`);
} catch (error) {
  console.error("\nErro na infraestrutura de teste:", error?.stack ?? error);
  if (error?.logFile ?? environment?.logFile) console.error(`Log do servidor: ${error?.logFile ?? environment.logFile}`);
} finally {
  await environment?.stop();
}

process.exit(exitCode);
