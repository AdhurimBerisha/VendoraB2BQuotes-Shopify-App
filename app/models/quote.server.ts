import { logger } from "../lib/logger.server";
import { Prisma } from "@prisma/client";
import type { AdminApiContext } from "@shopify/shopify-app-react-router/server";
import { z } from "zod";
import db from "../db.server";
import { addDaysEndOfDay, endOfLocalDay, localDateString } from "../lib/dates";
import { ConflictError, NotFoundError, UserError } from "../lib/errors";
import { enqueue, getBoss } from "../jobs/queue.server";
import { ShopifyUserErrors } from "../shopify/client.server";
import { getCompanyLocation, searchCompanies } from "../shopify/companies.server";
import { getPaymentTermsTemplates, updateDraftOrder } from "../shopify/draft-orders.server";
import type { Actor, StaffActor, SystemActor } from "./actor";
import { parseRules } from "./approval";
import { BUYER_REQUESTS } from "./attention";
import { clearAttention } from "./attention.server";
import { audit } from "./audit.server";
import { can, requireCancel, requirePermission } from "./permissions";
import { QUOTE_STATUSES, type QuoteStatus } from "./quote";

// Which statuses each action may start from.
const TRANSITIONS = {
  submit: ["DRAFT"],
  approve: ["PENDING_APPROVAL"],
  reject: ["PENDING_APPROVAL"],
  send: ["APPROVED"],
  revise: ["APPROVED", "SENT", "DECLINED", "EXPIRED"],
  // The draft order was completed in Shopify: a merchant before sending, or the buyer paying the last sent
  // version's link while a revision is open (DRAFT / PENDING_APPROVAL), or an imported draft (M3.5).
  order: ["DRAFT", "PENDING_APPROVAL", "APPROVED", "SENT"],
  decline: ["SENT"],
  expire: ["DRAFT", "PENDING_APPROVAL", "APPROVED", "SENT"],
  cancel: ["DRAFT", "PENDING_APPROVAL", "APPROVED", "SENT", "DECLINED", "EXPIRED"],
} as const satisfies Record<string, readonly QuoteStatus[]>;
type QuoteAction = keyof typeof TRANSITIONS;
const CLOSED_STATUSES: QuoteStatus[] = ["ORDERED", "DECLINED", "EXPIRED", "CANCELLED"];

// Atomic status change: succeeds only if the quote is still in an allowed "from" status.
const transition = async (
  tx: Prisma.TransactionClient,
  shop: string,
  quoteId: string,
  action: QuoteAction,
  to: QuoteStatus,
  extra: Prisma.QuoteUpdateManyMutationInput = {},
) => {
  const { count } = await tx.quote.updateMany({
    where: { id: quoteId, shop, status: { in: [...TRANSITIONS[action]] } },
    data: { status: to, ...extra },
  });
  if (count !== 1) throw new ConflictError("quote.errors.invalidTransition", { action });
  // A closed quote has no request left to answer (it used to stay "needs attention" forever).
  if (CLOSED_STATUSES.includes(to)) await clearAttention(tx, shop, quoteId, BUYER_REQUESTS);
};

// Closed without an order: queue the delete of its draft order (if any). Call after transition, in the same
// transaction: draftOrderId is read under the row lock, so a first sync that just saved one is seen, and
// a first sync still running sees the closed status and deletes it itself (doUpsert). getBoss() first.
const queueDraftDelete = async (tx: Prisma.TransactionClient, shop: string, quoteId: string) => {
  const { draftOrderId } = await tx.quote.findFirstOrThrow({ where: { id: quoteId, shop }, select: { draftOrderId: true } });
  if (!draftOrderId) return false;
  // QUEUED so runSync can claim it.
  await tx.quote.update({ where: { id: quoteId }, data: { syncStatus: "QUEUED", syncError: null } });
  await enqueue("sync-draft-order", { shop, quoteId, op: "delete" }, { singletonKey: `${quoteId}:delete`, tx });
  return true;
};

