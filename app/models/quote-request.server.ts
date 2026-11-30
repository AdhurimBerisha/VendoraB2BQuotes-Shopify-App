import { logger } from "../lib/logger.server";
import type { Prisma } from "@prisma/client";
import type { AdminApiContext } from "@shopify/shopify-app-react-router/server";
import { z } from "zod";
import db from "../db.server";
import { ConflictError, ForbiddenError, NotFoundError, UserError } from "../lib/errors";
import { getBoss } from "../jobs/queue.server";
import { contactIdForLocation, getCompanyLocation, getContact } from "../shopify/companies.server";
import { findVariantsBySku } from "../shopify/products.server";
import type { CustomerActor, SystemActor, WebhookActor } from "./actor";
import { audit } from "./audit.server";
import { notify } from "./notify.server";
import { insertQuote, locationTerms, quoteLabel } from "./quote.server";
import { copyLines, type DraftLineInput, lineRows, priceLines } from "./version.server";

// Quotes buyers ask for (M3.5): a submitted checkout (draft order) or the theme's
// "Request a quote" button; M10.8: "Request again" on a past quote in the customer account;
// M10.10: the Shopify Flow action "Create quote". All become an unassigned DRAFT quote and email the managers.
type AgainFrom = {
  id: string;
  number: number;
  quoteDiscountPct: Prisma.Decimal | null;
  paymentTermsTemplateId: string | null;
  paymentTermsName: string | null;
  depositPct: number | null;
};
type RequestSource =
  | { kind: "draftOrder"; actor: WebhookActor; draftOrderId: string; skipped: number }
  | { kind: "button"; actor: CustomerActor; message: string | null }
  | { kind: "again"; actor: CustomerActor; message: string | null; from: AgainFrom }
  | { kind: "flow"; actor: SystemActor; message: string | null; runId: string };

type Location = NonNullable<Awaited<ReturnType<typeof getCompanyLocation>>>;

const createRequestedQuote = async (
  admin: AdminApiContext,
  shop: string,
  location: Location,
  contact: { id: string; customer?: { id: string } | null },
  input: DraftLineInput[],
  source: RequestSource,
) => {
  // Shopify first, outside the transaction (see saveDraftLines).
  // Request again: the old quote's discount, and lines whose product was deleted are left out.
  const again = source.kind === "again" ? source.from : null;
  const { lines, totals } = await priceLines(admin, shop, location.id, location.currency, input, again?.quoteDiscountPct ?? null, {
    skipMissing: again !== null,
  });
  const fromDraft = source.kind === "draftOrder";
  const message = source.kind === "draftOrder" ? null : source.message;

  await getBoss(); // start pg-boss outside the transaction (see enqueue)
  return db.$transaction(async (tx) => {
    const { quote, version } = await insertQuote(
      tx,
      shop,
      {
        companyId: location.company.id,
        companyLocationId: location.id,
        companyContactId: contact.id,
        contactCustomerId: contact.customer?.id ?? null,
        currencyCode: location.currency,
        // M10.4; request again (M10.8) keeps the old quote's terms, like duplicate.
        ...(again
          ? { paymentTermsTemplateId: again.paymentTermsTemplateId, paymentTermsName: again.paymentTermsName, depositPct: again.depositPct }
          : locationTerms(location)),
        ...(fromDraft && { draftOrderId: source.draftOrderId, syncStatus: "SYNCED" }), // the draft order exists
      },
      null,
    );
    await tx.quoteLine.createMany({ data: lineRows(version.id, lines, location.currency) });
    await tx.quoteVersion.update({
      where: { id: version.id },
      data: {
        quoteDiscountPct: again?.quoteDiscountPct ?? null,
        listTotal: totals.listTotal,
        subtotal: totals.subtotal,
        discountTotal: totals.discountTotal,
        total: totals.total,
        // The buyer's message is for staff, not for the quote document.
        internalNote: message,
      },
    });
    if (fromDraft) await tx.quote.update({ where: { id: quote.id }, data: { syncedVersionId: version.id } });
    await audit(tx, source.actor, quote.id, "quote.created", {
      number: quote.number,
      source: { draftOrder: "storefront", button: "storefront_button", again: "customer_again", flow: "flow" }[source.kind],
      ...(fromDraft && { draftOrderId: source.draftOrderId, skipped: source.skipped }),
      ...(source.kind === "flow" && { flowRunId: source.runId }),
      ...(again && { duplicatedFrom: again.number }),
    });
    if (again) await audit(tx, source.actor, again.id, "quote.requested_again", { to: quote.number });
    await notify(tx, shop, "quoteRequested", { kind: "managers" }, { quoteId: quote.id, comment: message ?? undefined });
    logger.info(
      { shop, quoteId: quote.id, source: source.kind, lines: lines.length, dropped: input.length - lines.length },
      "requested quote created",
    );
    return quote;
  });
};

