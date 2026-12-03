import { authenticate } from "./shopify.server";

// Merchant-console access includes service-wide quota editing. Keep these
// development shops independent of the customer-facing storefront allowlist.
const merchantAdminShops = new Set([
  "hd-dev-multi.myshopify.com",
  "hd-dev-single.myshopify.com",
]);

export async function authenticateMerchantAdmin(request: Request) {
  const context = await authenticate.admin(request);
  if (!merchantAdminShops.has(context.session.shop)) {
    throw new Response("Merchant access requires an authorized shop.", {
      status: 403,
      headers: { "Cache-Control": "no-store" },
    });
  }
  return context;
}
