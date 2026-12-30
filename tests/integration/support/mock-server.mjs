// Mock HTTP da InfinitePay (checkout) e da Resend (emails), usado pela suite de integracao.
//
// O comportamento do payment_check imita o que a API real responde (verificado contra
// a InfinitePay em producao): so confirma quando order_nsu + transaction_nsu + slug
// batem com um pagamento conhecido; qualquer outra combinacao devolve { success: false }
// sem mensagem.
//
// Para o robo de teste (tests/robot), o mock tambem serve uma pagina de checkout falsa
// em /checkout/<order_nsu>: "pagar" registra o pagamento, dispara o webhook para o app
// (como a InfinitePay faz) e redireciona o navegador para /pagamento/sucesso.
import http from "node:http";
import { randomUUID } from "node:crypto";

const rand = () => randomUUID().replace(/-/g, "").slice(0, 10);

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
}

const formatBrl = (cents) => (cents / 100).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });

function checkoutPage(orderNsu, link, appBaseUrl) {
  const items = (link.items ?? [])
    .map((item) => `<li><span>${item.quantity}x ${escapeHtml(item.description)}</span><span>${formatBrl(item.price * item.quantity)}</span></li>`)
    .join("");
  const action = `/checkout/${encodeURIComponent(orderNsu)}/pagar`;
  return `<!DOCTYPE html>
<html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Checkout simulado</title>
<style>
  body{font-family:system-ui,sans-serif;background:#f4f4f5;margin:0;color:#18181b}
  .box{max-width:420px;margin:32px auto;background:#fff;border-radius:16px;padding:24px;box-shadow:0 10px 30px rgba(0,0,0,.08)}
  .aviso{background:#fef3c7;color:#92400e;border-radius:10px;padding:10px 12px;font-size:13px;margin-bottom:16px}
  ul{list-style:none;padding:0;margin:0 0 12px} li{display:flex;justify-content:space-between;gap:12px;padding:6px 0;border-bottom:1px solid #f4f4f5;font-size:14px}
  .total{display:flex;justify-content:space-between;font-weight:700;font-size:18px;margin:12px 0 20px}
  button,a.btn{display:block;width:100%;box-sizing:border-box;text-align:center;padding:14px;border-radius:10px;border:0;font-size:16px;font-weight:600;cursor:pointer;margin-top:10px;text-decoration:none}
  .pix{background:#16a34a;color:#fff} .card{background:#2563eb;color:#fff} .cancel{background:#fff;color:#52525b;border:1px solid #d4d4d8}
</style></head>
<body><div class="box">
  <div class="aviso">Checkout SIMULADO para testes. Nenhum dinheiro de verdade é cobrado.</div>
  <h1 style="font-size:20px;margin:0 0 4px">Pagamento do pedido</h1>
  <p style="color:#71717a;font-size:13px;margin:0 0 16px">${escapeHtml(orderNsu)}</p>
  <ul>${items}</ul>
  <div class="total"><span>Total</span><span>${formatBrl(link.amount)}</span></div>
  <form method="post" action="${action}"><input type="hidden" name="method" value="pix"><button class="pix" type="submit">Pagar com Pix</button></form>
  <form method="post" action="${action}"><input type="hidden" name="method" value="credit_card"><button class="card" type="submit">Pagar com cartão</button></form>
  <a class="btn cancel" href="${appBaseUrl}/pagamento/cancelado">Cancelar e voltar ao site</a>
</div></body></html>`;
}

