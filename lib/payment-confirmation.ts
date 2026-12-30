import { Prisma, type Order } from "@prisma/client";
import { revalidatePath, revalidateTag } from "next/cache";

import { buildGiftPaidEmail, sendGiftStatusEmail } from "@/lib/gift-email";
import { checkInfinitePayPayment } from "@/lib/infinitepay";
import { ORDERS_TAG } from "@/lib/orders";
import { getPrisma, withPrismaRetry } from "@/lib/prisma";

/**
 * Confirmacao de pagamento compartilhada pelo webhook e pela reconciliacao manual.
 *
 * O webhook da InfinitePay nao e assinado, entao nada e marcado como pago so com base
 * no que chegou na requisicao: o pagamento e sempre confirmado via payment_check
 * (que exige order_nsu + transaction_nsu + slug da fatura) e o valor cobrado precisa
 * cobrir o total do pedido.
 */

export class PaymentCheckUnavailableError extends Error {
  constructor(cause: unknown) {
    super("Nao foi possivel consultar a InfinitePay agora.");
    this.name = "PaymentCheckUnavailableError";
    this.cause = cause;
  }
}

export type PaymentReference = {
  transactionNsu?: string | null;
  slug?: string | null;
};

export type VerifiedPayment = {
  transactionNsu: string;
  slug: string;
  chargedCents: number;
  paidCents: number;
  captureMethod: string | null;
  installments: number | null;
};

export type VerificationResult =
  | { confirmed: true; payment: VerifiedPayment }
  | { confirmed: false; reason: "missing_reference" | "not_paid" | "amount_mismatch" };

export async function verifyInfinitePayPayment(
  order: Pick<Order, "providerOrderNsu" | "subtotalCents">,
  reference: PaymentReference,
): Promise<VerificationResult> {
  const transactionNsu = reference.transactionNsu?.trim();
  const slug = reference.slug?.trim();

  if (!order.providerOrderNsu || !transactionNsu || !slug) {
    return { confirmed: false, reason: "missing_reference" };
  }

  let payment: Awaited<ReturnType<typeof checkInfinitePayPayment>>;
  try {
    payment = await checkInfinitePayPayment({
      // Sempre o order_nsu do proprio pedido: uma transacao de outro pedido nao confirma este.
      orderNsu: order.providerOrderNsu,
      transactionNsu,
      slug,
    });
  } catch (error) {
    throw new PaymentCheckUnavailableError(error);
  }

  if (payment.success === false || payment.paid !== true) {
    return { confirmed: false, reason: "not_paid" };
  }

  // `amount` e o valor do pedido na InfinitePay; `paid_amount` pode ser maior (juros/taxa do cartao).
  const chargedCents = payment.amount ?? payment.paid_amount ?? 0;
  if (chargedCents < order.subtotalCents) {
    return { confirmed: false, reason: "amount_mismatch" };
  }

  return {
    confirmed: true,
    payment: {
      transactionNsu,
      slug,
      chargedCents,
      paidCents: payment.paid_amount ?? chargedCents,
      captureMethod: payment.capture_method ?? null,
      installments: payment.installments ?? null,
    },
  };
}

export type MarkPaidResult =
  | { outcome: "paid"; orderId: string }
  | { outcome: "already_processed"; orderId: string };

function isUniqueViolationOn(error: unknown, field: string) {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2002") {
    return false;
  }
  const target = error.meta?.target;
  return Array.isArray(target) ? target.includes(field) : String(target ?? "").includes(field);
}

/**
 * Grava o evento de pagamento e marca o pedido como pago na MESMA transacao: se o
 * update do pedido falhar, o evento nao fica gravado e um reenvio do webhook volta a
 * processar o pagamento em vez de ser descartado como duplicado.
 */
export async function markOrderPaid(input: {
  order: Pick<Order, "id">;
  payment: VerifiedPayment;
  receiptUrl?: string | null;
  source: "webhook" | "payment_check";
  providerPayload: Prisma.InputJsonValue;
}): Promise<MarkPaidResult> {
  const prisma = getPrisma();
  const { order, payment } = input;

  let newlyPaid = false;
  try {
    newlyPaid = await withPrismaRetry(() =>
      prisma.$transaction(async (tx) => {
        await tx.paymentEvent.create({
          data: {
            orderId: order.id,
            providerEventId: payment.transactionNsu,
            // Mantem o formato antigo (transaction_nsu puro) para deduplicar eventos ja gravados.
            dedupeKey: payment.transactionNsu,
            providerPayload: input.providerPayload,
            status: input.source === "webhook" ? "received" : "reconciled",
            processedAt: new Date(),
          },
        });

        const updated = await tx.order.updateMany({
          where: { id: order.id, status: { not: "paid" } },
          data: {
            status: "paid",
            paidCents: payment.paidCents,
            paymentMethod: payment.captureMethod ?? undefined,
            providerSlug: payment.slug,
            providerTransactionNsu: payment.transactionNsu,
            receiptUrl: input.receiptUrl ?? undefined,
            paidAt: new Date(),
          },
        });

        // count 0: o pedido ja estava pago por outra transacao. O evento fica registrado
        // para auditoria, mas o pagamento original nao e sobrescrito.
        return updated.count === 1;
      }),
    );
  } catch (error) {
    if (isUniqueViolationOn(error, "dedupeKey")) {
      // Esta transacao ja foi processada (reenvio do webhook ou reconciliacao anterior).
      if (input.receiptUrl) {
        // O webhook tardio traz o recibo que a reconciliacao nao tem.
        await withPrismaRetry(() =>
          prisma.order.updateMany({
            where: { id: order.id, providerTransactionNsu: payment.transactionNsu, receiptUrl: null },
            data: { receiptUrl: input.receiptUrl },
          }),
        );
      }
      return { outcome: "already_processed", orderId: order.id };
    }
    throw error;
  }

  if (!newlyPaid) {
    console.warn(
      `Pedido ${order.id} ja estava pago; transacao adicional ${payment.transactionNsu} registrada sem alterar o pedido.`,
    );
    return { outcome: "already_processed", orderId: order.id };
  }

  await sendPaidEmail(order.id);
  revalidateTag(ORDERS_TAG, { expire: 0 });
  revalidatePath("/admin/presentes");
  return { outcome: "paid", orderId: order.id };
}

async function sendPaidEmail(orderId: string) {
  try {
    const prisma = getPrisma();
    const order = await withPrismaRetry(() =>
      prisma.order.findUniqueOrThrow({ where: { id: orderId }, include: { items: true } }),
    );
    await sendGiftStatusEmail(
      buildGiftPaidEmail({
        publicId: order.publicId,
        guestName: order.guestName,
        guestEmail: order.guestEmail,
        subtotalCents: order.subtotalCents,
        paidCents: order.paidCents,
        paymentMethod: order.paymentMethod,
        receiptUrl: order.receiptUrl,
        items: order.items.map((item) => ({
          title: item.titleSnapshot,
          quantity: item.quantity,
          lineTotalCents: item.lineTotalCents,
        })),
      }),
    );
  } catch (emailError) {
    console.error("Nao foi possivel enviar email de confirmacao do presente.", emailError);
  }
}
