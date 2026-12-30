// Carrinho de presentes salvo no localStorage do convidado.
//
// Ao abrir o checkout, guardamos quais itens foram para aquele pedido. Quando a tela de
// retorno do pagamento confirma que o pedido foi pago, esses itens saem do carrinho
// (desistir do checkout mantem o carrinho como estava).

export type CartItem = { giftId: string; quantity: number };

export const CART_STORAGE_KEY = "casamento-cart-v1";
const PENDING_CHECKOUTS_KEY = "casamento-cart-pending-v1";
const MAX_PENDING_CHECKOUTS = 10;

type PendingCheckout = { orderPublicId: string; items: CartItem[] };

function isCartItem(value: unknown): value is CartItem {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as CartItem).giftId === "string" &&
    typeof (value as CartItem).quantity === "number"
  );
}

function readJson(key: string): unknown {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export function parseCart(raw: string | null): CartItem[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter(isCartItem) : [];
  } catch {
    return [];
  }
}

export function readCartStorage(): CartItem[] {
  if (typeof window === "undefined") return [];
  try {
    return parseCart(window.localStorage.getItem(CART_STORAGE_KEY));
  } catch {
    return [];
  }
}

function readPendingCheckouts(): PendingCheckout[] {
  const parsed = readJson(PENDING_CHECKOUTS_KEY);
  if (!Array.isArray(parsed)) return [];
  return parsed.filter(
    (entry): entry is PendingCheckout =>
      typeof entry?.orderPublicId === "string" && Array.isArray(entry?.items) && entry.items.every(isCartItem),
  );
}

/** Lembra quais itens do carrinho foram para o pedido recem-criado. */
export function rememberPendingCheckout(orderPublicId: string, items: CartItem[]) {
  if (typeof window === "undefined") return;
  try {
    const others = readPendingCheckouts().filter((entry) => entry.orderPublicId !== orderPublicId);
    const next = [...others, { orderPublicId, items }].slice(-MAX_PENDING_CHECKOUTS);
    window.localStorage.setItem(PENDING_CHECKOUTS_KEY, JSON.stringify(next));
  } catch {
    // localStorage indisponivel (modo privado etc.): o carrinho so nao sera limpo sozinho.
  }
}

/**
 * Pedido confirmado como pago: tira do carrinho os itens comprados nele.
 * Nao faz nada para pedidos que nao sairam deste navegador.
 */
export function settlePaidCheckout(orderPublicId: string) {
  if (typeof window === "undefined") return;
  try {
    const pending = readPendingCheckouts();
    const paid = pending.find((entry) => entry.orderPublicId === orderPublicId);
    if (!paid) return;

    const remaining = readCartStorage()
      .map((item) => {
        const bought = paid.items.find((entry) => entry.giftId === item.giftId)?.quantity ?? 0;
        return { ...item, quantity: item.quantity - bought };
      })
      .filter((item) => item.quantity > 0);

    window.localStorage.setItem(CART_STORAGE_KEY, JSON.stringify(remaining));
    window.localStorage.setItem(
      PENDING_CHECKOUTS_KEY,
      JSON.stringify(pending.filter((entry) => entry.orderPublicId !== orderPublicId)),
    );
  } catch {
    // localStorage indisponivel: nada a fazer.
  }
}
