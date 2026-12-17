import { logger } from "./lib/logger.server";
import "@shopify/shopify-app-react-router/adapters/node";
import {
  ApiVersion,
  AppDistribution,
  shopifyApp,
} from "@shopify/shopify-app-react-router/server";
import { PrismaSessionStorage } from "@shopify/shopify-app-session-storage-prisma";
import prisma from "./db.server";
import { upsertShopOnInstall } from "./models/shop.server";

const shopify = shopifyApp({
  apiKey: process.env.SHOPIFY_API_KEY,
  apiSecretKey: process.env.SHOPIFY_API_SECRET || "",
  apiVersion: ApiVersion.October26,
  scopes: process.env.SCOPES?.split(","),
  appUrl: process.env.SHOPIFY_APP_URL || "",
  authPathPrefix: "/auth",
  sessionStorage: new PrismaSessionStorage(prisma),
  distribution: AppDistribution.AppStore,
  // One online token per staff member, so we know who is acting (audit, roles).
  // The shop's offline token is still stored and used by background jobs (unauthenticated.admin).
  useOnlineTokens: true,
  future: {
    expiringOfflineAccessTokens: true,
  },
  hooks: {
    // Runs on install, reinstall and new offline tokens. A failure must not block login:
    // the app.tsx loader retries when the Shop row is missing or marked uninstalled.
    afterAuth: async ({ session, admin }) => {
      try {
        await upsertShopOnInstall(admin, session.shop);
      } catch (error) {
        // The Shopify library throws Responses (e.g. 401 while tokens are being exchanged): log the status,
        // a Response serialises to {}.
        const detail = error instanceof Response ? `HTTP ${error.status} response` : error;
        logger.error({ shop: session.shop, error: detail }, "afterAuth shop upsert failed");
      }
    },
  },
  ...(process.env.SHOP_CUSTOM_DOMAIN
    ? { customShopDomains: [process.env.SHOP_CUSTOM_DOMAIN] }
    : {}),
});

export default shopify;
export const apiVersion = ApiVersion.October26;
export const addDocumentResponseHeaders = shopify.addDocumentResponseHeaders;
export const authenticate = shopify.authenticate;
export const unauthenticated = shopify.unauthenticated;
export const login = shopify.login;
export const registerWebhooks = shopify.registerWebhooks;
export const sessionStorage = shopify.sessionStorage;