// What the theme block posts: the cart's lines (numeric variant ids from /cart.js) and the
// buyer's current company location (Liquid customer.current_location.id).
const buttonRequestSchema = z.object({
  locationId: z.coerce.number().int().positive(),
  lines: z
    .array(z.object({ variantId: z.coerce.number().int().positive(), quantity: z.coerce.number().int().min(1).max(100_000) }))
    .min(1)
    .max(100),
  message: z.string().trim().max(1000).optional(),
});

// The "Request a quote" button (app proxy). The location comes from the browser, so the
// buyer must hold a role there; prices come from Shopify, never from the browser.
const requestQuoteFromStorefront = async (admin: AdminApiContext, shop: string, customerId: string, body: unknown) => {
  const parsed = buttonRequestSchema.safeParse(body);
  if (!parsed.success) throw new UserError("errors.invalidInput");
  const { locationId, lines, message } = parsed.data;
  const locationGid = `gid://shopify/CompanyLocation/${locationId}`;

  const [contactId, location] = await Promise.all([
    contactIdForLocation(admin, customerId, locationGid),
    getCompanyLocation(admin, locationGid),
  ]);
  if (!contactId || !location) {
    logger.warn({ shop, locationId }, "quote request refused: buyer can't buy for this location");
    throw new ForbiddenError();
  }
  const actor: CustomerActor = { type: "CUSTOMER", shop, customerId };
  const quote = await createRequestedQuote(
    admin,
    shop,
    location,
    { id: contactId, customer: { id: customerId } },
    lines.map((line) => ({ variantId: `gid://shopify/ProductVariant/${line.variantId}`, quantity: line.quantity })),
    { kind: "button", actor, message: message || null },
  );
  const shopRow = await db.shop.findUnique({ where: { id: shop }, select: { quotePrefix: true } });
  return quoteLabel(shopRow?.quotePrefix ?? "Q-", quote.number); // shown to the buyer
};

// M10.8: closed quotes a buyer may ask for again from the customer account page.
const AGAIN_FROM = ["ORDERED", "EXPIRED", "DECLINED"];

// "Request again": the same lines at today's catalog prices (overrides kept in the same currency),
// as a new unassigned DRAFT for staff to check; the buyer sees it once staff send it.
// companyIds come from Shopify for the logged-in buyer: another company's quote is a 404.
const requestQuoteAgain = async (
  admin: AdminApiContext,
  actor: CustomerActor,
  companyIds: string[],
  quoteId: string,
  message: string,
) => {
  if (message.length > 1000) throw new UserError("errors.invalidInput");
  const source = await db.quote.findFirst({
    where: { id: quoteId, shop: actor.shop, companyId: { in: companyIds } },
    include: { currentVersion: { include: { lines: { orderBy: { position: "asc" } } } } },
  });
  if (!source?.currentVersion) throw new NotFoundError();
  if (!AGAIN_FROM.includes(source.status)) throw new ConflictError("quote.errors.invalidTransition", { action: "again" });

  // Today's location and the buyer's role there (they may have left the company location).
  const [contactId, location] = await Promise.all([
    contactIdForLocation(admin, actor.customerId, source.companyLocationId),
    getCompanyLocation(admin, source.companyLocationId),
  ]);
  if (!contactId || !location) {
    logger.warn({ shop: actor.shop, quoteId }, "request again refused: buyer can't buy for this location");
    throw new ForbiddenError();
  }
  const input = copyLines(source.currentVersion.lines, location.currency === source.currencyCode);
  const quote = await createRequestedQuote(
    admin,
    actor.shop,
    location,
    { id: contactId, customer: { id: actor.customerId } },
    input,
    {
      kind: "again",
      actor,
      message: message.trim() || null,
      from: { ...source, quoteDiscountPct: source.currentVersion.quoteDiscountPct },
    },
  );
  const shopRow = await db.shop.findUnique({ where: { id: actor.shop }, select: { quotePrefix: true } });
  return quoteLabel(shopRow?.quotePrefix ?? "Q-", quote.number); // shown to the buyer
};