// Company, contact and currency come from Shopify, never from the client.
type LocationTermsSource = {
  buyerExperienceConfiguration?: {
    paymentTermsTemplate?: { id: string; name: string } | null;
    deposit?: { percentage?: number } | null;
  } | null;
};

// M10.4: a new quote starts with the company location's own payment terms and deposit.
const locationTerms = (location: LocationTermsSource) => {
  const config = location.buyerExperienceConfiguration;
  const template = config?.paymentTermsTemplate ?? null;
  const deposit = config?.deposit?.percentage;
  return {
    paymentTermsTemplateId: template?.id ?? null,
    paymentTermsName: template?.name ?? null,
    depositPct: template && deposit ? Math.round(deposit) : null,
  };
};

const quoteFields = async (actor: StaffActor, locationId: string) => {
  const location = await getCompanyLocation(actor.admin, locationId);
  if (!location) throw new UserError("quote.errors.locationNotFound");
  const contact = location.company.mainContact;
  if (!contact) {
    throw new UserError("quote.errors.noMainContact", { company: location.company.name });
  }
  return {
    companyId: location.company.id,
    companyLocationId: location.id,
    companyContactId: contact.id,
    contactCustomerId: contact.customer?.id ?? null,
    currencyCode: location.currency,
    assignedToUserId: actor.userId,
    ...locationTerms(location),
  };
};

const createQuote = async (actor: StaffActor, input: { locationId: string }) => {
  requirePermission(actor, "quote.create");
  const fields = await quoteFields(actor, input.locationId);

  return db.$transaction(async (tx) => {
    const { quote, version } = await insertQuote(tx, actor.shop, fields, actor.userId);
    await audit(tx, actor, quote.id, "quote.created", { number: quote.number });
    logger.info({ shop: actor.shop, quoteId: quote.id, number: quote.number }, "quote created");
    return { ...quote, currentVersionId: version.id };
  });
};

// A new quote with its next number, default expiry and an empty version 1.
const insertQuote = async (
  tx: Prisma.TransactionClient,
  shopId: string,
  fields: Omit<Prisma.QuoteUncheckedCreateInput, "shop" | "number">,
  createdByUserId: bigint | null,
) => {
  // The row lock on Shop hands out numbers one at a time: no gaps from races, no duplicates.
  const shop = await tx.shop.update({ where: { id: shopId }, data: { nextQuoteNumber: { increment: 1 } } });
  const quote = await tx.quote.create({
    data: {
      expiresAt: addDaysEndOfDay(new Date(), shop.defaultExpiryDays, shop.timezone),
      ...fields,
      shop: shopId,
      number: shop.nextQuoteNumber - 1,
    },
  });
  const version = await tx.quoteVersion.create({ data: { quoteId: quote.id, versionNumber: 1, createdByUserId } });
  await tx.quote.update({ where: { id: quote.id }, data: { currentVersionId: version.id } });
  return { quote, version };
};

const getQuote = async (shop: string, id: string) => {
  const quote = await db.quote.findFirst({
    where: { id, shop },
    include: {
      currentVersion: { include: { lines: { orderBy: { position: "asc" } } } },
      versions: { orderBy: { versionNumber: "asc" } },
    },
  });
  if (!quote) throw new NotFoundError();
  return quote;
};

type QuoteFilters = {
  status?: QuoteStatus;
  companyId?: string;
  companyIds?: string[]; // from a company-name search
  number?: number;
  and?: Prisma.QuoteWhereInput[]; // M10.6: view filters (viewFilters)
};

// Shared by the list and the CSV export.
const quoteWhere = (shop: string, filters: QuoteFilters): Prisma.QuoteWhereInput => ({
  shop,
  status: filters.status,
  number: filters.number,
  companyId: filters.companyIds ? { in: filters.companyIds } : filters.companyId,
  AND: filters.and,
});

