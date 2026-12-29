import { logger } from "../lib/logger.server";
import type { QuoteLine } from "@prisma/client";
import db from "../db.server";
import { getBoss } from "../jobs/queue.server";
import { ConflictError, UserError } from "../lib/errors";
import { createI18n } from "../lib/i18n";
import { D, type Money } from "../lib/money";
import { getDraftOrder } from "../shopify/draft-orders.server";
import { clientIp, rateLimit } from "../lib/rate-limit.server";
import { isLinkOpen, verifyQuoteToken } from "../lib/signed-token.server";
import { unauthenticated } from "../shopify.server";
import type { CustomerActor } from "./actor";
import type { QuantityRequest } from "./attention";
import { raise } from "./attention.server";
import { audit } from "./audit.server";
import { addMessage, buyerMayWrite, cleanText, postBuyerMessage } from "./messages.server";
import { notify } from "./notify.server";
import { buyerSelection, storedPriced, totals } from "./pricing";
import { PREPARING, lineName } from "./quote";
import { savePoNumber } from "./quote.server";
import { queueSync, runSync } from "./sync.server";
import { diffVersions } from "./version.server";

// Headers for every /q/* response: not indexed, the token never leaks in a Referer to another site,
// not cached, no MIME sniffing. same-origin, not no-referrer: with no-referrer browsers send
// `Origin: null` on the accept form's POST and React Router's CSRF check rejects it (M9.3).
const PUBLIC_HEADERS = {
  "X-Robots-Tag": "noindex",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "same-origin",
  "Cache-Control": "private, no-store",
};

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const MAX_LISTED = 20; // M13.3: changed lines named in the thread and the banner; the rest are only counted

// Bad, expired and unknown links all get the same 404, so nothing leaks.
const notFound = () => new Response("Not found", { status: 404, headers: PUBLIC_HEADERS });

// What the page tells the buyer about the quote itself (a publicQuote.* text), or null while nothing is special.
const buyerNotice = (status: string, superseded: boolean) => {
  if (status === "CANCELLED" || status === "EXPIRED") return "unavailable"; // no newer version is coming either
  if (status === "ORDERED") return "ordered";
  if (status === "DECLINED") return "declined";
  if (!superseded) return null;
  return PREPARING.includes(status) ? "updating" : "superseded"; // a newer version: not sent yet, or sent
};

// The quote behind a signed link (M3.2). Throws 429 or 404 Responses.
// The shop comes from the signed token, never from the URL.
const findPublicQuote = async (request: Request, token: string) => {
  if (!rateLimit(`q:${clientIp(request)}`)) {
    throw new Response("Too many requests", { status: 429, headers: PUBLIC_HEADERS });
  }
  const payload = verifyQuoteToken(token);
  if (!payload) throw notFound();

  const [quote, shop] = await Promise.all([
    db.quote.findFirst({
      where: { id: payload.quoteId, shop: payload.shop },
      include: {
        versions: {
          where: { versionNumber: payload.version },
          include: { lines: { orderBy: { position: "asc" } } },
        },
      },
    }),
    db.shop.findUnique({ where: { id: payload.shop } }),
  ]);
  const version = quote?.versions[0];
  if (!quote || !version || !shop || shop.uninstalledAt || !isLinkOpen(quote.expiresAt, payload.exp)) {
    logger.info({ shop: payload.shop, quoteId: payload.quoteId, version: payload.version }, "public quote not found");
    throw notFound();
  }
  // A newer version exists: the old link shows no data.
  const superseded = quote.currentVersionId !== version.id;
  return { quote, version, shop, superseded, notice: buyerNotice(quote.status, superseded) };
};

type ViewSource = "page" | "pdf" | "account";

