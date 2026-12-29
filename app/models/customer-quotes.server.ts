import { logger } from "../lib/logger.server";
import db from "../db.server";
import { ConflictError, NotFoundError, UserError } from "../lib/errors";
import { isLinkOpen, quoteLink } from "../lib/signed-token.server";
import { getBoss } from "../jobs/queue.server";
import { clientIp } from "../lib/rate-limit.server";
import { companyIdsForCustomer } from "../shopify/companies.server";
import { authenticate, unauthenticated } from "../shopify.server";
import type { CustomerActor } from "./actor";
import type { DeclineReason } from "./quote";
import { raise } from "./attention.server";
import { audit } from "./audit.server";
import { addMessage, buyerMayWrite, cleanText, postBuyerMessage } from "./messages.server";
import { notify } from "./notify.server";
import { findPublicQuote, recordView } from "./public-quote.server";
import { PREPARING } from "./quote";
import { queueDraftDelete, savePoNumber, transition } from "./quote.server";

// Buyers in the customer account "Quotes" page (M3.4). Drafts and internal states stay hidden.
// M10.8: the page shows open (SENT) and past quotes in two sections, a page of 20 at a time.
// Past also has the EXPIRED quotes that were sent (sentThenExpired).
const VIEWS = { open: ["SENT"], past: ["ORDERED", "DECLINED"] } as const;
const VISIBLE = [...VIEWS.open, ...VIEWS.past];
// A quote the buyer asked for (storefront, request again) shows under Open as REQUESTED while staff prepare it,
// so the buyer knows it arrived. One they were already sent shows as UPDATING while staff make its next version.
// Staff's own drafts stay hidden.
const BUYER_SOURCES = ["storefront", "storefront_button", "customer_again"]; // quote.created `source` (quote-request.server.ts)
const PAGE = 20;
type CustomerView = keyof typeof VIEWS;

type CustomerQuote = {
  id: string;
  label: string;
  status: string;
  total: string; // decimal string; the extension formats it in the buyer's locale
  currencyCode: string;
  expiresAt: string | null;
  timeZone: string; // M10.1: the shop's zone, so the buyer sees the shop's expiry date, not their own day
  invoiceUrl: string | null; // checkout, or the quote page when the buyer must choose lines (M12.4)
  pdfUrl: string | null;
  poNumber: string | null; // M9.3
  paymentTerms: { name: string; depositPct: number | null } | null; // M10.4
  shopName: string; // M12.5: who the staff messages are from
  messages: { fromBuyer: boolean; body: string; at: string }[]; // M12.5: all of them, oldest first
};
type CustomerAction = "decline" | "changes";

// The token's dest is the shop domain, with or without https://.
const shopFromDest = (dest: string) => (dest.startsWith("http") ? new URL(dest).hostname : dest);

// The logged-in buyer behind a customer account extension request, and their companies.
// Throws a 401 Response without a valid session token or a logged-in customer (no `sub`).
// OPTIONS preflight requests are answered by the library (thrown Response).
const authenticateCustomer = async (request: Request) => {
  const { sessionToken, cors } = await authenticate.public.customerAccount(request);
  const shop = shopFromDest(sessionToken.dest);
  const customerId = sessionToken.sub;
  if (!customerId) throw cors(new Response(null, { status: 401 }));
  const { admin } = await unauthenticated.admin(shop);
  const companyIds = await companyIdsForCustomer(admin, customerId);
  const actor: CustomerActor = { type: "CUSTOMER", shop, customerId };
  return { actor, admin, companyIds, cors };
};

// Quotes of these companies now with staff that a buyer knows about: sent before (UPDATING), or asked for by a
// buyer (REQUESTED). Not staff's own drafts. Quote id → the status the buyer sees.
const preparingForBuyer = async (shop: string, companyIds: string[]) => {
  const shown = new Map<string, "REQUESTED" | "UPDATING">();
  const preparing = await db.quote.findMany({
    where: { shop, companyId: { in: companyIds }, status: { in: [...PREPARING] } },
    select: { id: true },
  });
  if (preparing.length === 0) return shown;
  const events = await db.auditEvent.findMany({
    where: {
      shop,
      quoteId: { in: preparing.map((quote) => quote.id) },
      OR: [
        { action: "quote.sent" },
        ...BUYER_SOURCES.map((source) => ({ action: "quote.created", data: { path: ["source"], equals: source } })),
      ],
    },
    select: { quoteId: true, action: true },
  });
  for (const { quoteId, action } of events) {
    if (!quoteId) continue;
    if (action === "quote.sent") shown.set(quoteId, "UPDATING");
    else if (!shown.has(quoteId)) shown.set(quoteId, "REQUESTED");
  }
  return shown;
};

