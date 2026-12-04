import "@shopify/shopify-api/adapters/web-api";
import { ApiVersion, shopifyApi, WebhookType } from "@shopify/shopify-api";
import prisma from "../db.server";
import { lockSqlResource } from "../sql-lock.server";
import { OFFLINE_SESSION_ID_PREFIX } from "../storefront-installation.server";
import { withBoundedWebhookBody } from "./body.server";

type InstallationTopic = "APP_UNINSTALLED" | "APP_SCOPES_UPDATE";
type InstallationEvent = {
  shop: string;
  id: string;
  at: Date;
} & ({ topic: "APP_UNINSTALLED" } | { topic: "APP_SCOPES_UPDATE"; scope: string });

let api: ReturnType<typeof shopifyApi> | undefined;
const shopDomain = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$/;
const timestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

function deliveryDate(value: unknown) {
  if (typeof value !== "string" || !timestamp.test(value)) throw new Response(null, { status: 400 });
  const at = new Date(value);
  if (!Number.isFinite(at.getTime()) || at.getTime() > Date.now() + 5 * 60_000)
    throw new Response(null, { status: 400 });
  return at;
}

async function verifyInstallationEvent(request: Request, topic: InstallationTopic): Promise<InstallationEvent> {
  let rawBody: string;
  try {
    rawBody = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await request.arrayBuffer());
  } catch {
    throw new Response(null, { status: 400 });
  }
  // The React Router authenticator also refreshes the offline token. An
  // uninstall must take effect even if Shopify has already revoked that token.
  api ??= shopifyApi({
    apiKey: process.env.SHOPIFY_API_KEY!,
    apiSecretKey: process.env.SHOPIFY_API_SECRET!,
    hostName: new URL(process.env.SHOPIFY_APP_URL!).host,
    apiVersion: ApiVersion.July26,
    isEmbeddedApp: true,
    _logDisabledFutureFlags: false,
  });
  const check = await api.webhooks.validate({ rawBody, rawRequest: request });
  if (!check.valid) throw new Response(null, { status: 401 });
  if (
    check.webhookType !== WebhookType.Webhooks ||
    check.topic !== topic ||
    !shopDomain.test(check.domain)
  ) throw new Response(null, { status: 400 });

  const id = check.eventId ?? check.webhookId;
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new Response(null, { status: 400 });
  let payload: unknown;
  try { payload = JSON.parse(rawBody); }
  catch { throw new Response(null, { status: 400 }); }
  if (!payload || typeof payload !== "object" || Array.isArray(payload))
    throw new Response(null, { status: 400 });
  const fields = payload as Record<string, unknown>;

  if (topic === "APP_UNINSTALLED") {
    // Use the signed body shop domain when supplied. Test and minimal payloads
    // may omit it. The Shop's updated_at is not the uninstall time.
    if (
      (fields.myshopify_domain != null && fields.myshopify_domain !== check.domain) ||
      typeof fields.id !== "number" || !Number.isFinite(fields.id) || fields.id <= 0 ||
      "current" in fields
    ) throw new Response(null, { status: 400 });
    return { topic, id, shop: check.domain, at: deliveryDate(check.triggeredAt) };
  }
  const current = fields.current;
  if (
    typeof fields.shop_id !== "string" || !/^gid:\/\/shopify\/Shop\/\d+$/.test(fields.shop_id) ||
    !Array.isArray(current) ||
    !current.every((value) => typeof value === "string" && /^[a-z][a-z0-9_]*$/.test(value))
  ) throw new Response(null, { status: 400 });
  return { topic, id, shop: check.domain, at: deliveryDate(fields.updated_at), scope: current.join(",") };
}

async function applyInstallationEvent(event: InstallationEvent) {
  const { shop, id, at } = event;
  await prisma.$transaction(async (tx) => {
    await lockSqlResource(tx, `RomanShopInstallation:${shop}`);
    const state = await tx.shopifyInstallationState.findUnique({ where: { shop } });
    if (event.topic === "APP_UNINSTALLED") {
      if (id === state?.uninstallId || (state?.uninstalledAt && at <= state.uninstalledAt)) return;
      const update = { uninstalledAt: at, uninstallId: id };
      await tx.shopifyInstallationState.upsert({ where: { shop }, create: { shop, ...update }, update });
      if (!state?.authorizedAt || at >= state.authorizedAt) await tx.session.deleteMany({ where: { shop } });
      return;
    }
    if (
      id === state?.scopeEventId ||
      (state?.scopeUpdatedAt && at < state.scopeUpdatedAt) ||
      (state?.uninstalledAt && (!state.authorizedAt || at <= state.uninstalledAt || state.authorizedAt <= state.uninstalledAt)) ||
      (state?.authorizedAt && at < state.authorizedAt)
    ) return;
    // Equal timestamps can occur when two events use lower precision than SQL.
    // Keep only grants both deliveries agree on until a newer authoritative event.
    const scope = state?.scopeUpdatedAt?.getTime() === at.getTime()
      ? event.scope.split(",").filter((value) => state.scope?.split(",").includes(value)).join(",")
      : event.scope;
    const update = { scopeUpdatedAt: at, scopeEventId: id, scope };
    await tx.shopifyInstallationState.upsert({ where: { shop }, create: { shop, ...update }, update });
  });
}

export async function handleInstallationWebhook(request: Request, topic: InstallationTopic) {
  if (request.method !== "POST") throw new Response(null, { status: 405, headers: { Allow: "POST" } });
  return withBoundedWebhookBody(request, async (bounded) => {
    await applyInstallationEvent(await verifyInstallationEvent(bounded, topic));
    return new Response();
  });
}

export async function recordInstallationAuthorization(shop: string, accessToken: string, authorizedAt: Date) {
  await prisma.$transaction(async (tx) => {
    await lockSqlResource(tx, `RomanShopInstallation:${shop}`);
    const state = await tx.shopifyInstallationState.findUnique({ where: { shop } });
    if (
      (state?.authorizedAt && authorizedAt <= state.authorizedAt) ||
      (state?.uninstalledAt && authorizedAt <= state.uninstalledAt)
    ) return;
    // A webhook or another token exchange may have won after the SDK saved
    // the session. Only the exact current offline grant can reopen the shop.
    const session = await tx.session.findUnique({
      where: { id: OFFLINE_SESSION_ID_PREFIX + shop, shop, isOnline: false },
      select: { accessToken: true },
    });
    if (!session || session.accessToken !== accessToken) return;
    await tx.shopifyInstallationState.upsert({
      where: { shop }, create: { shop, authorizedAt }, update: { authorizedAt },
    });
  });
}