// M10.10: the Flow action's "Lines" field, one line each: "SKU, quantity" or "gid://shopify/ProductVariant/1, quantity"
// (quantity 1 if left out; comma, semicolon or tab). The last separator splits, so a SKU may hold commas.
const MAX_FLOW_LINES = 100;
const parseFlowLines = (text: string) => {
  const rows = text.split(/\r?\n/).map((row) => row.trim()).filter(Boolean);
  if (rows.length > MAX_FLOW_LINES) throw new UserError("flow.errors.tooManyLines", { max: MAX_FLOW_LINES });
  return rows.map((row, index) => {
    const [, ref, quantityText] = /^(.*?)(?:\s*[,;\t]\s*(\S+))?$/.exec(row) ?? [];
    const quantity = quantityText === undefined ? 1 : Number(quantityText);
    if (!ref || !Number.isInteger(quantity) || quantity < 1 || quantity > 100_000) {
      throw new UserError("flow.errors.badLine", { line: index + 1, text: row });
    }
    return { ref, quantity };
  });
};

// SKUs → variant ids; exact (case-insensitive) match, like the CSV import. Unknown or shared SKUs fail the step.
const SKU_BATCH = 50;
const resolveFlowLines = async (admin: AdminApiContext, rows: { ref: string; quantity: number }[]): Promise<DraftLineInput[]> => {
  const isGid = (ref: string) => ref.startsWith("gid://shopify/ProductVariant/");
  const skus = [...new Set(rows.filter((row) => !isGid(row.ref)).map((row) => row.ref))];
  const bySku = new Map<string, string[]>();
  for (let i = 0; i < skus.length; i += SKU_BATCH) {
    for (const variant of await findVariantsBySku(admin, skus.slice(i, i + SKU_BATCH))) {
      const key = (variant.sku ?? "").toLowerCase();
      bySku.set(key, [...(bySku.get(key) ?? []), variant.id]);
    }
  }
  const unknown = skus.filter((sku) => !bySku.has(sku.toLowerCase()));
  if (unknown.length) throw new UserError("flow.errors.unknownSkus", { skus: unknown.join(", ") });
  const shared = skus.filter((sku) => (bySku.get(sku.toLowerCase()) ?? []).length > 1);
  if (shared.length) throw new UserError("flow.errors.sharedSkus", { skus: shared.join(", ") });
  return rows.map((row) => ({
    variantId: isGid(row.ref) ? row.ref : (bySku.get(row.ref.toLowerCase()) ?? [])[0],
    quantity: row.quantity,
  }));
};

// "123" or "gid://shopify/CompanyLocation/123" → the gid; null when it's neither.
const toGid = (type: string, value: unknown) => {
  const text = String(value ?? "").trim();
  if (/^\d+$/.test(text)) return `gid://shopify/${type}/${text}`;
  return new RegExp(`^gid://shopify/${type}/\\d+$`).test(text) ? text : null;
};

type FlowProperties = Record<string, unknown>;

// M10.10: the Flow action "Create quote" (extensions/vendora-create-quote). A DRAFT quote at catalog prices
// for the contact at the location; errors are UserErrors (the route turns them into a failed Flow step).
// action_run_id makes a retried request return the quote it already made.
// ponytail: two copies of one run arriving at the same moment could both create; add a unique column if Flow ever does that.
const createQuoteFromFlow = async (admin: AdminApiContext, shop: string, runId: string, properties: FlowProperties) => {
  const done = await db.auditEvent.findFirst({
    where: { shop, action: "quote.created", data: { path: ["flowRunId"], equals: runId } },
    select: { quoteId: true },
  });
  const existing = done?.quoteId ? await db.quote.findFirst({ where: { id: done.quoteId, shop } }) : null;
  if (existing) {
    logger.info({ shop, runId, quoteId: existing.id }, "flow create quote: run already done");
    return existing;
  }

  const locationId = toGid("CompanyLocation", properties["Company location ID"]);
  const contactId = toGid("CompanyContact", properties.company_contact_id);
  if (!locationId) throw new UserError("flow.errors.badLocation");
  if (!contactId) throw new UserError("flow.errors.contactNotFound");
  const note = String(properties.Note ?? "").trim().slice(0, 1000) || null;
  const rows = parseFlowLines(String(properties.Lines ?? ""));

  const [location, contact] = await Promise.all([getCompanyLocation(admin, locationId), getContact(admin, contactId)]);
  if (!location) throw new UserError("flow.errors.locationNotFound");
  if (!contact) throw new UserError("flow.errors.contactNotFound");
  if (contact.company.id !== location.company.id) throw new UserError("flow.errors.contactNotInCompany");

  const input = await resolveFlowLines(admin, rows);
  const actor: SystemActor = { type: "SYSTEM", shop, reason: "flow" };
  const quote = await createRequestedQuote(admin, shop, location, contact, input, { kind: "flow", actor, message: note, runId });
  logger.info({ shop, runId, quoteId: quote.id, lines: input.length }, "flow create quote: done");
  return quote;
};

export { createQuoteFromFlow, createRequestedQuote, parseFlowLines, requestQuoteAgain, requestQuoteFromStorefront };