// A draft or a quote waiting for approval expires too, so EXPIRED alone doesn't mean the buyer ever got it.
// Expired quote id → the last version sent to the buyer; quotes never sent are left out.
const sentThenExpired = async (shop: string, companyIds: string[]) => {
  const expired = await db.quote.findMany({
    where: { shop, companyId: { in: companyIds }, status: "EXPIRED" },
    select: { id: true },
  });
  const sent = await db.auditEvent.findMany({
    where: { shop, action: "quote.sent", quoteId: { in: expired.map((quote) => quote.id) } },
    orderBy: { createdAt: "asc" },
    select: { quoteId: true, data: true },
  });
  const lastSent = new Map<string, string>();
  for (const { quoteId, data } of sent) {
    const versionId = (data as { versionId?: string } | null)?.versionId;
    if (quoteId && versionId) lastSent.set(quoteId, versionId);
  }
  return lastSent;
};

// No internal notes, attention items or rep details: only what the buyer already received.
// Without a view: the last 50 of all (extensions before M10.8 call it that way).
const listCustomerQuotes = async (
  shop: string,
  companyIds: string[],
  page: { view: CustomerView; cursor?: string } | null = null,
): Promise<{ quotes: CustomerQuote[]; nextCursor: string | null }> => {
  if (companyIds.length === 0) return { quotes: [], nextCursor: null };
  const take = page ? PAGE : 50;
  const open = page?.view === "open";
  const lastSent = open ? new Map<string, string>() : await sentThenExpired(shop, companyIds);
  const preparing = open ? await preparingForBuyer(shop, companyIds) : null;
  const extraIds = [...(preparing ?? lastSent).keys()];
  const visible = { OR: [{ status: { in: page ? [...VIEWS[page.view]] : VISIBLE } }, { id: { in: extraIds } }] };
  const [shopRow, rows] = await Promise.all([
    db.shop.findUniqueOrThrow({ where: { id: shop } }),
    db.quote.findMany({
      where: { shop, companyId: { in: companyIds }, ...visible },
      include: {
        versions: { where: { id: { in: [...lastSent.values()] } }, select: { id: true, total: true } },
        currentVersion: {
          // M12.4: one line with a choice is enough to know the buyer must choose on the quote page.
          select: { total: true, versionNumber: true, lines: { where: { choice: { not: null } }, select: { id: true }, take: 1 } },
        },
        // All of them (M12.5): written only while SENT, rate-limited for the buyer.
        messages: { select: { author: true, body: true, createdAt: true }, orderBy: { createdAt: "asc" } },
      },
      orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
      take: take + 1,
      ...(page?.cursor ? { cursor: { id: page.cursor }, skip: 1 } : {}),
    }),
  ]);
  const quotes = rows.slice(0, take);
  const nextCursor = page && rows.length > take ? quotes[take - 1].id : null;
  // M10.3: opening this page shows the buyer every quote waiting for them, so it counts as a view.
  for (const quote of quotes) {
    await recordView(quote, quote.currentVersion?.versionNumber ?? 1, "account"); // SENT ones only
  }
  const now = Date.now();
  const list = quotes.map((quote) => {
    // The signed link stops working 7 days after expiry (M3.2); don't offer a dead link.
    const linkAlive = !quote.expiresAt || isLinkOpen(quote.expiresAt, now, now); // without a date: signed just now
    const link = quoteLink(process.env.SHOPIFY_APP_URL ?? "", {
      shop,
      quoteId: quote.id,
      version: quote.currentVersion?.versionNumber ?? 1,
    });
    // M12.4: with optional or alternative lines, Accept opens the quote page, where the buyer chooses.
    const hasChoices = !!quote.currentVersion?.lines.length;
    const withStaff = PREPARING.includes(quote.status);
    const status = withStaff ? (preparing?.get(quote.id) ?? "REQUESTED") : quote.status; // internal states (approval) stay with staff
    // It expired as an unsent revision: the buyer knows the version sent before it, whose link is replaced.
    const sentBefore = quote.versions.find((version) => version.id !== quote.currentVersionId);
    const total = withStaff ? null : (sentBefore ?? quote.currentVersion)?.total; // staff are still working on the price
    return {
      id: quote.id,
      label: `${shopRow.quotePrefix}${quote.number}`,
      status,
      total: total?.toString() ?? "0",
      currencyCode: quote.currencyCode,
      expiresAt: quote.expiresAt?.toISOString() ?? null,
      timeZone: shopRow.timezone,
      invoiceUrl: quote.status === "SENT" && quote.invoiceUrl ? (hasChoices && linkAlive ? link : quote.invoiceUrl) : null,
      poNumber: quote.poNumber,
      // Not the terms of a version that wasn't sent.
      paymentTerms: quote.paymentTermsName && !sentBefore && status !== "UPDATING" ? { name: quote.paymentTermsName, depositPct: quote.depositPct } : null,
      pdfUrl: linkAlive && !withStaff && !sentBefore ? `${link}/pdf` : null, // no PDF before staff send the prices
      shopName: shopRow.name ?? shop,
      messages: quote.messages
        .map((message) => ({ fromBuyer: message.author === "BUYER", body: message.body, at: message.createdAt.toISOString() })),
    };
  });
  return { quotes: list, nextCursor };
};

