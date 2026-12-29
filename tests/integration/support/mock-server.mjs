// Mock HTTP da InfinitePay (checkout) e da Resend (emails), usado pela suite de integracao.
//
// O comportamento do payment_check imita o que a API real responde (verificado contra
// a InfinitePay em producao): so confirma quando order_nsu + transaction_nsu + slug
// batem com um pagamento conhecido; qualquer outra combinacao devolve { success: false }
// sem mensagem.
import http from "node:http";

export function createMockServer() {
  const calls = [];
  const emails = [];
  const payments = [];
  let linksFailure = null;
  let paymentCheckOverride = null;

  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    let body = null;
    try {
      body = raw ? JSON.parse(raw) : null;
    } catch {
      body = raw;
    }

    const send = (status, data) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };

    calls.push({ path: req.url, body, headers: req.headers });

    if (req.method === "POST" && req.url === "/links") {
      if (linksFailure) return send(linksFailure.status, linksFailure.body);
      return send(200, {
        url: `https://checkout.infinitepay.io/mock/${body.order_nsu}`,
        slug: `link-${String(body.order_nsu).slice(-8)}`,
      });
    }

    if (req.method === "POST" && req.url === "/payment_check") {
      if (paymentCheckOverride) {
        return send(paymentCheckOverride.status ?? 200, paymentCheckOverride.body ?? {});
      }
      const match = payments.find(
        (payment) =>
          payment.order_nsu === body?.order_nsu &&
          payment.transaction_nsu === body?.transaction_nsu &&
          payment.slug === body?.slug,
      );
      if (!match) return send(200, { success: false });
      return send(200, {
        success: true,
        paid: true,
        amount: match.amount,
        paid_amount: match.paid_amount ?? match.amount,
        installments: 1,
        capture_method: match.capture_method ?? "pix",
      });
    }

    if (req.method === "POST" && req.url === "/emails") {
      emails.push({
        to: body?.to,
        subject: body?.subject,
        idempotencyKey: req.headers["idempotency-key"] ?? null,
      });
      return send(200, { id: `email_${emails.length}` });
    }

    send(404, { error: "mock: rota desconhecida" });
  });

  return {
    calls,
    emails,
    listen(port) {
      return new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
    },
    close() {
      return new Promise((resolve) => server.close(resolve));
    },
    /** Registra um pagamento "aprovado" que o payment_check passa a confirmar. */
    registerPayment(payment) {
      payments.push(payment);
    },
    setLinksFailure(failure) {
      linksFailure = failure;
    },
    setPaymentCheckOverride(override) {
      paymentCheckOverride = override;
    },
    callsTo(path) {
      return calls.filter((call) => call.path === path);
    },
    emailsTo(address) {
      return emails.filter((email) =>
        Array.isArray(email.to) ? email.to.includes(address) : email.to === address,
      );
    },
    reset() {
      calls.length = 0;
      emails.length = 0;
      linksFailure = null;
      paymentCheckOverride = null;
    },
  };
}
