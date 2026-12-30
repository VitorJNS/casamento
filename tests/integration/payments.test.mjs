// Cenarios do fluxo de pagamento: checkout -> InfinitePay -> webhook / reconciliacao (check-status).
import { uid } from "./support/harness.mjs";

export default function register(test, ctx) {
  const { api, prisma, mock, webhook, createOrder, approvePayment, assert } = ctx;

  const orderBy = (publicId) => prisma.order.findUnique({ where: { publicId } });
  const eventsOf = (orderId) => prisma.paymentEvent.count({ where: { orderId } });
  const checkStatus = (body) => api("/api/payments/infinitepay/check-status", { method: "POST", body });

  // ---------- checkout ----------
  test("checkout valido cria pedido checkout_created e envia centavos/order_nsu a InfinitePay", async () => {
    mock.reset();
    const { order, gift, email } = await createOrder({ quantity: 2 });
    assert.equal(order.status, "checkout_created");
    assert.equal(order.subtotalCents, gift.priceCents * 2);
    assert.match(order.providerOrderNsu, /^casamento_ord_/);
    assert.ok(order.providerCheckoutUrl);
    const [call] = mock.callsTo("/links");
    assert.equal(call.body.order_nsu, order.providerOrderNsu);
    assert.equal(call.body.handle, "qa-handle");
    assert.deepEqual(call.body.items, [{ quantity: 2, price: gift.priceCents, description: call.body.items[0].description }]);
    assert.equal(call.body.customer.email, email);
  });

  test("checkout com site em http (localhost) nao envia redirect_url/webhook_url", async () => {
    mock.reset();
    await createOrder();
    const [call] = mock.callsTo("/links");
    assert.equal(call.body.redirect_url, undefined);
    assert.equal(call.body.webhook_url, undefined);
  });

  test("checkout rejeita payload invalido, presente inexistente e quantidade > 10", async () => {
    const gift = await ctx.firstActiveGiftSlug();
    const base = { guestName: "Fulano", guestEmail: "fulano@example.com" };
    assert.equal((await api("/api/cart/checkout", { method: "POST", body: {} })).status, 400);
    const missing = await api("/api/cart/checkout", { method: "POST", body: { ...base, items: [{ giftId: "nao-existe", quantity: 1 }] } });
    assert.equal(missing.status, 400);
    assert.equal(missing.body.error.code, "INVALID_ITEMS");
    assert.equal((await api("/api/cart/checkout", { method: "POST", body: { ...base, items: [{ giftId: gift.slug, quantity: 11 }] } })).status, 400);
    assert.equal((await api("/api/cart/checkout", { method: "POST", body: { ...base, guestEmail: "nao-e-email", items: [{ giftId: gift.slug, quantity: 1 }] } })).status, 400);
  });

  test("checkout com presente desativado e recusado", async () => {
    const gift = await ctx.firstActiveGiftSlug();
    await prisma.giftItem.create({
      data: { slug: `inativo-${uid()}`, title: "Inativo", description: "x", priceCents: 100, isActive: false },
    });
    const inactive = await prisma.giftItem.findFirst({ where: { isActive: false } });
    const response = await api("/api/cart/checkout", {
      method: "POST",
      body: { guestName: "Fulano", guestEmail: "f@example.com", items: [{ giftId: gift.slug, quantity: 1 }, { giftId: inactive.slug, quantity: 1 }] },
    });
    assert.equal(response.status, 400);
  });

  test("falha ao criar link na InfinitePay marca pedido como failed e responde erro", async () => {
    mock.reset();
    mock.setLinksFailure({ status: 422, body: { message: "handle invalido", internal: "detalhe-interno-xyz" } });
    const gift = await ctx.firstActiveGiftSlug();
    const email = `falha-${uid()}@example.com`;
    const response = await api("/api/cart/checkout", {
      method: "POST",
      body: { guestName: "Fulano", guestEmail: email, items: [{ giftId: gift.slug, quantity: 1 }] },
    });
    mock.setLinksFailure(null);
    assert.ok(response.status >= 500, `esperava 5xx, veio ${response.status}`);
    const order = await prisma.order.findFirst({ where: { guestEmail: email } });
    assert.equal(order.status, "failed");
  });

  // ---------- webhook ----------
  test("webhook sem token, com token errado, sem order_nsu e de pedido inexistente", async () => {
    assert.equal((await webhook({ order_nsu: "x" }, { token: null })).status, 401);
    assert.equal((await webhook({ order_nsu: "x" }, { token: "errado" })).status, 401);
    assert.equal((await webhook({ amount: 100 })).status, 400);
    const notFound = await webhook({ order_nsu: "casamento_ord_inexistente", transaction_nsu: "tx-x", invoice_slug: "s" });
    assert.equal(notFound.status, 404);
  });

  test("webhook confirmado pela InfinitePay marca pago, grava evento e envia 1 email", async () => {
    mock.reset();
    const { order, email } = await createOrder();
    const { payload } = approvePayment(order);
    const response = await webhook(payload);
    assert.equal(response.status, 200, response.text);
    const paid = await orderBy(order.publicId);
    assert.equal(paid.status, "paid");
    assert.equal(paid.paidCents, payload.paid_amount);
    assert.equal(paid.paymentMethod, "pix");
    assert.equal(paid.providerTransactionNsu, payload.transaction_nsu);
    assert.equal(paid.providerSlug, payload.invoice_slug);
    assert.equal(paid.receiptUrl, payload.receipt_url);
    assert.ok(paid.paidAt);
    assert.equal(await eventsOf(order.id), 1);
    assert.equal(mock.emailsTo(email).length, 1);
    assert.match(mock.emailsTo(email)[0].subject, /Pagamento confirmado/);
  });

  test("webhook duplicado e deduplicado (1 evento, 1 email)", async () => {
    mock.reset();
    const { order, email } = await createOrder();
    const { payload } = approvePayment(order);
    assert.equal((await webhook(payload)).status, 200);
    const again = await webhook(payload);
    assert.equal(again.status, 200);
    assert.equal(again.body.deduplicated, true);
    assert.equal(await eventsOf(order.id), 1);
    assert.equal(mock.emailsTo(email).length, 1);
  });

  test("webhook com cartao (paid_amount > amount por taxa) marca pago com valor cobrado", async () => {
    const { order } = await createOrder();
    const { payload } = approvePayment(order, { paidAmount: order.subtotalCents + 22, captureMethod: "credit_card" });
    assert.equal((await webhook(payload)).status, 200);
    const paid = await orderBy(order.publicId);
    assert.equal(paid.status, "paid");
    assert.equal(paid.paidCents, order.subtotalCents + 22);
    assert.equal(paid.paymentMethod, "credit_card");
  });

  test("webhook forjado (token ok, mas InfinitePay nao confirma) NAO marca pago e pede reenvio", async () => {
    const { order } = await createOrder();
    const payload = {
      invoice_slug: "inv-falso",
      amount: order.subtotalCents,
      paid_amount: order.subtotalCents,
      capture_method: "pix",
      transaction_nsu: `tx-falso-${uid()}`,
      order_nsu: order.providerOrderNsu,
    };
    const response = await webhook(payload);
    assert.ok(response.status >= 400, `esperava erro (para a InfinitePay reenviar), veio ${response.status}`);
    assert.notEqual((await orderBy(order.publicId)).status, "paid");
    assert.equal(await eventsOf(order.id), 0, "evento nao confirmado nao deve bloquear reenvios futuros");
  });

  test("webhook com valor menor que o pedido NAO marca pago", async () => {
    const { order } = await createOrder();
    const { payload } = approvePayment(order, { amount: 1 });
    const response = await webhook(payload);
    assert.ok(response.status >= 400, `esperava erro, veio ${response.status}`);
    assert.notEqual((await orderBy(order.publicId)).status, "paid");
  });

  test("webhook com InfinitePay fora do ar responde 5xx (reenvio) e nao marca pago", async () => {
    const { order } = await createOrder();
    const { payload } = approvePayment(order);
    mock.setPaymentCheckOverride({ status: 503, body: { error: "indisponivel" } });
    const response = await webhook(payload);
    mock.setPaymentCheckOverride(null);
    assert.ok(response.status >= 500, `esperava 5xx, veio ${response.status}`);
    assert.notEqual((await orderBy(order.publicId)).status, "paid");
    const retry = await webhook(payload);
    assert.equal(retry.status, 200, "reenvio apos a InfinitePay voltar deve confirmar");
    assert.equal((await orderBy(order.publicId)).status, "paid");
  });

  test("falha ao gravar o pedido depois do evento nao perde o pagamento (atomicidade)", async () => {
    // Forca o update do pedido a falhar: outro pedido ja usa o mesmo transaction_nsu (coluna unica).
    const { order: other } = await createOrder();
    const { order } = await createOrder();
    const { payload } = approvePayment(order);
    await prisma.order.update({ where: { id: other.id }, data: { providerTransactionNsu: payload.transaction_nsu } });

    const first = await webhook(payload);
    assert.ok(first.status >= 500, `primeira entrega deveria falhar, veio ${first.status}`);
    assert.equal(await eventsOf(order.id), 0, "evento nao pode ficar gravado se o pedido nao foi atualizado");

    const retry = await webhook(payload);
    assert.notEqual(retry.body?.deduplicated, true, "reenvio nao pode ser tratado como duplicado com o pedido ainda pendente");

    // Depois de resolver o conflito, o reenvio confirma normalmente.
    await prisma.order.update({ where: { id: other.id }, data: { providerTransactionNsu: null } });
    assert.equal((await webhook(payload)).status, 200);
    assert.equal((await orderBy(order.publicId)).status, "paid");
  });

  test("webhook tardio para pedido ja pago por outra transacao nao reenvia email nem altera o pagamento", async () => {
    mock.reset();
    const { order, email } = await createOrder();
    const first = approvePayment(order);
    assert.equal((await webhook(first.payload)).status, 200);
    const paidAt = (await orderBy(order.publicId)).paidAt;
    const second = approvePayment(order);
    assert.equal((await webhook(second.payload)).status, 200);
    const after = await orderBy(order.publicId);
    assert.equal(after.providerTransactionNsu, first.transactionNsu);
    assert.equal(after.paidAt.getTime(), paidAt.getTime());
    assert.equal(mock.emailsTo(email).length, 1);
  });

  // ---------- reconciliacao ----------
  test("check-status sem identificador 400 e pedido inexistente 404", async () => {
    assert.equal((await checkStatus({})).status, 400);
    assert.equal((await checkStatus({ publicId: "ord_inexistente" })).status, 404);
  });

  test("check-status NAO rebaixa pedido ja pago, mesmo se a InfinitePay nao confirmar", async () => {
    const { order } = await createOrder();
    const { payload } = approvePayment(order);
    assert.equal((await webhook(payload)).status, 200);
    mock.setPaymentCheckOverride({ status: 200, body: { success: false } });
    const response = await checkStatus({ publicId: order.publicId, orderId: order.publicId });
    mock.setPaymentCheckOverride(null);
    assert.equal(response.status, 200, response.text);
    assert.equal(response.body.status, "paid");
    assert.equal((await orderBy(order.publicId)).status, "paid");
  });

  test("check-status confirma pagamento com transaction_nsu/slug do retorno quando o webhook nao chegou", async () => {
    mock.reset();
    const { order, email } = await createOrder();
    const { transactionNsu, slug } = approvePayment(order);
    // Exatamente o que a pagina /pagamento/sucesso envia apos o redirect da InfinitePay.
    const response = await checkStatus({
      publicId: order.publicId,
      orderId: order.publicId,
      orderNsu: order.providerOrderNsu,
      order_nsu: order.providerOrderNsu,
      transactionNsu,
      slug,
    });
    assert.equal(response.status, 200, response.text);
    const [call] = mock.callsTo("/payment_check");
    assert.equal(call.body.transaction_nsu, transactionNsu);
    assert.equal(call.body.slug, slug);
    assert.equal(call.body.order_nsu, order.providerOrderNsu);
    const paid = await orderBy(order.publicId);
    assert.equal(paid.status, "paid");
    assert.equal(paid.providerTransactionNsu, transactionNsu);
    assert.equal(mock.emailsTo(email).length, 1, "convidado recebe o email de confirmacao");
  });

  test("webhook que chega depois da reconciliacao e deduplicado (sem segundo email)", async () => {
    mock.reset();
    const { order, email } = await createOrder();
    const { transactionNsu, slug, payload } = approvePayment(order);
    assert.equal((await checkStatus({ publicId: order.publicId, transactionNsu, slug })).status, 200);
    const late = await webhook(payload);
    assert.equal(late.status, 200);
    assert.equal(await eventsOf(order.id), 1);
    assert.equal(mock.emailsTo(email).length, 1);
    assert.equal((await orderBy(order.publicId)).receiptUrl, payload.receipt_url, "webhook tardio completa o recibo");
  });

  test("check-status sem confirmacao nao marca pago e nao mexe em pedido failed", async () => {
    const { order } = await createOrder();
    const response = await checkStatus({ publicId: order.publicId });
    assert.equal(response.status, 200, response.text);
    assert.equal(response.body.paid, false);
    assert.notEqual((await orderBy(order.publicId)).status, "paid");

    await prisma.order.update({ where: { id: order.id }, data: { status: "failed" } });
    await checkStatus({ publicId: order.publicId });
    assert.equal((await orderBy(order.publicId)).status, "failed");
  });

  test("check-status nao aceita transacao de OUTRO pedido para confirmar este", async () => {
    const { order: paidOrder } = await createOrder();
    const stolen = approvePayment(paidOrder);
    const { order } = await createOrder();
    const response = await checkStatus({ publicId: order.publicId, transactionNsu: stolen.transactionNsu, slug: stolen.slug });
    assert.equal(response.status, 200);
    assert.notEqual((await orderBy(order.publicId)).status, "paid");
  });

  test("check-status com InfinitePay fora do ar responde erro sem alterar o pedido", async () => {
    const { order } = await createOrder();
    const { transactionNsu, slug } = approvePayment(order);
    mock.setPaymentCheckOverride({ status: 500, body: { error: "boom" } });
    const response = await checkStatus({ publicId: order.publicId, transactionNsu, slug });
    mock.setPaymentCheckOverride(null);
    assert.ok(response.status >= 500);
    assert.equal(response.body.error.message.includes("boom"), false, "nao expor resposta crua da InfinitePay");
    assert.equal((await orderBy(order.publicId)).status, "checkout_created");
  });

  // ---------- leitura ----------
  test("consulta publica do pedido e painel /admin/presentes refletem o pagamento", async () => {
    const { order } = await createOrder();
    const { payload } = approvePayment(order);
    await webhook(payload);
    const lookup = await api(`/api/orders/lookup?publicId=${order.publicId}`);
    assert.equal(lookup.status, 200);
    assert.equal(lookup.body.status, "paid");
    assert.equal(lookup.body.statusLabel, "Pago");
    const byId = await api(`/api/orders/${order.publicId}`);
    assert.equal(byId.body.status, "paid");
    const { cookie } = await ctx.login("admin");
    const page = await api("/admin/presentes", { cookie });
    assert.equal(page.status, 200);
    assert.ok(page.text.includes(order.publicId) || page.text.includes("Convidado Teste"), "pedido pago aparece no painel");
  });
}