// Decline (→ DECLINED, draft order deleted) or request changes (stays SENT, needs attention).
// companyIds come from Shopify for the logged-in buyer: a quote of another company is a 404.
const customerAction = async (
  actor: CustomerActor,
  companyIds: string[],
  quoteId: string,
  action: CustomerAction,
  message: string,
  reason: DeclineReason | null = null, // M12.1: required to decline; the message is then optional except for OTHER
) => {
  const text = message.trim();
  const needsMessage = action === "changes" || reason === "OTHER";
  if ((needsMessage && !text) || text.length > 1000) throw new UserError("errors.invalidInput");
  if (action === "decline" && !reason) throw new UserError("errors.invalidInput");
  const { shop } = actor;
  const quote = await db.quote.findFirst({ where: { id: quoteId, shop, companyId: { in: companyIds } } });
  if (!quote) throw new NotFoundError();
  if (quote.status !== "SENT") throw new ConflictError("quote.errors.invalidTransition", { action });

  await getBoss(); // start pg-boss outside the transaction (see enqueue)
  await db.$transaction(async (tx) => {
    if (action === "decline") {
      await transition(tx, shop, quote.id, "decline", "DECLINED", { declineReason: reason });
      await audit(tx, actor, quote.id, "quote.declined", { reason, message: text });
      await queueDraftDelete(tx, shop, quote.id);
    } else {
      // Still waiting for the buyer on this version: a revise, cancel or payment since it was read wins.
      const { count } = await tx.quote.updateMany({
        where: { id: quote.id, shop, status: "SENT", currentVersionId: quote.currentVersionId },
        data: { lockVersion: { increment: 1 } },
      });
      if (count !== 1) throw new ConflictError("quote.errors.invalidTransition", { action });
      await raise(tx, shop, quote.id, { code: "CHANGES_REQUESTED", message: text }, { except: quote.assignedToUserId });
      await addMessage(tx, actor, quote.id, text, false); // M12.5: the first message of the thread
      await audit(tx, actor, quote.id, "quote.changes_requested", { message: text });
    }
    await notify(
      tx,
      shop,
      action === "decline" ? "quoteDeclined" : "changesRequested",
      { kind: "user", userId: quote.assignedToUserId },
      { quoteId: quote.id, ...(text ? { comment: text } : {}), ...(reason ? { declineReason: reason } : {}) },
    );
  });
  logger.info({ shop, quoteId: quote.id, action, reason }, "customer quote action");
};

// Decline or request changes from the public quote page. Whoever holds the link acts for the quote's contact
// (they can already accept it there). Returns what happened, for the reload; "closed" = not waiting for the buyer.
const linkAction = async (
  request: Request,
  token: string,
  action: CustomerAction,
  message: string,
  reason: DeclineReason | null = null,
): Promise<"declined" | "requested" | "limited" | "closed"> => {
  const { quote, superseded } = await findPublicQuote(request, token);
  if (superseded || quote.status !== "SENT") return "closed";
  const text = cleanText(message);
  if (action === "changes" && !buyerMayWrite(quote.shop, quote.id, clientIp(request))) return "limited";
  const actor: CustomerActor = { type: "CUSTOMER", shop: quote.shop, customerId: quote.contactCustomerId ?? "unknown" };
  try {
    await customerAction(actor, [quote.companyId], quote.id, action, text, reason);
  } catch (error) {
    if (error instanceof ConflictError) return "closed"; // revised, cancelled or paid since the check above
    throw error;
  }
  return action === "decline" ? "declined" : "requested";
};

// M12.5: a message from the customer account page.
const customerMessage = async (actor: CustomerActor, companyIds: string[], quoteId: string, body: string) => {
  const quote = await db.quote.findFirst({ where: { id: quoteId, shop: actor.shop, companyId: { in: companyIds } } });
  if (!quote) throw new NotFoundError();
  await postBuyerMessage(actor, quote, body);
};

// M9.3: the buyer adds their PO number to a sent quote before paying.
const customerSetPoNumber = async (actor: CustomerActor, companyIds: string[], quoteId: string, poNumber: string) => {
  const quote = await db.quote.findFirst({ where: { id: quoteId, shop: actor.shop, companyId: { in: companyIds } } });
  if (!quote) throw new NotFoundError();
  if (quote.status !== "SENT") throw new ConflictError("quote.errors.poNumberClosed");
  await savePoNumber(async () => (await unauthenticated.admin(actor.shop)).admin, actor, quote, poNumber);
};

export { authenticateCustomer, customerAction, customerMessage, customerSetPoNumber, linkAction, listCustomerQuotes, shopFromDest };
export type { CustomerAction, CustomerQuote, CustomerView };
