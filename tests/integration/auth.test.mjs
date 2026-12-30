// Cenarios da area logada: noivos (admin) e cerimonial.
import { createHmac, randomUUID } from "node:crypto";

import { TEST_ENV, uid } from "./support/harness.mjs";

const ADMIN_ROUTES = [
  ["GET", "/api/admin/guest-list"],
  ["POST", "/api/admin/guest-list"],
  ["PATCH", "/api/admin/guest-list/guest_x"],
  ["DELETE", "/api/admin/guest-list/guest_x"],
  ["POST", "/api/admin/guest-list/reset"],
  ["POST", "/api/admin/suppliers"],
  ["PATCH", "/api/admin/suppliers/sup_x"],
  ["DELETE", "/api/admin/suppliers/sup_x"],
  ["POST", "/api/admin/suppliers/contracts/upload"],
  ["POST", "/api/admin/suppliers/contracts/delete"],
];
const CERIMONIAL_ROUTES = [
  ["GET", "/api/cerimonial/suppliers"],
  ["POST", "/api/cerimonial/suppliers"],
  ["DELETE", "/api/cerimonial/suppliers/sup_x"],
];
const ADMIN_PAGES = ["/admin/convidados", "/admin/presentes", "/admin/fornecedores", "/admin/dashboard"];
const CERIMONIAL_PAGES = ["/cerimonial/dashboard", "/cerimonial/fornecedores"];

function sign(value, secret) {
  return createHmac("sha256", secret).update(value).digest("hex");
}

/** Monta um token no formato da sessao (v1.<papel>.<id>.<expiraEmMs>.<assinatura>). */
function forgeToken(role, { expiresAt = Date.now() + 3_600_000, secret = TEST_ENV.ADMIN_SESSION_SECRET, sessionId = randomUUID() } = {}) {
  const payload = `v1.${role}.${sessionId}.${expiresAt}`;
  return `${payload}.${sign(payload, secret)}`;
}

