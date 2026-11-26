import { CHECKOUT_PATH, type CheckoutResult } from "../../../shared/checkout";
import { getCart } from "./cart";

export async function openCheckout(
  signal: AbortSignal,
  showCart: () => Promise<void>,
): Promise<CheckoutResult> {
  const url = new URL(CHECKOUT_PATH, window.location.origin);
  if (url.protocol !== "https:")
    throw new Error("Checkout is available on the installed HTTPS storefront.");

  let itemCount: number;
  try {
    ({ itemCount } = await getCart(signal));
  } catch {
    signal.throwIfAborted();
    return { status: "unavailable" };
  }
  signal.throwIfAborted();
  if (itemCount === 0) return { status: "empty" };

  await showCart();
  signal.throwIfAborted();
  // Separate the new tab from Roman before checkout can load or redirect.
  const tab = window.open("about:blank", "_blank");
  if (!tab) return { status: "blocked" };
  try {
    tab.opener = null;
    tab.location.replace(url.href);
  } catch (error) {
    tab.close();
    throw error;
  }
  // COOP may sever the handle after navigation; closed is not a load receipt.
  return { status: "opened" };
}
