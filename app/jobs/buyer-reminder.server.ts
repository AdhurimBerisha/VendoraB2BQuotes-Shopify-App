import type { AdminApiContext } from "@shopify/shopify-app-react-router/server";
import type { Quote, Shop } from "@prisma/client";
import db from "../db.server";
import { localDateString, localDaysBetween, localHour } from "../lib/dates";
import { createI18n } from "../lib/i18n";
import { logger } from "../lib/logger.server";
import type { SystemActor } from "../models/actor";
import { attentionItems } from "../models/attention";
import { audit } from "../models/audit.server";
import { buyerEmail } from "../models/messages.server";
import { unauthenticated } from "../shopify.server";
import { sendInvoice } from "../shopify/draft-orders.server";
import { enqueue } from "./queue.server";

// M13.1: one email to the buyer, through Shopify's invoice email, N shop-local days before a SENT quote expires.
type BuyerReminderJob = { shop: string; quoteId: string };
type Reader = Pick<typeof db, "auditEvent">;

const DAY_MS = 86_400_000;
// Buyers get it during the day, not at the shop's midnight when the date comes within reach.
const FIRST_HOUR = 9;
const LAST_HOUR = 17;

const isDue = async (reader: Reader, shop: Shop, quote: Quote, now: Date) => {
  const { expiresAt } = quote;
  if (shop.uninstalledAt || shop.b2bUnavailable || shop.buyerReminderDays === null) return false;
  if (quote.status !== "SENT" || quote.syncStatus !== "SYNCED" || !quote.draftOrderId) return false;
  if (attentionItems(quote.attention).length > 0) return false; // e.g. the buyer asked for changes
  if (!expiresAt || expiresAt <= now || localDaysBetween(now, expiresAt, shop.timezone) > shop.buyerReminderDays) return false;

  const events = await reader.auditEvent.findMany({
    where: { shop: shop.id, quoteId: quote.id, action: { in: ["quote.sent", "quote.buyer_reminded"] } },
    orderBy: { createdAt: "asc" },
    select: { action: true, createdAt: true, data: true },
  });
  const lastSent = events.filter((event) => event.action === "quote.sent").at(-1);
  // Sent this close to the expiry: the buyer just got the quote itself.
  if (!lastSent || localDaysBetween(lastSent.createdAt, expiresAt, shop.timezone) <= shop.buyerReminderDays) return false;
  // Once per expiry date: an extended quote gets a new one.
  return !events.some(
    (event) =>
      event.action === "quote.buyer_reminded" &&
      (event.data as { expiresAt?: unknown } | null)?.expiresAt === expiresAt.toISOString(),
  );
};

// Hourly, from expire-quotes: one job per quote, so a slow store doesn't hold up the others.
const queueBuyerReminders = async (now: Date) => {
  const shops = await db.shop.findMany({
    where: { uninstalledAt: null, b2bUnavailable: false, buyerReminderDays: { not: null } },
  });
  let queued = 0;
  for (const shop of shops) {
    const hour = localHour(now, shop.timezone);
    if (hour < FIRST_HOUR || hour >= LAST_HOUR) continue;
    const until = new Date(now.getTime() + ((shop.buyerReminderDays ?? 0) + 2) * DAY_MS); // isDue has the exact day
    const quotes = await db.quote.findMany({ where: { shop: shop.id, status: "SENT", expiresAt: { gt: now, lt: until } } });
    for (const quote of quotes) {
      if (!(await isDue(db, shop, quote, now))) continue;
      const job: BuyerReminderJob = { shop: shop.id, quoteId: quote.id };
      await enqueue("buyer-reminder", job);
      queued++;
    }
  }
  return queued;
};

const getOfflineAdmin = async (shop: string): Promise<AdminApiContext> => (await unauthenticated.admin(shop)).admin;

const runBuyerReminder = async (job: BuyerReminderJob, getAdmin = getOfflineAdmin, now = new Date()) => {
  const actor: SystemActor = { type: "SYSTEM", shop: job.shop, reason: "buyer-reminder" };
  const shop = await db.shop.findUnique({ where: { id: job.shop } });
  const quote = await db.quote.findFirst({
    where: { id: job.quoteId, shop: job.shop },
    include: { currentVersion: { select: { versionNumber: true } } },
  });
  if (!shop || !quote || !(await isDue(db, shop, quote, now))) {
    logger.info({ shop: job.shop, quoteId: job.quoteId }, "buyer reminder skipped");
    return;
  }

  const admin = await getAdmin(shop.id);
  const buyer = await buyerEmail(admin, quote); // may throw → retry: nothing is claimed yet

  // Claimed before sending, and checked again under the row lock: an unclear answer from Shopify can
  // lose a reminder, but the buyer never gets two.
  const claimed = await db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT 1 FROM "Quote" WHERE id = ${quote.id} AND shop = ${shop.id} FOR UPDATE`;
    const current = await tx.quote.findFirstOrThrow({ where: { id: quote.id, shop: shop.id } });
    if (current.currentVersionId !== quote.currentVersionId || current.draftOrderId !== quote.draftOrderId) return null;
    if (!current.expiresAt || !(await isDue(tx, shop, current, now))) return null;
    await audit(tx, actor, quote.id, "quote.buyer_reminded", { expiresAt: current.expiresAt.toISOString() });
    return { draftOrderId: current.draftOrderId ?? "", date: localDateString(current.expiresAt, shop.timezone) };
  });
  if (!claimed) return;

  try {
    if (!buyer) throw new Error("The contact has no email address");
    // ponytail: English only until a second language exists; then the contact's customer locale.
    const { t } = createI18n("en");
    const params = { label: buyer.label, date: claimed.date };
    await sendInvoice(admin, claimed.draftOrderId, {
      to: buyer.to,
      subject: t("quote.messages.reminderSubject", params),
      customMessage: `${t("quote.messages.reminderBody", params)}\n\n${t("quote.messages.emailReply")}: ${buyer.link}`,
    });
    logger.info({ shop: shop.id, quoteId: quote.id }, "buyer reminded");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.warn({ shop: shop.id, quoteId: quote.id, error: message }, "buyer reminder failed");
    await audit(db, actor, quote.id, "quote.buyer_reminder_failed", { message });
  }
};

export { queueBuyerReminders, runBuyerReminder };
export type { BuyerReminderJob };