// The quote list's URL parameters (list page and CSV export): bad values are ignored.
const listFiltersSchema = z.object({
  status: z.enum(QUOTE_STATUSES).optional().catch(undefined),
  q: z.string().trim().max(100).optional().catch(undefined),
  cursor: z.string().max(40).optional().catch(undefined),
  // M10.6 views (built-in or saved): mine, needs my action, expiring within N days, sent not opened.
  assigned: z.literal("me").optional().catch(undefined),
  action: z.literal("me").optional().catch(undefined),
  expiring: z.coerce.number().int().min(1).max(90).optional().catch(undefined),
  notViewed: z.literal("1").optional().catch(undefined),
});
type ListFilters = z.infer<typeof listFiltersSchema>;

// The filters that make a view, in a fixed order, so "same filters" means "same string" (M10.6).
const VIEW_KEYS = ["q", "status", "assigned", "action", "expiring", "notViewed"] as const;
const viewQuery = (params: URLSearchParams | Record<string, unknown>) => {
  const filters = listFiltersSchema.parse(params instanceof URLSearchParams ? Object.fromEntries(params) : params);
  const query = new URLSearchParams();
  for (const key of VIEW_KEYS) {
    const value = filters[key];
    if (value !== undefined && value !== "") query.set(key, String(value));
  }
  return query.toString();
};

const NOTHING: Prisma.QuoteWhereInput = { id: { in: [] } };

// SENT quotes the buyer hasn't opened since the last send (same rule as the quote page, M10.3).
const notViewedQuoteIds = async (shop: string) => {
  const rows = await db.$queryRaw<{ id: string }[]>`
    SELECT q.id FROM "Quote" q
    JOIN (
      SELECT "quoteId", max("createdAt") AS "sentAt" FROM "AuditEvent"
      WHERE shop = ${shop} AND action = 'quote.sent' GROUP BY "quoteId"
    ) sent ON sent."quoteId" = q.id
    WHERE q.shop = ${shop} AND q.status = 'SENT'
      AND NOT EXISTS (
        SELECT 1 FROM "AuditEvent" v
        WHERE v.shop = ${shop} AND v."quoteId" = q.id AND v.action = 'quote.viewed' AND v."createdAt" >= sent."sentAt"
      )`;
  return rows.map((row) => row.id);
};

// "Needs my action": approvals this person may decide (mayDecide in approval.ts, as SQL) and their
// own quotes that are ready to send or need attention.
const needsActionOf = (actor: StaffActor, approvalRules: unknown): Prisma.QuoteWhereInput => {
  if (actor.userId === null) return NOTHING;
  const userId = actor.userId;
  const notInvolved: Prisma.ApprovalWhereInput = parseRules(approvalRules).requireDifferentApprover
    ? {
        AND: [
          { OR: [{ requestedBy: null }, { requestedBy: { not: userId } }] },
          { OR: [{ previousApprover: null }, { previousApprover: { not: userId } }] },
        ],
      }
    : {};
  // M11.1: level 2 only for owners.
  const levels = can(actor, "quote.approve.owner") ? {} : { level: 1 };
  return {
    OR: [
      ...(can(actor, "quote.approve")
        ? [
            {
              status: "PENDING_APPROVAL",
              currentVersion: { approvals: { some: { decision: null, ...levels, ...notInvolved } } },
            },
          ]
        : []),
      { assignedToUserId: userId, OR: [{ status: "APPROVED" }, { NOT: { attention: { equals: Prisma.DbNull } } }] },
    ],
  };
};

