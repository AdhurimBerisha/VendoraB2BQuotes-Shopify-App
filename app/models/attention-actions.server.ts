import { logger } from "../lib/logger.server";
import db from "../db.server";
import { ConflictError, NotFoundError, UserError } from "../lib/errors";
import { quoteTag, removeDraftTags } from "../shopify/draft-orders.server";
import type { StaffActor } from "./actor";
import { ATTENTION_ACTIONS, type AttentionAction, type AttentionCode, attentionItems } from "./attention";
import { clearAttention } from "./attention.server";
import { audit } from "./audit.server";
import { requirePermission } from "./permissions";
import { type QuoteStatus, TRANSITIONS, cancelQuote } from "./quote.server";
import { requestSync, sendQuote } from "./sync.server";
import { lineKey } from "./pricing";
import { type DraftLineInput, reviseQuote, saveDraftLines, toLineInput } from "./version.server";

// Separate from attention.server.ts: sync.server imports that file, and these actions call sync.

// The items that come with syncStatus NEEDS_ATTENTION (sync, webhooks, reconcile).
const SYNC_CODES: AttentionCode[] = ["SYNC_FAILED", "RETRIES_EXHAUSTED", "TAG_COLLISION", "DRAFT_DELETED", "CHANGED_IN_SHOPIFY", "PRICE_MISMATCH"];

const isRevisable = (status: string) => (TRANSITIONS.revise as readonly string[]).includes(status as QuoteStatus);

// "gid://shopify/ProductVariant/1:2|custom:Freight:1|…" (linesKey in pricing.ts) → line keys.
const parseLinesKey = (key: string) =>
  key
    .split("|")
    .filter(Boolean)
    .map((part) => {
      const at = part.lastIndexOf(":");
      return { key: part.slice(0, at), quantity: Number(part.slice(at + 1)) };
    })
    .filter(
      (line) =>
        (line.key.startsWith("gid://shopify/ProductVariant/") || line.key.startsWith("custom:")) &&
        Number.isInteger(line.quantity) &&
        line.quantity > 0,
    );

// CHANGED_IN_SHOPIFY → "Keep Shopify's version": a new version with the draft order's lines,
// keeping our overrides and discounts where the line is still there. Custom lines are kept only if
// we sent them (we know their price); a custom item added in Shopify is left out. Needs approval again.
const acceptShopifyLines = async (actor: StaffActor, quoteId: string, theirs: string) => {
  const lines = parseLinesKey(theirs);
  if (lines.length === 0) throw new UserError("attention.errors.noLines");
  await reviseQuote(actor, quoteId);
  const quote = await db.quote.findFirstOrThrow({
    where: { id: quoteId, shop: actor.shop },
    include: { currentVersion: { include: { lines: true } } },
  });
  const previous = new Map(
    (quote.currentVersion?.lines ?? []).map((line) => [lineKey(line.variantId, line.titleSnapshot), line]),
  );
  const input = lines.flatMap(({ key, quantity }): DraftLineInput[] => {
    const before = previous.get(key);
    // M12.4: Shopify's lines are what the buyer takes, so none stays optional or an alternative.
    if (key.startsWith("custom:")) return before ? [{ ...toLineInput(before), quantity, choice: null }] : [];
    return [before ? { ...toLineInput(before), quantity, choice: null } : { variantId: key, quantity }];
  });
  await saveDraftLines(actor, quoteId, quote.lockVersion, input, quote.currentVersion?.quoteDiscountPct ?? null);
};

// Runs the chosen action, then removes the item and records who resolved it. Each action also
// checks its own permission (send, edit, cancel). A failing action leaves the item in place.
const resolveAttention = async (actor: StaffActor, quoteId: string, code: AttentionCode, action: AttentionAction) => {
  requirePermission(actor, "attention.resolve");
  if (!(ATTENTION_ACTIONS[code] as readonly string[] | undefined)?.includes(action)) {
    throw new UserError("errors.invalidInput");
  }
  const quote = await db.quote.findFirst({ where: { id: quoteId, shop: actor.shop } });
  if (!quote) throw new NotFoundError();
  const item = attentionItems(quote.attention).find((existing) => existing.code === code);
  if (!item) throw new ConflictError("attention.errors.gone"); // resolved by someone else meanwhile

  switch (action) {
    case "retry":
    case "recreate":
    case "overwrite":
      await requestSync(actor, quoteId);
      break;
    case "createNew": {
      const ids = Array.isArray(item.data?.draftOrderIds) ? (item.data.draftOrderIds as string[]) : [];
      for (const id of ids) await removeDraftTags(actor.admin, id, [quoteTag(quoteId)]);
      await requestSync(actor, quoteId);
      break;
    }
    case "cancel":
      await cancelQuote(actor, quoteId, "draft order deleted in Shopify");
      break;
    case "acceptShopify":
      await acceptShopifyLines(actor, quoteId, typeof item.data?.theirs === "string" ? item.data.theirs : "");
      break;
    case "editQuote":
    case "revise":
      if (isRevisable(quote.status)) await reviseQuote(actor, quoteId); // DRAFT: already editable
      break;
    case "retrySend":
      // The message of the failed send, unless the quote was revised since (it may not fit any more).
      await sendQuote(
        actor,
        quoteId,
        item.data?.versionId === quote.currentVersionId && typeof item.data?.text === "string" ? item.data.text : "",
      );
      break;
    case "dismiss":
      break;
  }

  await db.$transaction(async (tx) => {
    await clearAttention(tx, actor.shop, quoteId, [code]);
    // The last sync problem was handled without a new sync (cancel, keep Shopify's version, dismiss):
    // don't leave the quote marked as a sync problem. A sync action already set QUEUED.
    const after = await tx.quote.findFirstOrThrow({
      where: { id: quoteId, shop: actor.shop },
      select: { attention: true, syncStatus: true, draftOrderId: true },
    });
    const syncProblemLeft = attentionItems(after.attention).some((item) => SYNC_CODES.includes(item.code));
    if (after.syncStatus === "NEEDS_ATTENTION" && !syncProblemLeft) {
      await tx.quote.update({ where: { id: quoteId }, data: { syncStatus: after.draftOrderId ? "SYNCED" : "NONE" } });
    }
    await audit(tx, actor, quoteId, "attention.resolved", { code, action });
  });
  logger.info({ shop: actor.shop, quoteId, code, action }, "attention resolved");
};

export { parseLinesKey, resolveAttention };