export function createMockServer({ appBaseUrl = null, webhookToken = null } = {}) {
  const calls = [];
  const emails = [];
  const payments = [];
  const links = new Map();
  const webhookDeliveries = [];
  let selfUrl = null;
  let linksFailure = null;
  let paymentCheckOverride = null;
  let dropWebhooks = false;

  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    let body = null;
    try {
      body = raw ? JSON.parse(raw) : null;
    } catch {
      body = req.headers["content-type"]?.includes("application/x-www-form-urlencoded")
        ? Object.fromEntries(new URLSearchParams(raw))
        : raw;
    }

    const send = (status, data) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };

    const sendHtml = (status, html) => {
      res.writeHead(status, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
    };

    calls.push({ path: req.url, body, headers: req.headers });

    if (req.method === "POST" && req.url === "/links") {
      if (linksFailure) return send(linksFailure.status, linksFailure.body);
      const orderNsu = String(body.order_nsu);
      const items = Array.isArray(body.items) ? body.items : [];
      links.set(orderNsu, {
        items,
        amount: items.reduce((sum, item) => sum + Number(item.price) * Number(item.quantity), 0),
        customer: body.customer ?? null,
      });
      return send(200, {
        url: selfUrl ? `${selfUrl}/checkout/${encodeURIComponent(orderNsu)}` : `https://checkout.infinitepay.io/mock/${orderNsu}`,
        slug: `link-${orderNsu.slice(-8)}`,
      });
    }

    const checkoutMatch = req.url.match(/^\/checkout\/([^/?]+)(\/pagar)?$/);
    if (checkoutMatch) {
      const orderNsu = decodeURIComponent(checkoutMatch[1]);
      const link = links.get(orderNsu);
      if (!link) return sendHtml(404, "<h1>Checkout nao encontrado</h1>");
      if (!checkoutMatch[2] && req.method === "GET") return sendHtml(200, checkoutPage(orderNsu, link, appBaseUrl));
      if (!checkoutMatch[2] || req.method !== "POST") return sendHtml(405, "<h1>Metodo nao suportado</h1>");

      // "Pagamento aprovado": registra para o payment_check, avisa o app e volta para o site.
      const captureMethod = body?.method === "credit_card" ? "credit_card" : "pix";
      const transactionNsu = `tx-${rand()}`;
      const invoiceSlug = `inv-${rand()}`;
      // No cartao a InfinitePay cobra juros do comprador: paid_amount > amount (visto em producao).
      const paidAmount = captureMethod === "credit_card" ? Math.round(link.amount * 1.044) : link.amount;
      const receiptUrl = `https://recibo.infinitepay.io/${invoiceSlug}`;
      payments.push({ order_nsu: orderNsu, transaction_nsu: transactionNsu, slug: invoiceSlug, amount: link.amount, paid_amount: paidAmount, capture_method: captureMethod });

      if (!dropWebhooks && appBaseUrl) {
        const query = webhookToken ? `?token=${encodeURIComponent(webhookToken)}` : "";
        try {
          const response = await fetch(`${appBaseUrl}/api/payments/infinitepay/webhook${query}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              invoice_slug: invoiceSlug,
              amount: link.amount,
              paid_amount: paidAmount,
              installments: 1,
              capture_method: captureMethod,
              transaction_nsu: transactionNsu,
              order_nsu: orderNsu,
              receipt_url: receiptUrl,
              items: link.items,
            }),
          });
          webhookDeliveries.push({ orderNsu, status: response.status, body: await response.text() });
        } catch (error) {
          webhookDeliveries.push({ orderNsu, status: 0, body: String(error?.message ?? error) });
        }
      } else {
        webhookDeliveries.push({ orderNsu, status: null, body: "webhook descartado de proposito" });
      }

      const params = new URLSearchParams({
        orderId: orderNsu.replace(/^casamento_/, ""),
        order_nsu: orderNsu,
        transaction_nsu: transactionNsu,
        slug: invoiceSlug,
        capture_method: captureMethod,
        receipt_url: receiptUrl,
      });
      res.writeHead(303, { Location: `${appBaseUrl}/pagamento/sucesso?${params}` });
      return res.end();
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
    webhookDeliveries,
    listen(port) {
      selfUrl = `http://127.0.0.1:${port}`;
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
    /** Simula webhook que nunca chega (o site precisa reconciliar pelo payment_check). */
    setDropWebhooks(value) {
      dropWebhooks = Boolean(value);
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
      dropWebhooks = false;
    },
  };
}
