import { logger } from "../lib/logger.server";
import type { AdminApiContext } from "@shopify/shopify-app-react-router/server";
import type { Prisma } from "@prisma/client";
import db from "../db.server";
import { getBoss } from "../jobs/queue.server";
import { ConflictError, NotFoundError, UserError } from "../lib/errors";
import { createI18n } from "../lib/i18n";
import { rateLimit } from "../lib/rate-limit.server";
import { quoteLink } from "../lib/signed-token.server";
import { getContact } from "../shopify/companies.server";
import { sendInvoice } from "../shopify/draft-orders.server";
import type { CustomerActor, StaffActor } from "./actor";
import { audit } from "./audit.server";
import { notify } from "./notify.server";
import { requirePermission } from "./permissions";

// M12.5: the thread between staff and the buyer. Both sides write only while the quote is SENT.
const MAX_LENGTH = 1000;
const BUYER_LIMIT = 10; // messages per hour per quote and sender

type Tx = Prisma.TransactionClient;

// A browser counts a line break in a text area as one character (maxLength) but sends it as \r\n.
const cleanText = (body: string) => {
  const text = body.replace(/\r\n/g, "\n").trim();
  if (text.length > MAX_LENGTH) throw new UserError("quote.messages.invalid");
  return text;
};
const cleanBody = (body: string) => {
  const text = cleanText(body);
  if (!text) throw new UserError("quote.messages.invalid");
  return text;
};

// Counts one message or quantity request (M13.3) from the buyer; false = over the hourly limit.
const buyerMayWrite = (shop: string, quoteId: string, sender: string) =>
  rateLimit(`message:${shop}:${quoteId}:${sender}`, BUYER_LIMIT, 3_600_000);

const listMessages = (shop: string, quoteId: string) =>
  db.quoteMessage.findMany({ where: { shop, quoteId }, orderBy: { createdAt: "asc" } });

// The buyer's last words that staff haven't answered in writing, or null. A request with only quantities
// (requestQuantities) has no question: a new version answers it.
const unansweredMessage = (messages: { author: string; body: string }[]): string | null => {
  const last = messages.at(-1);
  if (last?.author !== "BUYER") return null;
  const { t } = createI18n("en"); // ponytail: English only, like the request text itself
  if (!last.body.startsWith(t("publicQuote.quantities.message"))) return last.body;
  const note = last.body.indexOf("\n\n"); // the note comes after an empty line
  return note === -1 ? null : last.body.slice(note + 2);
};

// Also used by "Request changes" (customerAction) and requestQuantities, inside their transactions; those have
// their own audit entries.
const addMessage = async (tx: Tx, actor: StaffActor | CustomerActor, quoteId: string, body: string, audited = true) => {
  const staff = actor.type === "STAFF";
  await tx.quoteMessage.create({
    data: {
      shop: actor.shop,
      quoteId,
      author: staff ? "STAFF" : "BUYER",
      staffUserId: staff ? actor.userId : null,
      customerId: staff ? null : actor.customerId,
      body,
    },
  });
  if (audited) await audit(tx, actor, quoteId, "quote.message", { author: staff ? "STAFF" : "BUYER" });
};

// Where and how to write to a quote's buyer through Shopify's invoice email: the contact's address, the
// quote's label and its link. null = the contact has no email address.
const buyerEmail = async (
  admin: AdminApiContext,
  quote: { id: string; shop: string; number: number; companyContactId: string; currentVersion: { versionNumber: number } | null },
) => {
  const contact = await getContact(admin, quote.companyContactId);
  const to = contact?.customer?.defaultEmailAddress?.emailAddress;
  if (!to) return null;
  const shop = await db.shop.findUniqueOrThrow({ where: { id: quote.shop } });
  const link = quoteLink(process.env.SHOPIFY_APP_URL ?? "", {
    shop: quote.shop,
    quoteId: quote.id,
    version: quote.currentVersion?.versionNumber ?? 1,
  });
  return { to, label: `${shop.quotePrefix}${quote.number}`, link };
};

// Saved first; then Shopify's invoice email tells the buyer (from the store's sender, with the
// quote link to reply). Returns why the email failed (an i18n key under quote.messages), if it did:
// the message stays saved either way.
const postStaffMessage = async (
  actor: StaffActor,
  quoteId: string,
  body: string,
): Promise<{ emailError: "emailNoAddress" | "emailFailed" | null }> => {
  requirePermission(actor, "quote.send");
  const text = cleanBody(body);
  const quote = await db.quote.findFirst({
    where: { id: quoteId, shop: actor.shop },
    include: { currentVersion: { select: { versionNumber: true } } },
  });
  if (!quote) throw new NotFoundError();
  if (quote.status !== "SENT" || !quote.draftOrderId) throw new ConflictError("quote.messages.closed");
  await db.$transaction((tx) => addMessage(tx, actor, quote.id, text));

  try {
    const buyer = await buyerEmail(actor.admin, quote);
    if (!buyer) return { emailError: "emailNoAddress" };
    const { to, label, link } = buyer;
    // ponytail: English only until a second language exists; then the contact's customer locale.
    const { t } = createI18n("en");
    await sendInvoice(actor.admin, quote.draftOrderId, {
      to,
      subject: t("quote.messages.emailSubject", { label }),
      customMessage: `${text}\n\n${t("quote.messages.emailReply")}: ${link}`,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.warn({ shop: actor.shop, quoteId, error: message }, "message email to buyer failed");
    return { emailError: "emailFailed" };
  }
  logger.info({ shop: actor.shop, quoteId }, "staff message sent");
  return { emailError: null };
};

// From the public quote page or the customer account page: the caller has checked who the buyer is.
const postBuyerMessage = async (
  actor: CustomerActor,
  quote: { id: string; status: string; assignedToUserId: bigint | null },
  body: string,
  sender: string = actor.customerId, // the public page passes the IP (everyone there is the contact)
) => {
  const text = cleanBody(body);
  if (quote.status !== "SENT") throw new ConflictError("quote.messages.closed");
  if (!buyerMayWrite(actor.shop, quote.id, sender)) throw new UserError("quote.messages.rateLimited", {}, 429);
  await getBoss(); // start pg-boss outside the transaction (see enqueue)
  await db.$transaction(async (tx) => {
    await addMessage(tx, actor, quote.id, text);
    await notify(tx, actor.shop, "buyerMessage", { kind: "user", userId: quote.assignedToUserId }, { quoteId: quote.id, comment: text });
  });
  logger.info({ shop: actor.shop, quoteId: quote.id }, "buyer message posted");
};

export { addMessage, buyerEmail, buyerMayWrite, cleanText, listMessages, postBuyerMessage, postStaffMessage, unansweredMessage };
