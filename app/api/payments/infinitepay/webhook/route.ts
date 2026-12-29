import { NextResponse } from "next/server";
import { z } from "zod";

import { getOptionalServerEnv } from "@/lib/env";
import {
  markOrderPaid,
  PaymentCheckUnavailableError,
  verifyInfinitePayPayment,
} from "@/lib/payment-confirmation";
import { getPrisma, withPrismaRetry } from "@/lib/prisma";

export const runtime = "nodejs";
export const preferredRegion = "gru1";

const webhookSchema = z.object({
  invoice_slug: z.string().optional(),
  amount: z.number().int().optional(),
  paid_amount: z.number().int().optional(),
  installments: z.number().int().optional(),
  capture_method: z.string().optional(),
  transaction_nsu: z.string().optional(),
  order_nsu: z.string().optional(),
  receipt_url: z.string().url().optional(),
});

// Qualquer resposta fora de 2xx faz a InfinitePay reenviar o webhook.
export async function POST(request: Request) {
  try {
    const env = getOptionalServerEnv();
    const url = new URL(request.url);
    if (env.INFINITEPAY_WEBHOOK_SECRET && url.searchParams.get("token") !== env.INFINITEPAY_WEBHOOK_SECRET) {
      return NextResponse.json({ error: { code: "INVALID_WEBHOOK_TOKEN", message: "Token do webhook invalido." } }, { status: 401 });
    }

    const rawPayload = await request.json().catch(() => null);
    if (rawPayload === null || typeof rawPayload !== "object") {
      return NextResponse.json({ error: { code: "INVALID_WEBHOOK_PAYLOAD", message: "Payload do webhook invalido." } }, { status: 400 });
    }
    const payload = webhookSchema.parse(rawPayload);
    if (!payload.order_nsu) {
      return NextResponse.json({ error: { code: "MISSING_ORDER_NSU", message: "Webhook sem order_nsu." } }, { status: 400 });
    }

    const prisma = getPrisma();
    const order = await withPrismaRetry(() =>
      prisma.order.findUnique({ where: { providerOrderNsu: payload.order_nsu } }),
    );
    if (!order) {
      return NextResponse.json({ error: { code: "ORDER_NOT_FOUND", message: "Pedido do webhook nao encontrado." } }, { status: 404 });
    }

    // Reenvio de um pagamento ja aplicado: responde rapido, sem consultar a InfinitePay.
    if (order.status === "paid" && payload.transaction_nsu && order.providerTransactionNsu === payload.transaction_nsu) {
      if (payload.receipt_url && !order.receiptUrl) {
        // Pago pela reconciliacao (que nao recebe recibo): o webhook tardio completa o link.
        await withPrismaRetry(() =>
          prisma.order.update({ where: { id: order.id }, data: { receiptUrl: payload.receipt_url } }),
        );
      }
      return NextResponse.json({ received: true, deduplicated: true });
    }

    const verification = await verifyInfinitePayPayment(order, {
      transactionNsu: payload.transaction_nsu,
      slug: payload.invoice_slug,
    });

    if (!verification.confirmed) {
      console.warn(`Webhook nao confirmado pela InfinitePay (${verification.reason}) para o pedido ${order.publicId}.`);
      return NextResponse.json(
        {
          error: {
            code: "PAYMENT_NOT_CONFIRMED",
            message: "Pagamento nao confirmado pela InfinitePay.",
            details: { reason: verification.reason },
          },
        },
        { status: 400 },
      );
    }

    const result = await markOrderPaid({
      order,
      payment: verification.payment,
      receiptUrl: payload.receipt_url,
      source: "webhook",
      providerPayload: payload,
    });

    return NextResponse.json({ received: true, deduplicated: result.outcome === "already_processed" });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return NextResponse.json({ error: { code: "INVALID_WEBHOOK_PAYLOAD", message: "Payload do webhook invalido.", details: error.flatten() } }, { status: 400 });
    }
    if (error instanceof PaymentCheckUnavailableError) {
      console.error("InfinitePay indisponivel ao confirmar webhook.", error.cause);
      return NextResponse.json({ error: { code: "PAYMENT_CHECK_UNAVAILABLE", message: error.message } }, { status: 502 });
    }
    console.error("Nao foi possivel processar o webhook da InfinitePay.", error);
    return NextResponse.json({ error: { code: "WEBHOOK_PROCESSING_FAILED", message: "Nao foi possivel processar o webhook." } }, { status: 500 });
  }
}
