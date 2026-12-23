import { logger } from "../lib/logger.server";
import type { AdminApiContext } from "@shopify/shopify-app-react-router/server";
import db from "../db.server";
import { getBoss } from "../jobs/queue.server";
import { unauthenticated } from "../shopify.server";
import { addDraftTags, getSubmittedDraft, quoteTag } from "../shopify/draft-orders.server";
import { getCompanyLocation } from "../shopify/companies.server";
import { Prisma } from "@prisma/client";
import type { SystemActor, WebhookActor } from "./actor";
import { clearAttention, raise } from "./attention.server";
import { notify } from "./notify.server";
import { audit } from "./audit.server";
import { type LineProblem, linesKey } from "./pricing";
import { createRequestedQuote } from "./quote-request.server";
import { type QuoteStatus, TRANSITIONS, transition } from "./quote.server";

// Shopify webhook payloads (REST shape: numeric ids, snake_case), only the fields we read.
type DraftOrderPayload = {
  id: number;
  status: "open" | "invoice_sent" | "completed";
  order_id: number | null;
  updated_at: string;
  note?: string | null;
  line_items: { variant_id: number | null; title: string; quantity: number }[];
};
type ProductPayload = { id: number; status?: string };
type GetAdmin = (shop: string) => Promise<AdminApiContext>;

const defaultGetAdmin: GetAdmin = async (shop) => (await unauthenticated.admin(shop)).admin;

const ACTIVE: QuoteStatus[] = ["DRAFT", "PENDING_APPROVAL", "APPROVED", "SENT"];
const ORDERABLE: readonly string[] = TRANSITIONS.order;
const gid = (type: string, id: number) => `gid://shopify/${type}/${id}`;
const webhookActor = (shop: string, topic: string): WebhookActor => ({ type: "WEBHOOK", shop, reason: topic });

// The version the draft order held when it was paid, from the note every sync writes ("Vendora Q-1001 v2",
// draftOrderInput): syncedVersionId is behind when Shopify took a sync whose answer we never got.
// Without that note (edited, or an imported draft order): the synced version.
const paidVersionId = async (
  tx: Prisma.TransactionClient,
  quote: { id: string; syncedVersionId: string | null },
  note: string | null | undefined,
) => {
  const versionNumber = /^Vendora \S+ v(\d{1,6})$/m.exec(note ?? "")?.[1];
  const version = versionNumber
    ? await tx.quoteVersion.findFirst({ where: { quoteId: quote.id, versionNumber: Number(versionNumber) }, select: { id: true } })
    : null;
  return version?.id ?? quote.syncedVersionId;
};

// Scenario 1: the quote's draft order was completed in Shopify. With a revision open, what was paid is
// the version in the draft order, so it is the current one again; the unapproved revision stays in history.
const markOrdered = async (
  tx: Prisma.TransactionClient,
  actor: WebhookActor | SystemActor,
  quote: { id: string; shop: string; status: string; currentVersionId: string | null; syncedVersionId: string | null; assignedToUserId: bigint | null },
  { orderId, note, via }: { orderId: string; note?: string | null; via?: string },
) => {
  await transition(tx, quote.shop, quote.id, "order", "ORDERED", { orderId });
  const paidId = await paidVersionId(tx, quote, note);
  if (paidId && (paidId !== quote.currentVersionId || paidId !== quote.syncedVersionId)) {
    await tx.quote.update({ where: { id: quote.id }, data: { currentVersionId: paidId, syncedVersionId: paidId } });
  }
  // A sync that failed because the draft order was already paid is no problem any more.
  await clearAttention(tx, quote.shop, quote.id, ["SYNC_FAILED", "RETRIES_EXHAUSTED", "INVOICE_FAILED"]);
  await tx.quote.updateMany({
    where: { id: quote.id, OR: [{ syncStatus: "FAILED" }, { syncStatus: "NEEDS_ATTENTION", attention: { equals: Prisma.DbNull } }] },
    data: { syncStatus: "SYNCED", syncError: null },
  });
  await audit(tx, actor, quote.id, "quote.ordered", { orderId, from: quote.status, ...(via ? { via } : {}) });
  await notify(tx, quote.shop, "quoteOrdered", { kind: "user", userId: quote.assignedToUserId }, { quoteId: quote.id });
};