// URL view filters → Prisma conditions (list page and CSV export). Days count in shop time (M10.1).
const viewFilters = async (
  actor: StaffActor,
  filters: ListFilters,
  shop: { timezone: string; approvalRules: unknown } | null,
  now = new Date(),
): Promise<Prisma.QuoteWhereInput[]> => {
  const and: Prisma.QuoteWhereInput[] = [];
  if (filters.assigned) and.push(actor.userId === null ? NOTHING : { assignedToUserId: actor.userId });
  if (filters.action) and.push(needsActionOf(actor, shop?.approvalRules));
  if (filters.expiring) {
    const until = addDaysEndOfDay(now, filters.expiring, shop?.timezone ?? "UTC");
    and.push({ status: "SENT", expiresAt: { gte: now, lte: until } });
  }
  if (filters.notViewed) and.push({ id: { in: await notViewedQuoteIds(actor.shop) } });
  return and;
};

// Search text → filters: "1042" or "Q-1042" is a quote number, anything else a company name.
const searchFilters = async (actor: StaffActor, q: string | undefined, prefix: string): Promise<QuoteFilters> => {
  const text = q?.trim();
  if (!text) return {};
  const digits = text.toUpperCase().startsWith(prefix.toUpperCase()) ? text.slice(prefix.length) : text;
  if (/^\d+$/.test(digits)) return { number: Number(digits) };
  const companies = await searchCompanies(actor.admin, text);
  return { companyIds: companies.nodes.map((company) => company.id) };
};

const listQuotes = async (
  shop: string,
  filters: QuoteFilters & { cursor?: string; take?: number } = {},
) => {
  const take = Math.min(filters.take ?? 25, 100);
  const rows = await db.quote.findMany({
    where: quoteWhere(shop, filters),
    orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
    take: take + 1,
    ...(filters.cursor ? { cursor: { id: filters.cursor }, skip: 1 } : {}),
    include: {
      currentVersion: {
        select: {
          total: true,
          versionNumber: true,
          // M10.5: who asked for the pending approval (the list's next action).
          approvals: {
            where: { decision: null },
            orderBy: { createdAt: "desc" },
            take: 1,
            select: { requestedBy: true, level: true, previousApprover: true },
          },
        },
      },
    },
  });
  const quotes = rows.slice(0, take);
  // M10.5: last send and last buyer view per quote on this page.
  const events = await db.auditEvent.groupBy({
    by: ["quoteId", "action"],
    where: { shop, quoteId: { in: quotes.map((quote) => quote.id) }, action: { in: ["quote.sent", "quote.viewed"] } },
    _max: { createdAt: true },
  });
  const lastEvent = (quoteId: string, action: string) =>
    events.find((event) => event.quoteId === quoteId && event.action === action)?._max.createdAt ?? null;
  return {
    quotes: quotes.map((quote) => ({
      ...quote,
      lastSentAt: lastEvent(quote.id, "quote.sent"),
      lastViewedAt: lastEvent(quote.id, "quote.viewed"),
    })),
    nextCursor: rows.length > take ? rows[take - 1].id : null,
  };
};

// → CANCELLED; its draft order (if any) is deleted in Shopify by the sync job.
const cancelQuote = async (actor: StaffActor, quoteId: string, reason?: string) => {
  const quote = await getQuote(actor.shop, quoteId);
  requireCancel(actor, quote);
  await getBoss(); // start pg-boss outside the transaction (see enqueue)
  const hadDraftOrder = await db.$transaction(async (tx) => {
    await transition(tx, actor.shop, quoteId, "cancel", "CANCELLED");
    await audit(tx, actor, quoteId, "quote.cancelled", { reason: reason ?? null });
    return queueDraftDelete(tx, actor.shop, quoteId);
  });
  logger.info({ shop: actor.shop, quoteId, hadDraftOrder }, "quote cancelled");
};

const OPEN: QuoteStatus[] = ["DRAFT", "PENDING_APPROVAL", "APPROVED", "SENT"];

