// Cenarios complementares: paginas publicas, erros que nao devem vazar detalhes,
// gestao de convidados/fornecedores, contratos e o reset (sempre por ultimo).
import { uid } from "./support/harness.mjs";

export default function register(test, ctx) {
  const { api, prisma, mock, login, webhook, createGuest, createOrder, assert } = ctx;
  let admin;
  const tag = uid();

  test("paginas publicas abrem (inicio, retorno do pagamento, logins)", async () => {
    for (const path of ["/", "/pagamento/sucesso?orderId=ord_inexistente", "/pagamento/sucesso", "/pagamento/cancelado", "/admin", "/cerimonial"]) {
      const response = await api(path);
      assert.equal(response.status, 200, `${path} -> ${response.status}`);
    }
  });

  test("webhook com JSON quebrado responde 400 (nao 500)", async () => {
    const response = await webhook(undefined, { rawBody: "{nao-e-json" });
    assert.equal(response.status, 400, response.text);
    assert.equal(response.body.error.code, "INVALID_WEBHOOK_PAYLOAD");
    assert.equal((await webhook(undefined, { rawBody: "123" })).status, 400);
  });

  test("falha da InfinitePay no checkout nao expoe a resposta crua ao convidado", async () => {
    mock.setLinksFailure({ status: 422, body: { message: "handle invalido", internal: "detalhe-interno-xyz" } });
    const gift = await ctx.firstActiveGiftSlug();
    const response = await api("/api/cart/checkout", {
      method: "POST",
      body: { guestName: "Fulano", guestEmail: `f-${tag}@example.com`, items: [{ giftId: gift.slug, quantity: 1 }] },
    });
    mock.setLinksFailure(null);
    assert.equal(response.status, 502);
    assert.equal(response.text.includes("detalhe-interno-xyz"), false);
    assert.equal(response.text.includes("422"), false);
    assert.match(response.body.error.message, /Tente novamente/);
  });

  test("InfinitePay respondendo sem URL do checkout marca o pedido como failed", async () => {
    mock.setLinksFailure({ status: 200, body: { slug: "sem-url" } });
    const gift = await ctx.firstActiveGiftSlug();
    const email = `semurl-${tag}@example.com`;
    const response = await api("/api/cart/checkout", {
      method: "POST",
      body: { guestName: "Fulano", guestEmail: email, items: [{ giftId: gift.slug, quantity: 1 }] },
    });
    mock.setLinksFailure(null);
    assert.equal(response.status, 502);
    assert.equal((await prisma.order.findFirst({ where: { guestEmail: email } })).status, "failed");
  });

  test("consulta do pedido por orderNsu e pedido inexistente", async () => {
    const { order } = await createOrder();
    const byNsu = await api(`/api/orders/lookup?orderNsu=${order.providerOrderNsu}`);
    assert.equal(byNsu.status, 200);
    assert.equal(byNsu.body.publicId, order.publicId);
    assert.equal((await api("/api/orders/lookup")).status, 400);
    assert.equal((await api("/api/orders/ord_inexistente")).status, 404);
  });

  test("noivos editam e removem convidados; ids inexistentes dao 404", async () => {
    ({ cookie: admin } = await login("admin"));
    const guest = await createGuest(admin, { guestName: `Edu Edita ${tag}`, familyLabel: `Familia Antiga ${tag}` });
    const patch = await api(`/api/admin/guest-list/${guest.id}`, {
      method: "PATCH",
      cookie: admin,
      body: { guestName: `Edu Editado ${tag}`, whatsapp: "(21) 98888-7777", familyLabel: `Familia Nova ${tag}`, isChild: true, note: "obs" },
    });
    assert.equal(patch.status, 200, patch.text);
    assert.equal(patch.body.guest.guestName, `Edu Editado ${tag}`);
    assert.equal(patch.body.guest.familyLabel, `Familia Nova ${tag}`);
    assert.equal(patch.body.guest.isChild, true);
    const lookup = await api(`/api/rsvp?name=${encodeURIComponent(`Edu Editado ${tag}`)}`);
    assert.equal(lookup.status, 200);

    assert.equal((await api("/api/admin/guest-list/guest_inexistente", { method: "PATCH", cookie: admin, body: { guestName: "Xavier", whatsapp: "(11) 90000-0000" } })).status, 404);
    assert.equal((await api("/api/admin/guest-list/guest_inexistente", { method: "DELETE", cookie: admin })).status, 404);
    assert.equal((await api("/api/admin/guest-list", { method: "POST", cookie: admin, body: { guestName: "X", whatsapp: "1" } })).status, 400);
    assert.equal((await api(`/api/admin/guest-list/${guest.id}`, { method: "DELETE", cookie: admin })).status, 200);
    assert.equal((await api(`/api/rsvp?name=${encodeURIComponent(`Edu Editado ${tag}`)}`)).status, 404);
  });

  test("fornecedores: noivos cadastram/editam/removem e a cerimonial so consulta", async () => {
    const { cookie: cerimonial } = await login("cerimonial");
    const name = `Buffet Teste ${tag}`;
    const created = await api("/api/admin/suppliers", {
      method: "POST",
      cookie: admin,
      body: { supplierName: name, category: "Buffet", supplierStatus: "negociacao", phone: "(11) 97777-6666", amountPaidCents: 0 },
    });
    assert.equal(created.status, 200, created.text);
    const id = created.body.supplier.id;

    const list = await api("/api/cerimonial/suppliers", { cookie: cerimonial });
    assert.ok(list.body.suppliers.some((supplier) => supplier.id === id), "cerimonial ve o fornecedor");
    assert.equal((await api("/api/cerimonial/suppliers", { method: "POST", cookie: cerimonial, body: {} })).status, 403);

    const updated = await api(`/api/admin/suppliers/${id}`, {
      method: "PATCH",
      cookie: admin,
      body: { supplierName: name, category: "Buffet", supplierStatus: "contratado", phone: "(11) 97777-6666", amountPaidCents: 1000, contractValueCents: 5000 },
    });
    assert.equal(updated.status, 200, updated.text);
    assert.equal(updated.body.supplier.supplierStatus, "contratado");

    assert.equal((await api(`/api/admin/suppliers/${id}`, { method: "DELETE", cookie: admin })).status, 200);
    const after = await api("/api/cerimonial/suppliers", { cookie: cerimonial });
    assert.equal(after.body.suppliers.some((supplier) => supplier.id === id), false);
  });

  test("visualizar contrato so aceita arquivos da pasta de contratos", async () => {
    for (const pathname of ["outra-pasta/segredo.pdf", "supplier-contracts/../segredo.pdf", "/supplier-contracts/x.pdf"]) {
      const response = await api(`/api/suppliers/contracts/view?pathname=${encodeURIComponent(pathname)}`, { cookie: admin });
      assert.equal(response.status, 400, `${pathname} -> ${response.status}`);
    }
    const missing = await api("/api/suppliers/contracts/view?pathname=supplier-contracts/nao-existe.pdf", { cookie: admin });
    assert.ok([404, 502].includes(missing.status), `contrato inexistente deveria dar 404/502, veio ${missing.status}`);
  });

  test("RSVP: aviso aos noivos usa Idempotency-Key e todos recusando nao avisa os noivos", async () => {
    mock.reset();
    const guest = await createGuest(admin, { guestName: `Rui Recusa ${tag}` });
    const response = await api("/api/rsvp", {
      method: "POST",
      body: { lookupGuestId: guest.id, guestName: "Rui", email: "rui@example.com", guests: [{ guestId: guest.id, attendance: "declined" }] },
    });
    assert.equal(response.status, 200);
    assert.equal(mock.emailsTo("rui@example.com").length, 1);
    assert.equal(mock.emails.filter((email) => Array.isArray(email.to)).length, 0);

    const other = await createGuest(admin, { guestName: `Sara Sim ${tag}` });
    const confirmed = await api("/api/rsvp", {
      method: "POST",
      body: { lookupGuestId: other.id, guestName: "Sara", email: "sara@example.com", guests: [{ guestId: other.id, attendance: "confirmed" }] },
    });
    const couple = mock.emails.filter((email) => Array.isArray(email.to));
    assert.equal(couple.length, 1);
    assert.equal(couple[0].idempotencyKey, `rsvp-couple-${confirmed.body.id}`);
  });

  // Mantenha por ultimo: apaga todos os convidados e respostas.
  test("reset da lista apaga convidados e respostas (so para os noivos)", async () => {
    const { cookie: cerimonial } = await login("cerimonial");
    assert.equal((await api("/api/admin/guest-list/reset", { method: "POST", cookie: cerimonial })).status, 401);
    const reset = await api("/api/admin/guest-list/reset", { method: "POST", cookie: admin });
    assert.equal(reset.status, 200);
    const list = await api("/api/admin/guest-list", { cookie: admin });
    assert.equal(list.body.guests.length, 0);
    const [{ count }] = await prisma.$queryRawUnsafe("SELECT COUNT(*)::int AS count FROM rsvp_confirmations");
    assert.equal(count, 0);
  });
}