// M10.3: at most one "viewed" event per version per hour (so "Viewed 4×" means something, and a revision
// opened right after the old version still counts as opened), and the rep's email at most once a day per
// quote. Whoever opens it acts for the quote's contact.
const recordView = async (
  quote: { id: string; shop: string; status: string; contactCustomerId: string | null; assignedToUserId: bigint | null },
  version: number,
  source: ViewSource,
) => {
  // Only a quote waiting for the buyer: reopening an ordered or closed one isn't news for the rep.
  if (quote.status !== "SENT") return;
  const now = Date.now();
  const today = await db.auditEvent.findMany({
    where: { shop: quote.shop, quoteId: quote.id, action: "quote.viewed", createdAt: { gte: new Date(now - DAY_MS) } },
    select: { createdAt: true, data: true },
  });
  const viewed = (event: (typeof today)[number]) =>
    now - event.createdAt.getTime() < HOUR_MS && (event.data as { version?: number } | null)?.version === version;
  if (today.some(viewed)) return;
  const actor = { type: "CUSTOMER" as const, shop: quote.shop, customerId: quote.contactCustomerId ?? "unknown" };
  await audit(db, actor, quote.id, "quote.viewed", { version, source });
  if (today.length === 0) await notify(db, quote.shop, "quoteViewed", { kind: "user", userId: quote.assignedToUserId }, { quoteId: quote.id });
};

type PublicQuote = Awaited<ReturnType<typeof findPublicQuote>>;

// M13.2: what differs from the last version the buyer was sent; versions that never went out are skipped.
// null = nothing to show: the first one sent, no visible change, or this version itself never went out (a
// revision that expired as a draft still opens).
const changesSinceSent = async ({ quote, version }: Pick<PublicQuote, "quote" | "version">, money: (value: Money) => string) => {
  if (version.versionNumber === 1) return null;
  const events = await db.auditEvent.findMany({
    where: { shop: quote.shop, quoteId: quote.id, action: "quote.sent" },
    select: { data: true },
  });
  const sentIds = events.flatMap((event) => {
    const versionId = (event.data as { versionId?: string } | null)?.versionId;
    return versionId ? [versionId] : [];
  });
  if (!sentIds.includes(version.id)) return null;
  const before = await db.quoteVersion.findFirst({
    where: { quoteId: quote.id, id: { in: sentIds }, versionNumber: { lt: version.versionNumber } },
    orderBy: { versionNumber: "desc" },
    include: { lines: { orderBy: { position: "asc" } } },
  });
  if (!before) return null;
  const lines = diffVersions(before, version, money);
  const [oldDiscount, newDiscount] = [before, version].map((item) => D(item.quoteDiscountPct ?? 0).toString());
  const quoteDiscount = oldDiscount === newDiscount ? null : { before: oldDiscount, after: newDiscount };
  return lines.length > 0 || quoteDiscount ? { since: before.versionNumber, lines, quoteDiscount } : null;
};