// Stock reserved by the draft order is held until the quote expires, so a new expiry date goes there too.
const moveReservation = async (admin: AdminApiContext, draftOrderId: string, expiresAt: Date) => {
  try {
    await updateDraftOrder(admin, draftOrderId, { reserveInventoryUntil: expiresAt.toISOString() });
  } catch (error) {
    logger.warn({ draftOrderId, error: String(error) }, "stock reservation not moved");
    // Refused: the draft order is gone or paid, so there's no reservation to move.
    if (!(error instanceof ShopifyUserErrors)) throw new UserError("quote.errors.expiryNotSynced");
  }
};

// New expiry: the end of a shop-local day ("YYYY-MM-DD"), while the quote is still open.
const setExpiry = async (actor: StaffActor, quoteId: string, localDate: string) => {
  requirePermission(actor, "quote.edit");
  const shop = await db.shop.findUniqueOrThrow({ where: { id: actor.shop } });
  const expiresAt = endOfLocalDay(localDate, shop.timezone);
  if (!expiresAt) throw new UserError("quote.errors.invalidDate");
  if (expiresAt < new Date()) throw new UserError("quote.errors.expiryInPast");
  if (shop.reserveInventory) {
    const quote = await db.quote.findFirst({ where: { id: quoteId, shop: actor.shop, status: { in: OPEN } } });
    if (quote?.draftOrderId) await moveReservation(actor.admin, quote.draftOrderId, expiresAt); // first: if it fails, nothing changed
  }
  await db.$transaction(async (tx) => {
    const { count } = await tx.quote.updateMany({
      where: { id: quoteId, shop: actor.shop, status: { in: OPEN } },
      data: { expiresAt },
    });
    if (count !== 1) throw new ConflictError("quote.errors.invalidTransition", { action: "expire" });
    await audit(tx, actor, quoteId, "quote.expiry_changed", { localDate });
  });
  logger.info({ shop: actor.shop, quoteId, expiresAt: expiresAt.toISOString() }, "quote expiry changed");
};

// Past its expiry → EXPIRED; its draft order is deleted so the invoice link stops working.
// Returns false when there was nothing to do (not due, already closed).
const expireQuote = async (shop: string, quoteId: string, now = new Date()) => {
  const system: SystemActor = { type: "SYSTEM", shop, reason: "expiry" };
  const quote = await db.quote.findFirst({ where: { id: quoteId, shop } });
  if (!quote?.expiresAt || quote.expiresAt > now || !OPEN.includes(quote.status as QuoteStatus)) return false;
  await getBoss(); // start pg-boss outside the transaction (see enqueue)
  const hadDraftOrder = await db.$transaction(async (tx) => {
    // Check again under the row lock: staff may have just extended or closed it.
    const { count } = await tx.quote.updateMany({
      where: { id: quoteId, shop, status: { in: OPEN }, expiresAt: { lte: now } },
      data: { lockVersion: { increment: 1 } },
    });
    if (count !== 1) return null;
    await transition(tx, shop, quoteId, "expire", "EXPIRED");
    await audit(tx, system, quoteId, "quote.expired", { expiresAt: quote.expiresAt?.toISOString() ?? null });
    return queueDraftDelete(tx, shop, quoteId);
  });
  if (hadDraftOrder === null) return false;
  logger.info({ shop, quoteId, hadDraftOrder }, "quote expired");
  return true;
};

const PO_MAX = 100;

