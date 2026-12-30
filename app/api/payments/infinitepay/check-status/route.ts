import { revalidateTag } from "next/cache";
import { NextResponse } from "next/server";
import { z } from "zod";

import { ORDERS_TAG } from "@/lib/orders";
import {
  markOrderPaid,
  PaymentCheckUnavailableError,
  verifyInfinitePayPayment,
} from "@/lib/payment-confirmation";
import { getPrisma, withPrismaRetry } from "@/lib/prisma";

export const runtime = "nodejs";
export const preferredRegion = "gru1";

const optionalId = z.string().trim().min(1).max(200).optional();

const schema = z.object({
  publicId: optionalId,
  orderNsu: optionalId,
  // Vem do redirect da InfinitePay para /pagamento/sucesso. So e usado para CONSULTAR
  // a InfinitePay junto com o order_nsu do proprio pedido; nunca e confiado diretamente.
  transactionNsu: optionalId,
  slug: optionalId,
});

function pickString(...values: unknown[]) {
  return values.find((value): value is string => typeof value === "string" && value.trim() !== "");
}

/**
 * Reconciliacao manual para quando o webhook nao chega. Nunca rebaixa um pedido:
 * so muda o status quando a InfinitePay confirma o pagamento.
 */
export async function POST(request: Request) {
  try {
    const rawBody = await request.json().catch(() => ({}));
    const payload = schema.parse({
      publicId: pickString(rawBody?.publicId, rawBody?.orderId),
      orderNsu: pickString(rawBody?.orderNsu, rawBody?.order_nsu),
      transactionNsu: pickString(rawBody?.transactionNsu, rawBody?.transaction_nsu),
      slug: pickString(rawBody?.slug, rawBody?.invoiceSlug, rawBody?.invoice_slug),
    });

    if (!payload.publicId && !payload.orderNsu) {
      return NextResponse.json({ error: { code: "INVALID_REQUEST", message: "Informe publicId ou orderNsu para reconciliar." } }, { status: 400 });
    }

    const prisma = getPrisma();
    const findOrder = () =>
      prisma.order.findFirst({
        where: payload.publicId ? { publicId: payload.publicId } : { providerOrderNsu: payload.orderNsu },
      });
    const order = await withPrismaRetry(findOrder);

    if (!order || !order.providerOrderNsu) {
      return NextResponse.json({ error: { code: "ORDER_NOT_FOUND", message: "Pedido nao encontrado para reconciliacao." } }, { status: 404 });
    }

    const respond = (current: { publicId: string; status: string; paymentMethod: string | null }) =>
      NextResponse.json({
        publicId: current.publicId,
        status: current.status,
        paid: current.status === "paid",
        paymentMethod: current.paymentMethod,
      });

    if (order.status === "paid") {
      return respond(order);
    }

    // Pedido cujo link nem chegou a ser criado nao tem pagamento para reconciliar.
    if (order.status === "failed" || order.status === "canceled" || order.status === "expired") {
      return respond(order);
    }

    const verification = await verifyInfinitePayPayment(order, {
      transactionNsu: payload.transactionNsu ?? order.providerTransactionNsu,
      slug: payload.slug ?? order.providerSlug,
    });

    if (!verification.confirmed) {
      if (order.status === "checkout_created" && verification.reason !== "missing_reference") {
        // O convidado voltou do checkout, mas a InfinitePay ainda nao confirmou.
        const updated = await withPrismaRetry(() =>
          prisma.order.updateMany({ where: { id: order.id, status: "checkout_created" }, data: { status: "pending_payment" } }),
        );
        if (updated.count) revalidateTag(ORDERS_TAG, { expire: 0 });
      }
      return respond((await withPrismaRetry(findOrder)) ?? order);
    }

    await markOrderPaid({
      order,
      payment: verification.payment,
      source: "payment_check",
      providerPayload: {
        source: "payment_check",
        order_nsu: order.providerOrderNsu,
        transaction_nsu: verification.payment.transactionNsu,
        invoice_slug: verification.payment.slug,
        amount: verification.payment.chargedCents,
        paid_amount: verification.payment.paidCents,
        capture_method: verification.payment.captureMethod,
      },
    });

    return respond((await withPrismaRetry(findOrder)) ?? order);
  } catch (error) {
    if (error instanceof z.ZodError) {
      return NextResponse.json({ error: { code: "INVALID_REQUEST", message: "Pedido invalido para reconciliacao.", details: error.flatten() } }, { status: 400 });
    }
    if (error instanceof PaymentCheckUnavailableError) {
      console.error("InfinitePay indisponivel na reconciliacao.", error.cause);
      return NextResponse.json({ error: { code: "PAYMENT_CHECK_UNAVAILABLE", message: "Nao conseguimos consultar a InfinitePay agora. Tente novamente em alguns instantes." } }, { status: 502 });
    }
    console.error("Nao foi possivel verificar o pagamento.", error);
    return NextResponse.json({ error: { code: "PAYMENT_CHECK_FAILED", message: "Nao foi possivel verificar o pagamento." } }, { status: 500 });
  }
}