const processWebhook = async (topic: string, shop: string, payload: unknown, getAdmin = defaultGetAdmin) => {
  logger.info({ topic, shop }, "processing webhook");
  switch (topic) {
    case "DRAFT_ORDERS_CREATE":
      return onDraftCreate(shop, payload as { id: number; tags?: string }, getAdmin);
    case "DRAFT_ORDERS_UPDATE":
      return onDraftUpdate(shop, payload as DraftOrderPayload);
    case "DRAFT_ORDERS_DELETE":
      return onDraftDelete(shop, payload as { id: number });
    case "PRODUCTS_DELETE":
      return onProductGone(shop, payload as ProductPayload, "PRODUCT_DELETED");
    case "PRODUCTS_UPDATE": {
      const product = payload as ProductPayload;
      if (product.status && product.status !== "active") {
        return onProductGone(shop, product, "PRODUCT_NOT_ACTIVE");
      }
      if (product.status === "active") return onProductActive(shop, product);
      return;
    }
    default:
      logger.warn({ topic, shop }, "unhandled webhook topic");
  }
};

const onDraftUpdate = async (shop: string, payload: DraftOrderPayload) => {
  const draftOrderId = gid("DraftOrder", payload.id);
  const updatedAt = new Date(payload.updated_at);
  const actor = webhookActor(shop, "draft_orders/update");

  await db.$transaction(async (tx) => {
    // Lock, then read: staff may be revising or cancelling the quote, or a sync writing it, right now.
    await tx.$executeRaw`SELECT 1 FROM "Quote" WHERE shop = ${shop} AND "draftOrderId" = ${draftOrderId} FOR UPDATE`;
    const quote = await tx.quote.findFirst({
      where: { shop, draftOrderId },
      include: { versions: { include: { lines: true } } },
    });
    if (!quote) return; // not ours
    // Scenario 6: a duplicate, an out-of-order delivery, or our own change. A payment is never old news:
    // the order id can come in a second delivery with the same time, and handling it twice changes nothing.
    const paid = payload.status === "completed" && payload.order_id !== null;
    const newer = !quote.shopifyUpdatedAt || updatedAt > quote.shopifyUpdatedAt;
    if (!newer && !paid) {
      logger.info({ quoteId: quote.id }, "draft order webhook ignored (not newer)");
      return;
    }
    if (newer) await tx.quote.update({ where: { id: quote.id }, data: { shopifyUpdatedAt: updatedAt } });

    if (payload.status === "completed" && payload.order_id) {
      // Scenario 1: Shopify completes a draft order only once.
      const orderId = gid("Order", payload.order_id);
      if (ORDERABLE.includes(quote.status)) {
        await markOrdered(tx, actor, quote, { orderId, note: payload.note });
      } else if (quote.status !== "ORDERED" && quote.orderId !== orderId) {
        // e.g. the buyer paid just before the quote was cancelled: keep the order, tell a human.
        await tx.quote.update({ where: { id: quote.id }, data: { orderId } });
        await raise(tx, shop, quote.id, { code: "ORDER_ON_CLOSED_QUOTE", data: { orderId, status: quote.status } });
      }
      return;
    }

    // Our own sync is writing this draft order right now; the next webhook compares again.
    if (quote.syncStatus === "QUEUED" || quote.syncStatus === "SYNCING") return;
    const synced = quote.versions.find((version) => version.id === quote.syncedVersionId);
    if (!synced) return;
    // M12.4: only the chosen lines are in the draft order.
    const ours = linesKey(synced.lines.filter((line) => line.selected).map((line) => ({ ...line, title: line.titleSnapshot })));
    const theirs = linesKey(
      payload.line_items.map((line) => ({
        variantId: line.variant_id ? gid("ProductVariant", line.variant_id) : null,
        title: line.title,
        quantity: line.quantity,
      })),
    );
    if (ours === theirs) return;
    // Scenario 16: someone edited the draft order in Shopify.
    await tx.quote.update({ where: { id: quote.id }, data: { syncStatus: "NEEDS_ATTENTION" } });
    await raise(tx, shop, quote.id, { code: "CHANGED_IN_SHOPIFY", data: { ours, theirs } });
    await audit(tx, actor, quote.id, "attention.raised", { code: "CHANGED_IN_SHOPIFY" });
  });
};

