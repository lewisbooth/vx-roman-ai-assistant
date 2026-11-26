export const CHECKOUT_PATH = "/checkout";

export interface CheckoutResult {
  status: "opened" | "blocked" | "empty" | "unavailable";
}

export function parseCheckoutCall(input: unknown): Record<string, never> {
  if (
    !input ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    Object.keys(input).length
  )
    throw new Error(
      "Checkout takes no URL, payment details or other arguments.",
    );
  return {};
}

export function parseCheckoutResult(input: unknown): CheckoutResult {
  if (
    !input ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    Object.keys(input).length !== 1 ||
    !("status" in input) ||
    (input.status !== "opened" &&
      input.status !== "blocked" &&
      input.status !== "empty" &&
      input.status !== "unavailable")
  )
    throw new Error("The checkout handoff was not confirmed.");
  return { status: input.status };
}

export const checkoutToolDefinition = {
  type: "function" as const,
  name: "open_checkout",
  description:
    "For requested checkout, read the current cart. With items, show Roman Cart and request this store's fixed /checkout in a new tab. opened confirms a navigation request only; blocked leaves Continue to checkout in Cart. empty confirms no items; unavailable means the cart could not be verified. Neither opens a tab. No cart mutation, payment, order or session closure.",
  strict: true,
  parameters: {
    type: "object",
    properties: {},
    required: [],
    additionalProperties: false,
  },
};