// M9.3: the buyer's purchase-order number, on the quote and on its draft order right away (the buyer
// may open checkout next), so the Shopify order carries it. Staff, the customer account page and the
// public quote page end here; each caller checks who may set it. "" clears it.
const savePoNumber = async (
  getAdmin: () => Promise<AdminApiContext>,
  actor: Actor,
  quote: { id: string; shop: string },
  value: string,
) => {
  const poNumber = value.trim() || null;
  if (poNumber && poNumber.length > PO_MAX) throw new UserError("quote.errors.poNumberTooLong", { max: PO_MAX });
  // Database first: a sync starting now sends the new number too (draftOrderInput).
  const { draftOrderId, previous } = await db.$transaction(async (tx) => {
    // Lock, then read as it is now: a first sync may have just made the draft order.
    await tx.$executeRaw`SELECT 1 FROM "Quote" WHERE id = ${quote.id} AND shop = ${quote.shop} FOR UPDATE`;
    const current = await tx.quote.findFirst({
      where: { id: quote.id, shop: quote.shop, status: { in: OPEN } },
      select: { draftOrderId: true, poNumber: true },
    });
    if (!current) throw new ConflictError("quote.errors.poNumberClosed");
    await tx.quote.update({ where: { id: quote.id }, data: { poNumber } });
    await audit(tx, actor, quote.id, "quote.po_number_set", { poNumber });
    return { draftOrderId: current.draftOrderId, previous: current.poNumber };
  });
  if (draftOrderId) {
    try {
      await updateDraftOrder(await getAdmin(), draftOrderId, { poNumber });
    } catch (error) {
      // Put the old number back: the buyer's next try must see a change to send, not go on to a checkout without it.
      await db.$transaction(async (tx) => {
        const { count } = await tx.quote.updateMany({
          where: { id: quote.id, shop: quote.shop, poNumber },
          data: { poNumber: previous },
        });
        if (count) await audit(tx, actor, quote.id, "quote.po_number_set", { poNumber: previous, undone: true });
      });
      logger.warn({ shop: quote.shop, quoteId: quote.id, error: String(error) }, "po number not saved in Shopify, undone");
      throw error;
    }
  }
  logger.info(
    { shop: quote.shop, quoteId: quote.id, by: actor.type, cleared: poNumber === null, draftOrder: !!draftOrderId },
    "po number saved",
  );
};

const setPoNumber = async (actor: StaffActor, quoteId: string, poNumber: string) => {
  requirePermission(actor, "quote.edit");
  const quote = await db.quote.findFirst({ where: { id: quoteId, shop: actor.shop } });
  if (!quote) throw new NotFoundError();
  await savePoNumber(async () => actor.admin, actor, quote, poNumber);
};

const paymentTermsSchema = z.object({
  templateId: z.string().nullable(),
  depositPct: z.number().int().min(1).max(99).nullable(),
});

// M10.4: payment terms + deposit, while the quote is a draft (they are part of what gets approved).
// null templateId = no terms (Shopify's default); a deposit needs terms.
const savePaymentTerms = async (actor: StaffActor, quoteId: string, input: z.input<typeof paymentTermsSchema>) => {
  requirePermission(actor, "quote.edit");
  const parsed = paymentTermsSchema.safeParse(input);
  if (!parsed.success) throw new UserError("quote.errors.depositRange");
  const { templateId, depositPct } = parsed.data;
  if (depositPct !== null && templateId === null) throw new UserError("quote.errors.depositNeedsTerms");
  const quote = await db.quote.findFirst({ where: { id: quoteId, shop: actor.shop } });
  if (!quote) throw new NotFoundError();
  if (quote.status !== "DRAFT") throw new ConflictError("quote.errors.termsLocked");
  // Shopify keeps terms on an existing draft order even when told to remove them (tested 2026-11-26).
  if (templateId === null && quote.paymentTermsTemplateId && quote.draftOrderId) {
    throw new UserError("quote.errors.termsCantBeRemoved");
  }
  const template = templateId === null ? null : (await getPaymentTermsTemplates(actor.admin)).find((t) => t.id === templateId);
  if (template === undefined) throw new UserError("quote.errors.unknownTerms");
  const data = { paymentTermsTemplateId: template?.id ?? null, paymentTermsName: template?.name ?? null, depositPct };
  await db.$transaction(async (tx) => {
    // Only while still a draft: someone may have submitted it since it was read.
    const { count } = await tx.quote.updateMany({ where: { id: quote.id, status: "DRAFT" }, data });
    if (count !== 1) throw new ConflictError("quote.errors.termsLocked");
    await audit(tx, actor, quote.id, "quote.payment_terms_set", data);
  });
  logger.info({ shop: actor.shop, quoteId, terms: data.paymentTermsName, depositPct }, "payment terms saved");
};