// M12.4: the buyer's optional / alternative picks. Saved on the sent version, its totals recomputed, and the
// draft order rebuilt right away (the queued job finds it done). Returns the checkout link, or null when
// Shopify couldn't take it (staff get the attention item). An unchanged choice just returns the link.
const chooseLines = async ({ quote, version }: PublicQuote, actor: CustomerActor, picked: string[]) => {
  const selection = buyerSelection(version.lines, picked);
  if (!selection) throw new UserError("publicQuote.errors.badChoice");
  if (version.lines.every((line, index) => line.selected === selection[index])) {
    // Saved on an earlier try: the checkout matches only once synced. Still syncing: try again shortly.
    // FAILED or NEEDS_ATTENTION: fall through and sync again, never hand out a checkout with the old lines.
    if (quote.syncStatus === "SYNCED") return quote.invoiceUrl;
    if (quote.syncStatus === "QUEUED" || quote.syncStatus === "SYNCING") return null;
  }

  const chosen = version.lines.filter((_, index) => selection[index]);
  const sums = totals(chosen.map(storedPriced), version.quoteDiscountPct, quote.currencyCode);
  const ids = (lines: QuoteLine[]) => lines.map((line) => line.id);
  await getBoss(); // start pg-boss outside the transaction (see enqueue)
  try {
    await db.$transaction(async (tx) => {
      // Still waiting for the buyer on this version: a revise or cancel since the page loaded wins.
      const { count } = await tx.quote.updateMany({
        where: { id: quote.id, shop: quote.shop, status: "SENT", currentVersionId: version.id },
        data: { lockVersion: { increment: 1 } },
      });
      if (count !== 1) throw new ConflictError("publicQuote.errors.choiceFailed");
      await tx.quoteLine.updateMany({ where: { versionId: version.id, id: { in: ids(chosen) } }, data: { selected: true } });
      await tx.quoteLine.updateMany({ where: { versionId: version.id, id: { notIn: ids(chosen) } }, data: { selected: false } });
      await tx.quoteVersion.update({
        where: { id: version.id },
        data: { listTotal: sums.listTotal, subtotal: sums.subtotal, discountTotal: sums.discountTotal, total: sums.total },
      });
      await audit(tx, actor, quote.id, "quote.lines_chosen", {
        version: version.versionNumber,
        lines: chosen.map((line) => line.titleSnapshot),
      });
      await queueSync(tx, actor, quote.id);
    });
  } catch (error) {
    // A sync already running, or the quote changed since the page loaded: the buyer tries again.
    if (error instanceof UserError && !(error instanceof ConflictError)) throw error;
    logger.warn({ shop: quote.shop, quoteId: quote.id, error: String(error) }, "buyer choice not saved");
    return null;
  }

  const { admin } = await unauthenticated.admin(quote.shop);
  try {
    await runSync(admin, { shop: quote.shop, quoteId: quote.id, op: "upsert" });
  } catch (error) {
    // Throttled or ambiguous: the queued job retries; the buyer tries again in a minute.
    logger.warn({ shop: quote.shop, quoteId: quote.id, error: String(error) }, "buyer choice sync deferred");
    return null;
  }
  const after = await db.quote.findUniqueOrThrow({ where: { id: quote.id } });
  const draft = after.syncStatus === "SYNCED" && after.draftOrderId ? await getDraftOrder(admin, after.draftOrderId) : null;
  logger.info(
    { shop: quote.shop, quoteId: quote.id, lines: chosen.length, total: sums.total.toString(), syncStatus: after.syncStatus },
    "buyer chose lines",
  );
  if (!draft?.invoiceUrl) return null;
  // The docs don't promise the link survives a line change, so keep Shopify's current one.
  if (draft.invoiceUrl !== after.invoiceUrl) {
    await db.quote.update({ where: { id: quote.id }, data: { invoiceUrl: draft.invoiceUrl } });
  }
  return draft.invoiceUrl;
};

// M9.3: "Review and accept" on the public page saves the PO number (if changed) and, for a quote with
// optional or alternative lines, the buyer's picks (M12.4); then the buyer goes to Shopify's checkout.
// Returns where to send them: the checkout, or back to the page if it closed or the update failed.
const acceptPublicQuote = async (request: Request, token: string, poNumber: string, picked: string[]) => {
  const found = await findPublicQuote(request, token);
  const { quote, version, superseded } = found;
  if (superseded || quote.status !== "SENT" || !quote.invoiceUrl) return `/q/${token}`;
  // Whoever holds the link acts for the quote's contact (as in recordView).
  const actor: CustomerActor = { type: "CUSTOMER", shop: quote.shop, customerId: quote.contactCustomerId ?? "unknown" };
  if (poNumber.trim() !== (quote.poNumber ?? "")) {
    await savePoNumber(async () => (await unauthenticated.admin(quote.shop)).admin, actor, quote, poNumber);
  }
  if (!version.lines.some((line) => line.choice !== null)) return quote.invoiceUrl;
  return (await chooseLines(found, actor, picked)) ?? `/q/${token}?choice=failed`;
};