// M3.5: a company draft order made outside Vendora (a B2B checkout submitted for review, or
// one made in the Shopify admin) becomes a DRAFT quote, when Settings → General allows it.
// The draft order stays the quote's draft order; later syncs overwrite it with the quote.
const onDraftCreate = async (shop: string, payload: { id: number; tags?: string }, getAdmin: GetAdmin) => {
  const isOurs = (tags: string[]) => tags.some((tag) => tag.trim().startsWith("vendora-quote-"));
  if (isOurs((payload.tags ?? "").split(","))) return; // made by our own sync
  const shopRow = await db.shop.findUnique({ where: { id: shop } });
  if (!shopRow?.importSubmittedDrafts || shopRow.uninstalledAt) return;

  const draftOrderId = gid("DraftOrder", payload.id);
  const admin = await getAdmin(shop);
  const draft = await getSubmittedDraft(admin, draftOrderId);
  if (!draft || isOurs(draft.tags)) return;
  const purchase = draft.purchasingEntity;
  if (!purchase || !("company" in purchase)) {
    logger.info({ shop, draftOrderId }, "draft order ignored: not a company purchase");
    return;
  }

  // A retry after the quote was saved but before the tag was added: only tag it.
  const existing = await db.quote.findFirst({ where: { shop, draftOrderId }, select: { id: true } });
  const quoteId = existing?.id ?? (await importDraft(admin, shop, draftOrderId, draft, purchase));
  if (!quoteId) return;
  await addDraftTags(admin, draftOrderId, [quoteTag(quoteId)]);
};

type SubmittedDraft = NonNullable<Awaited<ReturnType<typeof getSubmittedDraft>>>;
type CompanyPurchase = Extract<NonNullable<SubmittedDraft["purchasingEntity"]>, { company: unknown }>;

const importDraft = async (
  admin: AdminApiContext,
  shop: string,
  draftOrderId: string,
  draft: SubmittedDraft,
  purchase: CompanyPurchase,
) => {
  const location = await getCompanyLocation(admin, purchase.location.id);
  const contact = purchase.contact ?? location?.company.mainContact;
  if (!location || !contact) {
    logger.warn({ shop, draftOrderId }, "draft order ignored: location or contact missing");
    return null;
  }
  // Custom items (no variant) can't be quoted; the next sync drops them from the draft order.
  const input = draft.lineItems.nodes.flatMap((line) =>
    line.variant ? [{ variantId: line.variant.id, quantity: line.quantity }] : [],
  );
  const actor = webhookActor(shop, "draft_orders/create");
  const skipped = draft.lineItems.nodes.length - input.length;
  const quote = await createRequestedQuote(admin, shop, location, contact, input, {
    kind: "draftOrder",
    actor,
    draftOrderId,
    skipped,
  });
  return quote.id;
};

const onDraftDelete = async (shop: string, payload: { id: number }) => {
  // Cancelled quotes delete their own draft orders.
  const where = { shop, draftOrderId: gid("DraftOrder", payload.id), status: { in: ACTIVE } };
  const quote = await db.quote.findFirst({ where });
  if (!quote) return;
  await db.$transaction(async (tx) => {
    const { count } = await tx.quote.updateMany({
      where: { ...where, id: quote.id },
      data: { draftOrderId: null, syncedVersionId: null, syncStatus: "NEEDS_ATTENTION" },
    });
    if (count !== 1) return; // closed, ordered or given a new draft order meanwhile
    await raise(tx, shop, quote.id, { code: "DRAFT_DELETED" });
    await audit(tx, webhookActor(shop, "draft_orders/delete"), quote.id, "attention.raised", {
      code: "DRAFT_DELETED",
    });
  });
};