// M10.7: the quote's sales rep. Any status (a closed quote's rep still gets its emails); viewers can't be reps.
const assignQuote = async (actor: StaffActor, quoteId: string, userId: bigint) => {
  requirePermission(actor, "quote.assign");
  const member = await db.staffMember.findFirst({ where: { shop: actor.shop, shopifyUserId: userId } });
  if (!member || member.role === "VIEWER") throw new UserError("quote.errors.cantAssign");
  await db.$transaction(async (tx) => {
    const { count } = await tx.quote.updateMany({ where: { id: quoteId, shop: actor.shop }, data: { assignedToUserId: userId } });
    if (count !== 1) throw new NotFoundError();
    await audit(tx, actor, quoteId, "quote.assigned", { userId: userId.toString(), name: member.displayName });
  });
  logger.info({ shop: actor.shop, quoteId, userId: userId.toString() }, "quote assigned");
};

type BulkOp =
  | { op: "assign"; userId: bigint }
  | { op: "extend"; days: number } // from the current expiry (or today, if none or past)
  | { op: "expireOn"; localDate: string }
  | { op: "cancel"; reason?: string };
type BulkResult = { done: number; skipped: { key: string; count: number }[] };

// M10.7: one op on many quotes, each through the single-quote function (roles, status checks,
// audit per quote). Expected refusals are counted by reason; anything else still throws.
// ponytail: runs in the request, capped at a page of the list; a job if "select all matching" is added.
const bulkQuoteAction = async (actor: StaffActor, quoteIds: string[], op: BulkOp): Promise<BulkResult> => {
  const shop = await db.shop.findUniqueOrThrow({ where: { id: actor.shop } });
  const runOne = async (quoteId: string) => {
    if (op.op === "assign") return assignQuote(actor, quoteId, op.userId);
    if (op.op === "expireOn") return setExpiry(actor, quoteId, op.localDate);
    if (op.op === "cancel") return cancelQuote(actor, quoteId, op.reason);
    const quote = await db.quote.findFirst({ where: { id: quoteId, shop: actor.shop }, select: { expiresAt: true } });
    if (!quote) throw new NotFoundError();
    const now = new Date();
    const from = quote.expiresAt && quote.expiresAt > now ? quote.expiresAt : now;
    return setExpiry(actor, quoteId, localDateString(addDaysEndOfDay(from, op.days, shop.timezone), shop.timezone));
  };
  let done = 0;
  const skipped = new Map<string, number>();
  for (const quoteId of quoteIds) {
    try {
      await runOne(quoteId);
      done += 1;
    } catch (error) {
      if (!(error instanceof UserError)) throw error;
      skipped.set(error.key, (skipped.get(error.key) ?? 0) + 1);
    }
  }
  logger.info({ shop: actor.shop, op: op.op, quotes: quoteIds.length, done, skipped: Object.fromEntries(skipped) }, "bulk quote action");
  return { done, skipped: [...skipped].map(([key, count]) => ({ key, count })) };
};

const quoteLabel = (prefix: string, number: number) => `${prefix}${number}`;

export {
  QUOTE_STATUSES,
  TRANSITIONS,
  assignQuote,
  bulkQuoteAction,
  cancelQuote,
  createQuote,
  expireQuote,
  getQuote,
  insertQuote,
  listFiltersSchema,
  listQuotes,
  locationTerms,
  queueDraftDelete,
  quoteFields,
  quoteLabel,
  quoteWhere,
  savePaymentTerms,
  savePoNumber,
  searchFilters,
  setExpiry,
  setPoNumber,
  transition,
  viewFilters,
  viewQuery,
};
export type { BulkOp, BulkResult, ListFilters, QuoteAction, QuoteFilters, QuoteStatus };
