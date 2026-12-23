import { logger } from "../lib/logger.server";
import { Prisma } from "@prisma/client";
import type { AdminApiContext } from "@shopify/shopify-app-react-router/server";
import db from "../db.server";
import { unauthenticated } from "../shopify.server";
import { ShopifyThrottled } from "../shopify/client.server";
import { getDraftForReconcile } from "../shopify/draft-orders.server";
import { getVariantPrices } from "../shopify/products.server";
import type { SystemActor } from "../models/actor";
import { attentionItems } from "../models/attention";
import { clearAttention, raise } from "../models/attention.server";
import { audit } from "../models/audit.server";
import { TRANSITIONS } from "../models/quote.server";
import { markOrdered } from "../models/webhooks.server";
import { checkB2b, isInstalled } from "../models/shop.server";
import type { SyncJob } from "../models/sync.server";
import { linesKey } from "../models/pricing";
import { lineProblems } from "../models/version.server";
import { enqueue, getBoss } from "./queue.server";

// M4.3: the nightly safety net for webhooks Shopify never delivered (or we lost). It compares each
// open quote with its draft order and does what the webhook would have done, or flags it.

type Deps = { getAdmin: (shop: string) => Promise<AdminApiContext> };
const defaultDeps: Deps = { getAdmin: async (shop) => (await unauthenticated.admin(shop)).admin };

// Open quotes with a draft order (a revision keeps the last sent version's draft order until it is approved).
const ORDERABLE: readonly string[] = TRANSITIONS.order;
const SPREAD_SECONDS = 1800;
const STUCK_MS = 60 * 60_000;

// 03:00 UTC: one reconcile job per installed shop, spread over 30 minutes (Shopify rate limits).
const runReconcileAll = async () => {
  const shops = await db.shop.findMany({ where: { uninstalledAt: null }, select: { id: true }, orderBy: { id: "asc" } });
  for (const [index, shop] of shops.entries()) {
    await enqueue("reconcile", { shop: shop.id }, {
      singletonKey: `reconcile:${shop.id}`,
      startAfter: Math.floor((index * SPREAD_SECONDS) / shops.length),
    }).catch((error: unknown) => logger.warn({ shop: shop.id, error: String(error) }, "reconcile not queued (already queued?)"));
  }
  logger.info({ shops: shops.length }, "reconcile fanned out");
};

type OpenQuote = Prisma.QuoteGetPayload<{ include: { versions: { include: { lines: true } } } }>;
type Outcome = "ok" | "ordered" | "deleted" | "changed" | "skipped";

const checkQuote = async (admin: AdminApiContext, shop: string, quote: OpenQuote): Promise<Outcome> => {
  const actor: SystemActor = { type: "SYSTEM", shop, reason: "reconcile" };
  const draftOrderId = quote.draftOrderId;
  if (!draftOrderId) return "skipped";
  const draft = await getDraftForReconcile(admin, draftOrderId);

  return db.$transaction(async (tx) => {
    // Re-read inside the transaction: a webhook or sync may have changed it meanwhile.
    const current = await tx.quote.findFirst({ where: { id: quote.id, shop } });
    if (!current || current.draftOrderId !== draftOrderId || !ORDERABLE.includes(current.status)) return "skipped";
    if (current.syncStatus === "QUEUED" || current.syncStatus === "SYNCING") return "skipped"; // our sync is writing it

    if (!draft) {
      // Missed draft_orders/delete (same as onDraftDelete).
      await tx.quote.update({ where: { id: quote.id }, data: { draftOrderId: null, syncedVersionId: null, syncStatus: "NEEDS_ATTENTION" } });
      await raise(tx, shop, quote.id, { code: "DRAFT_DELETED" });
      await audit(tx, actor, quote.id, "attention.raised", { code: "DRAFT_DELETED", via: "reconcile" });
      return "deleted";
    }
    if (draft.status === "COMPLETED" && draft.order) {
      // Missed draft_orders/update on completion (same as onDraftUpdate).
      await markOrdered(tx, actor, current, { orderId: draft.order.id, note: draft.note2, via: "reconcile" });
      return "ordered";
    }
    // This state of the draft order was already seen (its webhook, our own sync, or an earlier run):
    // a change in it was flagged then and maybe resolved since ("Keep Shopify's version"); don't flag it again.
    const draftUpdatedAt = new Date(draft.updatedAt);
    if (current.shopifyUpdatedAt && draftUpdatedAt <= current.shopifyUpdatedAt) return "ok";
    const synced = quote.versions.find((version) => version.id === current.syncedVersionId);
    if (!synced) return "ok";
    // M12.4: only the chosen lines are in the draft order.
    const ours = linesKey(synced.lines.filter((line) => line.selected).map((line) => ({ ...line, title: line.titleSnapshot })));
    const theirs = linesKey(
      draft.lineItems.nodes.map((line) => ({ variantId: line.variant?.id ?? null, title: line.title, quantity: line.quantity })),
    );
    if (ours === theirs) return "ok";
    const known = attentionItems(current.attention).find((item) => item.code === "CHANGED_IN_SHOPIFY");
    if (known?.data?.theirs === theirs) return "ok"; // already flagged, nothing new
    await tx.quote.update({ where: { id: quote.id }, data: { syncStatus: "NEEDS_ATTENTION", shopifyUpdatedAt: draftUpdatedAt } });
    await raise(tx, shop, quote.id, { code: "CHANGED_IN_SHOPIFY", data: { ours, theirs } });
    await audit(tx, actor, quote.id, "attention.raised", { code: "CHANGED_IN_SHOPIFY", via: "reconcile" });
    return "changed";
  });
};