const problemsOf = (line: { problems: Prisma.JsonValue }) => (line.problems as LineProblem[] | null) ?? [];

// Scenario 9: flag the product's lines on the current version of every open quote.
// Older versions stay as they were.
const onProductGone = async (
  shop: string,
  payload: ProductPayload,
  code: "PRODUCT_DELETED" | "PRODUCT_NOT_ACTIVE",
) => {
  const productId = gid("Product", payload.id);
  const lines = await db.quoteLine.findMany({
    where: { productId, version: { currentOf: { is: { shop, status: { in: ACTIVE } } } } },
    include: { version: { select: { quoteId: true } } },
    orderBy: { version: { quoteId: "asc" } },
  });
  // Quotes that needed no attention before: one email for all of them, not one per quote.
  const newlyFlagged = new Set<string>();
  await getBoss(); // start pg-boss outside the transaction (see enqueue)
  // All or nothing, email included: a retry after a failure halfway finds the same quotes still unflagged,
  // or it would think managers were already told.
  // ponytail: holds those quotes' row locks for the whole loop; batch it if a product is on hundreds of open quotes.
  await db.$transaction(
    async (tx) => {
      for (const line of lines) {
        const problems = new Set([...problemsOf(line), code]);
        await tx.quoteLine.updateMany({ where: { id: line.id }, data: { problems: [...problems] } }); // 0 rows: lines saved again meanwhile
        const item = { code, data: { productId, title: line.titleSnapshot } };
        if (await raise(tx, shop, line.version.quoteId, item, { quiet: true })) newlyFlagged.add(line.version.quoteId);
      }
      const [firstQuoteId] = newlyFlagged;
      if (newlyFlagged.size === 1) {
        await notify(tx, shop, "needsAttention", { kind: "managers" }, { quoteId: firstQuoteId });
      } else if (firstQuoteId) {
        const product = lines[0]?.titleSnapshot ?? "";
        await notify(tx, shop, "productInactive", { kind: "managers" }, { quoteId: firstQuoteId, count: newlyFlagged.size, product });
      }
    },
    { timeout: 60_000 },
  );
  logger.info({ shop, productId, code, lines: lines.length, emailedFor: newlyFlagged.size }, "product lines flagged");
};

// Active again (e.g. set to draft by mistake): take back the PRODUCT_NOT_ACTIVE flags, and the
// quote's attention item once none of its lines is inactive any more.
const onProductActive = async (shop: string, payload: ProductPayload) => {
  const productId = gid("Product", payload.id);
  const lines = await db.quoteLine.findMany({
    where: { productId, version: { currentOf: { is: { shop, status: { in: ACTIVE } } } } },
    include: { version: { select: { quoteId: true } } },
  });
  const flagged = lines.filter((line) => problemsOf(line).includes("PRODUCT_NOT_ACTIVE"));
  for (const line of flagged) {
    await db.$transaction(async (tx) => {
      const problems = problemsOf(line).filter((problem) => problem !== "PRODUCT_NOT_ACTIVE");
      await tx.quoteLine.update({ where: { id: line.id }, data: { problems: problems.length ? problems : Prisma.DbNull } });
      const versionLines = await tx.quoteLine.findMany({ where: { versionId: line.versionId }, select: { problems: true } });
      if (!versionLines.some((other) => problemsOf(other).includes("PRODUCT_NOT_ACTIVE"))) {
        await clearAttention(tx, shop, line.version.quoteId, ["PRODUCT_NOT_ACTIVE"]);
      }
    });
  }
  if (flagged.length) logger.info({ shop, productId, lines: flagged.length }, "product active again, lines unflagged");
};

export { markOrdered, processWebhook };
