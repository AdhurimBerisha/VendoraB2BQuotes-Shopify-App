import { logger } from "../lib/logger.server";
import { Prisma } from "@prisma/client";
import { type AttentionCode, type AttentionItem, attentionItems, withItem, withoutItems } from "./attention";
import { notify } from "./notify.server";

// Quote.attention is read, changed and written back: lock the row first, so two writers at once
// (a webhook, a sync, the nightly check, a person) never drop each other's items.
const lockedAttention = async (tx: Prisma.TransactionClient, shop: string, quoteId: string) => {
  await tx.$executeRaw`SELECT 1 FROM "Quote" WHERE id = ${quoteId} AND shop = ${shop} FOR UPDATE`;
  const quote = await tx.quote.findFirstOrThrow({ where: { id: quoteId, shop }, select: { attention: true } });
  return quote.attention;
};

// Adds an attention item. When a quote first needs attention, managers get one email;
// more items on the same quote don't send more until it is clear again.
// quiet: the caller sends one email for many quotes itself. except: this person already gets a more
// specific email about it from the caller. Returns whether the quote had no items before.
const raise = async (
  tx: Prisma.TransactionClient,
  shop: string,
  quoteId: string,
  item: Omit<AttentionItem, "at">,
  { quiet = false, except }: { quiet?: boolean; except?: bigint | null } = {},
) => {
  const attention = await lockedAttention(tx, shop, quoteId);
  await tx.quote.update({ where: { id: quoteId }, data: { attention: withItem(attention, item) } });
  const first = attentionItems(attention).length === 0;
  if (first && !quiet) {
    await notify(tx, shop, "needsAttention", { kind: "managers", except }, { quoteId });
  }
  logger.info({ shop, quoteId, code: item.code }, "attention raised");
  return first;
};

// Removes the items with these codes (resolved), keeping whatever else is on the quote now.
const clearAttention = async (tx: Prisma.TransactionClient, shop: string, quoteId: string, codes: AttentionCode[]) => {
  const attention = await lockedAttention(tx, shop, quoteId);
  if (!attentionItems(attention).some((item) => codes.includes(item.code))) return;
  await tx.quote.update({ where: { id: quoteId }, data: { attention: withoutItems(attention, codes) ?? Prisma.DbNull } });
};

export { clearAttention, raise };
