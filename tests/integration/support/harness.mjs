// Mini runner + helpers da suite de integracao. Sem dependencias externas.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

export const TEST_ENV = {
  ADMIN_PASSWORD: "qa-admin-senha",
  ADMIN_SESSION_SECRET: "qa-admin-session-secret-0123456789",
  CERIMONIAL_PASSWORD: "qa-cerimonial-senha",
  CERIMONIAL_SESSION_SECRET: "qa-cerimonial-session-secret-0123456789",
  INFINITEPAY_HANDLE: "qa-handle",
  INFINITEPAY_WEBHOOK_SECRET: "qa-webhook-secret",
  RESEND_API_KEY: "re_qa_dummy",
  EMAIL_FROM: "QA <qa@example.com>",
  // Token falso: os testes nunca falam com a Vercel Blob real.
  BLOB_READ_WRITE_TOKEN: "vercel_blob_rw_qatest_0000000000000000000000000000",
};

export const uid = () => randomUUID().replace(/-/g, "").slice(0, 10);

export function createContext({ baseUrl, prisma, mock }) {
  async function api(path, { method = "GET", body, cookie, headers = {}, rawBody } = {}) {
    const response = await fetch(baseUrl + path, {
      method,
      redirect: "manual",
      headers: {
        ...(body !== undefined || rawBody !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(cookie ? { Cookie: cookie } : {}),
        ...headers,
      },
      body: rawBody ?? (body === undefined ? undefined : JSON.stringify(body)),
    });
    const text = await response.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: response.status, body: json, text, headers: response.headers };
  }

  /** Faz login e devolve o header Cookie da sessao do papel ("admin" | "cerimonial"). */
  async function login(role, password = role === "admin" ? TEST_ENV.ADMIN_PASSWORD : TEST_ENV.CERIMONIAL_PASSWORD, headers = {}) {
    const response = await fetch(`${baseUrl}/api/${role}/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify({ password }),
    });
    const cookieName = `casamento_${role}_session=`;
    const cookie = response.headers
      .getSetCookie()
      .map((value) => value.split(";")[0])
      .find((value) => value.startsWith(cookieName) && value.length > cookieName.length);
    return { status: response.status, cookie, response };
  }

  async function webhook(payload, { token = TEST_ENV.INFINITEPAY_WEBHOOK_SECRET, rawBody } = {}) {
    const query = token === null ? "" : `?token=${encodeURIComponent(token)}`;
    return api(`/api/payments/infinitepay/webhook${query}`, { method: "POST", body: payload, rawBody });
  }

  async function firstActiveGiftSlug() {
    // O checkout semeia o catalogo a partir do siteContent antes de validar os itens.
    await api("/api/cart/checkout", {
      method: "POST",
      body: { guestName: "Seed", guestEmail: "seed@example.com", items: [{ giftId: "__seed__", quantity: 1 }] },
    });
    const gift = await prisma.giftItem.findFirst({ where: { isActive: true }, orderBy: { displayOrder: "asc" } });
    assert.ok(gift, "catalogo de presentes deveria estar semeado");
    return gift;
  }

  async function createOrder({ quantity = 1, giftSlug, guestEmail } = {}) {
    const gift = giftSlug
      ? await prisma.giftItem.findUnique({ where: { slug: giftSlug } })
      : await firstActiveGiftSlug();
    const email = guestEmail ?? `convidado-${uid()}@example.com`;
    const response = await api("/api/cart/checkout", {
      method: "POST",
      body: { guestName: "Convidado Teste", guestEmail: email, items: [{ giftId: gift.slug, quantity }] },
    });
    assert.equal(response.status, 200, `checkout deveria criar pedido: ${response.text}`);
    const order = await prisma.order.findUnique({ where: { publicId: response.body.orderPublicId } });
    return { order, gift, email, response };
  }

  /** Simula um pagamento aprovado na InfinitePay e devolve o payload do webhook correspondente. */
  function approvePayment(order, { amount = order.subtotalCents, paidAmount, captureMethod = "pix" } = {}) {
    const transactionNsu = `tx-${uid()}`;
    const slug = `inv-${uid()}`;
    mock.registerPayment({
      order_nsu: order.providerOrderNsu,
      transaction_nsu: transactionNsu,
      slug,
      amount,
      paid_amount: paidAmount ?? amount,
      capture_method: captureMethod,
    });
    return {
      transactionNsu,
      slug,
      payload: {
        invoice_slug: slug,
        amount,
        paid_amount: paidAmount ?? amount,
        installments: 1,
        capture_method: captureMethod,
        transaction_nsu: transactionNsu,
        order_nsu: order.providerOrderNsu,
        receipt_url: `https://recibo.infinitepay.io/${slug}`,
        items: [],
      },
    };
  }

  async function createGuest(adminCookie, { guestName, familyLabel = "", isChild = false, whatsapp = "(11) 99999-0000" }) {
    const response = await api("/api/admin/guest-list", {
      method: "POST",
      cookie: adminCookie,
      body: { guestName, whatsapp, familyLabel, isChild },
    });
    assert.equal(response.status, 200, `cadastro de convidado falhou: ${response.text}`);
    return response.body.guest;
  }

  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  return { baseUrl, prisma, mock, api, login, webhook, createOrder, approvePayment, createGuest, firstActiveGiftSlug, wait, assert };
}

export async function runSuites(suites, ctx) {
  const results = [];
  for (const { name, register } of suites) {
    const tests = [];
    register((title, fn) => tests.push({ title, fn }), ctx);
    console.log(`\n▶ ${name}`);
    for (const { title, fn } of tests) {
      const started = Date.now();
      try {
        await fn();
        results.push({ ok: true });
        console.log(`  ✔ ${title} (${Date.now() - started}ms)`);
      } catch (error) {
        results.push({ ok: false, suite: name, title, error });
        console.log(`  ✘ ${title}`);
        console.log(`    ${String(error?.message ?? error).split("\n").join("\n    ")}`);
      }
    }
  }
  const failed = results.filter((result) => !result.ok);
  console.log(`\n${results.length - failed.length} passaram, ${failed.length} falharam, ${results.length} no total.`);
  return failed;
}