export default function register(test, ctx) {
  const { api, login, createGuest, assert } = ctx;
  const ip = () => `10.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`;
  const adminGuestList = (cookie) => api("/api/admin/guest-list", { cookie });

  const isBlockedPage = (response, loginPath) =>
    (response.status >= 300 && response.status < 400 && (response.headers.get("location") ?? "").endsWith(loginPath)) ||
    response.text.includes(`NEXT_REDIRECT;replace;${loginPath};`);

  test("todas as rotas protegidas recusam acesso sem sessao (401)", async () => {
    for (const [method, path] of [...ADMIN_ROUTES, ...CERIMONIAL_ROUTES]) {
      const response = await api(path, { method, body: method === "GET" ? undefined : {} });
      assert.equal(response.status, 401, `${method} ${path} -> ${response.status}`);
    }
    assert.equal((await api("/api/suppliers/contracts/view?pathname=supplier-contracts/x.pdf")).status, 401);
  });

  test("paginas protegidas redirecionam para o login e nao entregam dados sem sessao", async () => {
    const { cookie } = await login("admin");
    const secretName = `Convidado Secreto ${uid()}`;
    await createGuest(cookie, { guestName: secretName });
    for (const page of ADMIN_PAGES) {
      const response = await api(page);
      assert.ok(isBlockedPage(response, "/admin"), `${page} nao redirecionou (${response.status})`);
      assert.equal(response.text.includes(secretName), false, `${page} vazou dados sem login`);
    }
    for (const page of CERIMONIAL_PAGES) {
      const response = await api(page);
      assert.ok(isBlockedPage(response, "/cerimonial"), `${page} nao redirecionou (${response.status})`);
      assert.equal(response.text.includes(secretName), false, `${page} vazou dados sem login`);
    }
  });

  test("login: senha errada 401, corpo invalido 400, senha certa cria cookie seguro de 8h", async () => {
    const headers = { "X-Forwarded-For": ip() };
    assert.equal((await login("admin", "senha-errada", headers)).status, 401);
    const invalid = await api("/api/admin/login", { method: "POST", body: {}, headers });
    assert.equal(invalid.status, 400, invalid.text);
    const notJson = await api("/api/admin/login", { method: "POST", rawBody: "{", headers });
    assert.equal(notJson.status, 400, notJson.text);

    const { status, response } = await login("admin", TEST_ENV.ADMIN_PASSWORD, headers);
    assert.equal(status, 200);
    const setCookie = response.headers.getSetCookie().find((value) => value.startsWith("casamento_admin_session=") && !value.startsWith("casamento_admin_session=;"));
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /SameSite=Lax/i);
    assert.match(setCookie, /Max-Age=28800/);
  });

  test("cada papel so acessa a propria area", async () => {
    const { cookie: admin } = await login("admin");
    const { cookie: cerimonial } = await login("cerimonial");
    assert.equal((await adminGuestList(admin)).status, 200);
    assert.equal((await api("/api/cerimonial/suppliers", { cookie: cerimonial })).status, 200);
    for (const [method, path] of CERIMONIAL_ROUTES) {
      assert.equal((await api(path, { method, cookie: admin, body: method === "GET" ? undefined : {} })).status, 401, `admin em ${method} ${path}`);
    }
    for (const [method, path] of ADMIN_ROUTES) {
      assert.equal((await api(path, { method, cookie: cerimonial, body: method === "GET" ? undefined : {} })).status, 401, `cerimonial em ${method} ${path}`);
    }
    for (const page of CERIMONIAL_PAGES) assert.ok(isBlockedPage(await api(page, { cookie: admin }), "/cerimonial"), `admin abriu ${page}`);
    for (const page of ADMIN_PAGES) assert.ok(isBlockedPage(await api(page, { cookie: cerimonial }), "/admin"), `cerimonial abriu ${page}`);
    // Ambos podem ver contratos.
    assert.equal((await api("/api/suppliers/contracts/view", { cookie: admin })).status, 400);
    assert.equal((await api("/api/suppliers/contracts/view", { cookie: cerimonial })).status, 400);
  });

  test("cookie forjado, adulterado ou no formato antigo e recusado", async () => {
    const forged = [
      "casamento_admin_session=admin-authenticated.deadbeef",
      // Formato antigo (token fixo que nunca expirava), mesmo assinado com o segredo certo.
      `casamento_admin_session=admin-authenticated.${sign("admin-authenticated", TEST_ENV.ADMIN_SESSION_SECRET)}`,
      `casamento_admin_session=${forgeToken("admin", { secret: "segredo-errado" })}`,
      `casamento_admin_session=${forgeToken("admin").replace(/.$/, (c) => (c === "0" ? "1" : "0"))}`,
      // Token de cerimonial assinado com o segredo do admin nao vira admin.
      `casamento_admin_session=${forgeToken("cerimonial")}`,
    ];
    for (const cookie of forged) {
      assert.equal((await adminGuestList(cookie)).status, 401, `aceitou ${cookie.slice(0, 60)}...`);
    }
  });

  test("sessao expirada e recusada", async () => {
    const expired = `casamento_admin_session=${forgeToken("admin", { expiresAt: Date.now() - 1000 })}`;
    assert.equal((await adminGuestList(expired)).status, 401);
    const valid = `casamento_admin_session=${forgeToken("admin")}`;
    assert.equal((await adminGuestList(valid)).status, 200, "token valido no mesmo formato deveria passar");
  });

  test("logout invalida a sessao no servidor (cookie copiado deixa de valer)", async () => {
    for (const role of ["admin", "cerimonial"]) {
      const { cookie } = await login(role);
      const protectedPath = role === "admin" ? "/api/admin/guest-list" : "/api/cerimonial/suppliers";
      assert.equal((await api(protectedPath, { cookie })).status, 200);
      const logout = await api(`/api/${role}/logout`, { method: "POST", cookie });
      assert.equal(logout.status, 200);
      assert.equal((await api(protectedPath, { cookie })).status, 401, `${role}: cookie continuou valido apos logout`);
    }
  });

  test("logout de uma sessao nao derruba as outras", async () => {
    const { cookie: first } = await login("admin");
    const { cookie: second } = await login("admin");
    await api("/api/admin/logout", { method: "POST", cookie: first });
    assert.equal((await adminGuestList(second)).status, 200);
  });

  test("login de um papel encerra a sessao do outro no navegador", async () => {
    const { response } = await login("admin");
    const cleared = response.headers.getSetCookie().find((value) => value.startsWith("casamento_cerimonial_session="));
    assert.ok(cleared, "login do admin deveria limpar o cookie da cerimonial");
    assert.match(cleared, /Max-Age=0|Expires=Thu, 01 Jan 1970/i);
  });

  test("muitas senhas erradas bloqueiam o IP (429) sem afetar outros IPs", async () => {
    const attacker = { "X-Forwarded-For": ip() };
    for (let attempt = 1; attempt <= 10; attempt += 1) {
      assert.equal((await login("admin", `chute-${attempt}`, attacker)).status, 401, `tentativa ${attempt}`);
    }
    const blocked = await login("admin", "chute-11", attacker);
    assert.equal(blocked.status, 429);
    const blockedEvenWithRightPassword = await login("admin", TEST_ENV.ADMIN_PASSWORD, attacker);
    assert.equal(blockedEvenWithRightPassword.status, 429, "durante o bloqueio nem a senha certa entra");
    const body = await blockedEvenWithRightPassword.response.json();
    assert.match(body.error.message, /tentativas/i);

    // Outro IP e o outro papel seguem funcionando.
    assert.equal((await login("admin", TEST_ENV.ADMIN_PASSWORD, { "X-Forwarded-For": ip() })).status, 200);
    assert.equal((await login("cerimonial", TEST_ENV.CERIMONIAL_PASSWORD, attacker)).status, 200);
  });

  test("login certo zera as tentativas erradas do IP", async () => {
    const headers = { "X-Forwarded-For": ip() };
    for (let attempt = 1; attempt <= 9; attempt += 1) await login("cerimonial", `chute-${attempt}`, headers);
    assert.equal((await login("cerimonial", TEST_ENV.CERIMONIAL_PASSWORD, headers)).status, 200);
    for (let attempt = 1; attempt <= 9; attempt += 1) {
      assert.equal((await login("cerimonial", `chute-b${attempt}`, headers)).status, 401, `tentativa ${attempt} apos sucesso`);
    }
  });
}