// M12.5: a message from the public page. Returns what to tell the buyer after the reload.
// Too long or empty is a UserError (the form's maxLength and required stop that in a browser).
const postPublicMessage = async (request: Request, token: string, body: string): Promise<"sent" | "limited" | "closed"> => {
  const { quote, superseded } = await findPublicQuote(request, token);
  if (superseded || quote.status !== "SENT") return "closed";
  // The link's holder acts as the contact, so the limit is per IP: someone else can't use up the buyer's.
  const actor: CustomerActor = { type: "CUSTOMER", shop: quote.shop, customerId: quote.contactCustomerId ?? "unknown" };
  try {
    await postBuyerMessage(actor, quote, body, clientIp(request));
  } catch (error) {
    if (error instanceof UserError && error.status === 429) return "limited";
    throw error;
  }
  return "sent";
};

// M13.3: the buyer asks for other quantities (line id → quantity, whole numbers checked by the route). The quote,
// its price and its checkout stay as they are: the numbers go to the thread and to an attention item, and staff
// start a new version with them (reviseWithQuantities). Returns what to tell the buyer after the reload.
const requestQuantities = async (
  request: Request,
  token: string,
  wanted: ReadonlyMap<string, number>,
  note: string,
): Promise<"requested" | "unchanged" | "limited" | "closed"> => {
  const { quote, version, superseded } = await findPublicQuote(request, token);
  if (superseded || quote.status !== "SENT") return "closed";
  if ([...wanted.keys()].some((id) => !version.lines.some((line) => line.id === id))) throw new UserError("errors.invalidInput");
  const text = cleanText(note);
  const { t } = createI18n("en"); // ponytail: English only until a second language exists
  const changed = version.lines.flatMap((line) => {
    const to = wanted.get(line.id) ?? line.quantity;
    return to === line.quantity
      ? []
      : [{ id: line.id, title: lineName(line.titleSnapshot, line.choice, t), from: line.quantity, to }];
  });
  if (changed.length === 0) return "unchanged";
  if (!buyerMayWrite(quote.shop, quote.id, clientIp(request))) return "limited";

  const listed = changed.slice(0, MAX_LISTED).map((line) => t("publicQuote.quantities.change", line));
  if (changed.length > MAX_LISTED) listed.push(t("publicQuote.quantities.more", { count: changed.length - MAX_LISTED }));
  const message = [t("publicQuote.quantities.message"), ...listed, ...(text ? ["", text] : [])].join("\n");
  const data: QuantityRequest = { versionId: version.id, lines: changed.map((line) => ({ id: line.id, quantity: line.to })) };
  // Whoever holds the link acts for the quote's contact (as in recordView).
  const actor: CustomerActor = { type: "CUSTOMER", shop: quote.shop, customerId: quote.contactCustomerId ?? "unknown" };

  await getBoss(); // start pg-boss outside the transaction (see enqueue)
  const saved = await db.$transaction(async (tx) => {
    // Still waiting for the buyer on this version: a revise, cancel or payment since the page loaded wins.
    // The new lockVersion stops a rep who is revising with the numbers of an earlier request.
    const { count } = await tx.quote.updateMany({
      where: { id: quote.id, shop: quote.shop, status: "SENT", currentVersionId: version.id },
      data: { lockVersion: { increment: 1 } },
    });
    if (count !== 1) return false;
    // The note is only in the thread, where customer redaction finds it.
    await raise(tx, quote.shop, quote.id, { code: "QUANTITIES_REQUESTED", message: listed.join(", "), data }, { except: quote.assignedToUserId });
    await addMessage(tx, actor, quote.id, message, false);
    await audit(tx, actor, quote.id, "quote.quantities_requested", {
      version: version.versionNumber,
      lines: changed.map(({ title, from, to }) => ({ title, from, to })),
    });
    await notify(tx, quote.shop, "changesRequested", { kind: "user", userId: quote.assignedToUserId }, { quoteId: quote.id, comment: message });
    return true;
  });
  if (!saved) return "closed";
  logger.info({ shop: quote.shop, quoteId: quote.id, lines: changed.length }, "buyer asked for other quantities");
  return "requested";
};

export {
  PUBLIC_HEADERS,
  acceptPublicQuote,
  changesSinceSent,
  findPublicQuote,
  notFound,
  postPublicMessage,
  recordView,
  requestQuantities,
};
export type { ViewSource };
