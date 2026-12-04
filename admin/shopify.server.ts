import "@shopify/shopify-app-react-router/adapters/node";
import { AsyncLocalStorage } from "node:async_hooks";
import {
  ApiVersion,
  AppDistribution,
  shopifyApp,
} from "@shopify/shopify-app-react-router/server";
import { PrismaSessionStorage } from "@shopify/shopify-app-session-storage-prisma";
import prisma from "./db.server";
import { recordInstallationAuthorization } from "./webhooks/installation.server";

const authStartedAt = new AsyncLocalStorage<Date>();

class InstallationSessionStorage extends PrismaSessionStorage<typeof prisma> {
  async loadSession(id: string) {
    const session = await super.loadSession(id);
    if (!session) return;
    const state = await prisma.shopifyInstallationState.findUnique({
      where: { shop: session.shop },
      select: { authorizedAt: true, uninstalledAt: true, scopeUpdatedAt: true, scope: true },
    });
    // An in-flight token refresh may have stored its result after revocation.
    // Only a new authenticated admin token exchange can reopen the installation.
    if (state?.uninstalledAt && (!state.authorizedAt || state.authorizedAt <= state.uninstalledAt)) return;
    if (!session.isOnline && state?.scopeUpdatedAt && (!state.authorizedAt || state.scopeUpdatedAt >= state.authorizedAt))
      session.scope = state.scope ?? "";
    return session;
  }
}

const shopify = shopifyApp({
  apiKey: process.env.SHOPIFY_API_KEY,
  apiSecretKey: process.env.SHOPIFY_API_SECRET || "",
  apiVersion: ApiVersion.July26,
  scopes: process.env.SCOPES?.split(",")
    .map((scope) => scope.trim())
    .filter(Boolean),
  appUrl: process.env.SHOPIFY_APP_URL || "",
  authPathPrefix: "/auth",
  sessionStorage: new InstallationSessionStorage(prisma),
  hooks: {
    afterAuth: async ({ session }) => {
      const startedAt = authStartedAt.getStore();
      if (startedAt && !session.isOnline && session.accessToken)
        await recordInstallationAuthorization(session.shop, session.accessToken, startedAt);
    },
  },
  distribution: AppDistribution.SingleMerchant,
  future: {
    expiringOfflineAccessTokens: true,
  },
  ...(process.env.SHOP_CUSTOM_DOMAIN
    ? { customShopDomains: [process.env.SHOP_CUSTOM_DOMAIN] }
    : {}),
});

export default shopify;
export const apiVersion = ApiVersion.July26;
export const addDocumentResponseHeaders = shopify.addDocumentResponseHeaders;
export const authenticate = {
  ...shopify.authenticate,
  admin: (request: Request) => authStartedAt.run(new Date(), () => shopify.authenticate.admin(request)),
};
export const unauthenticated = shopify.unauthenticated;
export const login = shopify.login;
export const registerWebhooks = shopify.registerWebhooks;
export const sessionStorage = shopify.sessionStorage;
