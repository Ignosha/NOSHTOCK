/** What Robinhood says actually happened to an order, read back from its own record. */
import { listOf, rhData } from "./robinhood";

export interface Fill {
  done: boolean;
  ok: boolean;
  text: string;
  quantity: number;
  price: number | null;
}

const DEAD = ["rejected", "failed", "cancelled", "canceled", "voided", "expired", "locate_failed"];

export function readFill(reply: any, id: string): Fill | null {
  const o = listOf(rhData(reply), ["orders", "results"]).find((x: any) => x?.id === id);
  if (!o) return null;
  const state = String(o.state ?? "unknown").toLowerCase();
  const quantity = Number(o.cumulative_quantity) || 0;
  const price = Number(o.average_price) > 0 ? Number(o.average_price) : null;
  const at = price == null ? "" : ` at $${price}`;
  if (state === "filled") return { done: true, ok: true, text: `filled ${quantity}${at}`, quantity, price };
  if (DEAD.includes(state) || state.includes("rest_cancelled"))
    return { done: true, ok: quantity > 0, text: quantity > 0 ? `partly filled ${quantity}${at}, the rest ${state}` : state, quantity, price };
  return { done: false, ok: true, text: state.replace(/_/g, " "), quantity, price };
}

/** Ask until the order is finished, for at most about 20 seconds. */
export async function confirmFill(read: () => Promise<any>, id: string, wait = 2_000, tries = 10): Promise<Fill | null> {
  let last: Fill | null = null;
  for (let i = 0; i < tries; i++) {
    // Market orders usually fill at once, so the first look comes early.
    await new Promise((r) => setTimeout(r, i === 0 ? Math.min(wait, 400) : wait));
    try {
      last = readFill(await read(), id) ?? last;
    } catch {
      // The order is already placed. Failing to read it back must never look like a failed order.
    }
    if (last?.done) return last;
  }
  return last;
}