// Scenario 3 after send: stock fell below a SENT quote's quantities → Needs attention (a warning;
// the buyer can still check out). Cleared again once stock is back.
const checkStock = async (admin: AdminApiContext, shop: string, quote: OpenQuote) => {
  const version = quote.versions.find((item) => item.id === quote.currentVersionId);
  if (quote.status !== "SENT" || !version?.lines.length) return false;
  const variantIds = [...new Set(version.lines.flatMap((line) => (line.variantId ? [line.variantId] : [])))];
  const prices = await getVariantPrices(admin, variantIds, quote.companyLocationId);
  const short = version.lines.filter((line) => {
    if (!line.variantId) return false; // custom lines have no stock
    const price = prices.get(line.variantId);
    return price !== undefined && lineProblems(price, line.quantity, quote.currencyCode).includes("OUT_OF_STOCK");
  });
  const flagged = attentionItems(quote.attention).some((item) => item.code === "OUT_OF_STOCK");
  if (short.length === 0) {
    // `quote` was read when the run started: clear from the attention as it is now.
    if (flagged) await db.$transaction((tx) => clearAttention(tx, shop, quote.id, ["OUT_OF_STOCK"]));
    return false;
  }
  if (flagged) return false; // already told; don't email every night
  await db.$transaction(async (tx) => {
    await raise(tx, shop, quote.id, { code: "OUT_OF_STOCK", message: short.map((line) => line.titleSnapshot).join(", ") });
    await audit(tx, { type: "SYSTEM", shop, reason: "reconcile" }, quote.id, "attention.raised", { code: "OUT_OF_STOCK", via: "reconcile" });
  });
  return true;
};

const runReconcileShop = async (shop: string, deps: Deps = defaultDeps) => {
  if (!(await isInstalled(shop))) {
    logger.info({ shop }, "reconcile skipped: shop not installed");
    return;
  }
  const admin = await deps.getAdmin(shop);
  await checkB2b(admin, shop); // M5.3: daily check that the store still has B2B (sets or clears the banner)
  await getBoss(); // notify and enqueue send jobs inside transactions (see enqueue)
  const quotes = await db.quote.findMany({
    where: { shop, draftOrderId: { not: null }, status: { in: [...ORDERABLE] } },
    include: { versions: { include: { lines: true } } },
  });

  const counts: Record<Outcome | "failed" | "lowStock", number> = { ok: 0, ordered: 0, deleted: 0, changed: 0, skipped: 0, failed: 0, lowStock: 0 };
  for (const quote of quotes) {
    try {
      const outcome = await checkQuote(admin, shop, quote);
      counts[outcome]++;
      if (outcome === "ok" && (await checkStock(admin, shop, quote))) counts.lowStock++;
    } catch (error) {
      if (error instanceof ShopifyThrottled) throw error; // pg-boss retries the whole shop later (all steps are safe to repeat)
      counts.failed++;
      logger.warn({ shop, quoteId: quote.id, error: error instanceof Error ? error.message : String(error) }, "reconcile: quote check failed");
    }
  }

  // Syncs claimed over an hour ago whose job is gone: queue them again (the claim and the tag
  // lookup prevent a second draft order).
  const stuck = await db.quote.findMany({
    where: { shop, syncStatus: "SYNCING", syncClaimedAt: { lt: new Date(Date.now() - STUCK_MS) } },
    select: { id: true },
  });
  for (const { id } of stuck) {
    const job: SyncJob = { shop, quoteId: id, op: "upsert" };
    await enqueue("sync-draft-order", job, { singletonKey: id }).catch((error: unknown) =>
      logger.warn({ shop, quoteId: id, error: String(error) }, "reconcile: stuck sync not re-queued (a job exists)"),
    );
  }
  logger.info({ shop, checked: quotes.length, ...counts, stuck: stuck.length }, "reconcile done");
};

export { runReconcileAll, runReconcileShop };
