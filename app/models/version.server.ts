import { logger } from "../lib/logger.server";
import type { QuoteLine } from "@prisma/client";
import db from "../db.server";
import { addDaysEndOfDay } from "../lib/dates";
import { ConflictError, NotFoundError, UserError } from "../lib/errors";
import { D, type Money } from "../lib/money";
import { ShopifyDenied } from "../shopify/client.server";
import { getUnitCosts, getVariantPrices, type VariantPrice } from "../shopify/products.server";
import { unauthenticated } from "../shopify.server";
import type { StaffActor } from "./actor";
import { BUYER_REQUESTS, type QuantityRequest, attentionItems } from "./attention";
import { clearAttention } from "./attention.server";
import { audit } from "./audit.server";
import { requirePermission } from "./permissions";
import {
  type Choice,
  type LineProblem,
  type PriceBreak,
  type PricedLine,
  breaksLabel,
  choiceError,
  defaultSelection,
  lineKey,
  lineTotal,
  quantityProblems,
  quotedUnitPrice,
  storedBreaks,
  totals,
} from "./pricing";
import { insertQuote, quoteFields, transition } from "./quote.server";

// What staff choose per line. Catalog lines are priced from Shopify for the quote's company
// location; custom lines (freight, fees, services; M9.2) carry their own title, unit price and
// optional unit cost (M10.2). priceBreaks are staff's own tiers (M12.3); none = Shopify's breaks apply.
// choice (M12.4): null/absent = required, OPTIONAL, or an alternative group A–E.
type DraftLineInput =
  | {
      variantId: string;
      quantity: number;
      overridePrice?: Money | null;
      discountPct?: Money | null;
      priceBreaks?: PriceBreak[] | null;
      choice?: Choice | null;
    }
  | {
      custom: { title: string; price: Money; cost?: Money | null };
      quantity: number;
      discountPct?: Money | null;
      priceBreaks?: PriceBreak[] | null;
      choice?: Choice | null;
    };

// A saved line back to input (refresh, duplicate, import, keeping Shopify's version).
const toLineInput = (line: QuoteLine): DraftLineInput => {
  const priceBreaks = line.ownPriceBreaks ? storedBreaks(line.priceBreaks) : null;
  return line.variantId
    ? {
        variantId: line.variantId,
        quantity: line.quantity,
        overridePrice: line.overridePrice,
        discountPct: line.discountPct,
        priceBreaks,
        choice: line.choice as Choice | null,
      }
    : {
        custom: { title: line.titleSnapshot, price: line.catalogPrice, cost: line.unitCost },
        quantity: line.quantity,
        discountPct: line.discountPct,
        priceBreaks,
        choice: line.choice as Choice | null,
      };
};

// A quote's lines copied into a new quote (duplicate, M10.8 request again). Override and custom
// prices and own price breaks are in the old currency: in another currency they're dropped (custom lines entirely).
// A percentage discount still makes sense.
const copyLines = (lines: QuoteLine[], sameCurrency: boolean): DraftLineInput[] =>
  lines.flatMap((line): DraftLineInput[] => {
    const copy = toLineInput(line);
    if (sameCurrency) return [copy];
    return "variantId" in copy ? [{ ...copy, overridePrice: null, priceBreaks: null }] : [];
  });

const lineProblems = (
  price: VariantPrice,
  quantity: number,
  quoteCurrency: string,
): LineProblem[] => {
  const problems = quantityProblems(quantity, price.quantityRule);
  if (price.status !== "ACTIVE") problems.push("PRODUCT_NOT_ACTIVE");
  if (price.isGiftCard) problems.push("GIFT_CARD");
  // The location's market changed after the quote was created (D-14: one currency per quote).
  if (price.currencyCode !== quoteCurrency) problems.push("CURRENCY_MISMATCH");
  if (price.tracked && price.inventoryQuantity !== null && price.inventoryQuantity < quantity) {
    problems.push("OUT_OF_STOCK");
  }
  return problems;
};

const lineTitle = (price: VariantPrice) =>
  price.title === "Default Title" ? price.productTitle : `${price.productTitle} – ${price.title}`;

// M10.2: unit costs with the staff member's token; if Shopify won't show them costs, with the shop's
// offline token, so their saves still keep the costs that managers see.
const unitCostsFor = async (admin: StaffActor["admin"], shop: string, variantIds: string[]) => {
  if (variantIds.length === 0) return new Map<string, { amount: string; currencyCode: string }>();
  try {
    return await getUnitCosts(admin, variantIds);
  } catch (error) {
    if (!(error instanceof ShopifyDenied)) throw error;
    const { admin: offline } = await unauthenticated.admin(shop);
    return getUnitCosts(offline, variantIds);
  }
};

// Prices lines at the company location (Shopify, so call it outside any transaction).
// skipMissing drops lines whose variant was deleted instead of failing (duplicating an old quote).
const priceLines = async (
  admin: StaffActor["admin"],
  shop: string,
  companyLocationId: string,
  currency: string,
  input: DraftLineInput[],
  quoteDiscountPct: Money | null,
  { skipMissing = false } = {},
) => {
  const variantIds = [...new Set(input.flatMap((line) => ("variantId" in line ? [line.variantId] : [])))];
  const prices = await getVariantPrices(admin, variantIds, companyLocationId);
  const costs = await unitCostsFor(admin, shop, variantIds);
  const found = skipMissing ? input.filter((line) => !("variantId" in line) || prices.has(line.variantId)) : input;
  const lines = found.map((line) => {
    const ownBreaks = line.priceBreaks?.length ? line.priceBreaks : null;
    if ("custom" in line) {
      // No catalog, stock or quantity rules: the entered price is the list price.
      const priced: PricedLine = {
        quantity: line.quantity,
        catalogPrice: line.custom.price,
        discountPct: line.discountPct ?? null,
        priceBreaks: ownBreaks ?? [],
      };
      const unitCost = line.custom.cost ?? null;
      return {
        kind: "custom" as const,
        title: line.custom.title,
        priced,
        ownBreaks: !!ownBreaks,
        unitCost,
        problems: [] as LineProblem[],
        choice: line.choice ?? null,
      };
    }
    const price = prices.get(line.variantId);
    if (!price) throw new UserError("quote.errors.variantNotFound", { variantId: line.variantId });
    // Staff's own breaks, else Shopify's; an override replaces Shopify's pricing, breaks included.
    const catalogBreaks = line.overridePrice
      ? []
      : price.priceBreaks.map((priceBreak) => ({ minimumQuantity: priceBreak.minimumQuantity, price: D(priceBreak.price) }));
    const priced: PricedLine = {
      quantity: line.quantity,
      catalogPrice: D(price.price),
      overridePrice: line.overridePrice ?? null,
      discountPct: line.discountPct ?? null,
      priceBreaks: ownBreaks ?? catalogBreaks,
    };
    // Costs are in the shop's currency: a quote in another currency has no margin (M10.2).
    const cost = costs.get(line.variantId);
    const unitCost = cost && cost.currencyCode === currency ? D(cost.amount) : null;
    return {
      kind: "catalog" as const,
      price,
      priced,
      ownBreaks: !!ownBreaks,
      unitCost,
      problems: lineProblems(price, line.quantity, currency),
      choice: line.choice ?? null,
    };
  });
  // M12.4: the version's totals are the chosen lines; a new save starts from the default choice.
  const selection = defaultSelection(lines.map((line) => line.choice));
  const chosen = lines.filter((_, index) => selection[index]);
  return {
    lines: lines.map((line, index) => ({ ...line, selected: selection[index] })),
    totals: totals(chosen.map((line) => line.priced), quoteDiscountPct, currency),
  };
};
type PricedLines = Awaited<ReturnType<typeof priceLines>>;

// QuoteLine rows for one version.
const lineRows = (versionId: string, lines: PricedLines["lines"], currency: string) =>
  lines.map((line, index) => {
    const { priced, problems } = line;
    const price = line.kind === "catalog" ? line.price : null;
    return {
      versionId,
      position: index,
      variantId: price?.id ?? null,
      productId: price?.productId ?? null,
      sku: price?.sku ?? null,
      titleSnapshot: line.kind === "catalog" ? lineTitle(line.price) : line.title,
      quantity: priced.quantity,
      catalogPrice: priced.catalogPrice,
      overridePrice: priced.overridePrice ?? null,
      unitCost: line.unitCost,
      discountPct: priced.discountPct ?? null,
      lineTotal: lineTotal(priced, currency),
      problems: problems.length ? problems : undefined,
      priceBreaks: priced.priceBreaks?.length
        ? [...priced.priceBreaks]
            .sort((a, b) => a.minimumQuantity - b.minimumQuantity)
            .map((priceBreak) => ({ minimumQuantity: priceBreak.minimumQuantity, price: priceBreak.price.toString() }))
        : undefined,
      ownPriceBreaks: line.ownBreaks,
      choice: line.choice,
      selected: line.selected,
    };
  });

// Replaces all lines of the current (unlocked) version. Optimistic lock on Quote.lockVersion:
// pass the lockVersion the page loaded; a stale one means someone else saved first.
const saveDraftLines = async (
  actor: StaffActor,
  quoteId: string,
  lockVersion: number,
  input: DraftLineInput[],
  quoteDiscountPct: Money | null,
) => {
  requirePermission(actor, "quote.edit");
  const found = await db.quote.findFirst({
    where: { id: quoteId, shop: actor.shop },
    include: { currentVersion: { include: { lines: { where: { variantId: null } } } } },
  });
  if (!found) throw new NotFoundError();
  const currency = found.currencyCode;
  const badChoices = choiceError(input.map((line) => line.choice ?? null));
  if (badChoices) throw new UserError(`quote.errors.${badChoices}`);

  // M10.2: a custom line sent without a cost (by staff who can't see costs) keeps its saved cost.
  const savedCosts = new Map((found.currentVersion?.lines ?? []).map((line) => [line.titleSnapshot, line.unitCost]));
  const withCosts = input.map((line): DraftLineInput =>
    "custom" in line && line.custom.cost === undefined
      ? { ...line, custom: { ...line.custom, cost: savedCosts.get(line.custom.title) ?? null } }
      : line,
  );

  // Shopify first, outside the transaction, so a slow API call doesn't hold database locks.
  const { lines, totals: quoteTotals } = await priceLines(
    actor.admin,
    actor.shop,
    found.companyLocationId,
    currency,
    withCosts,
    quoteDiscountPct,
  );
  logger.info({
    quoteId,
    lines: lines.length,
    total: quoteTotals.total.toString(),
    problems: lines.filter((line) => line.problems.length).length,
  }, "draft lines priced");

  return db.$transaction(async (tx) => {
    const quote = await tx.quote.findFirst({
      where: { id: quoteId, shop: actor.shop },
      include: { currentVersion: true },
    });
    if (!quote?.currentVersion) throw new NotFoundError();
    // A draft that was cancelled or expired keeps an unlocked version: closed is read-only too.
    if (quote.status !== "DRAFT" || quote.currentVersion.lockedAt) throw new ConflictError("quote.errors.versionLocked");

    const bumped = await tx.quote.updateMany({
      where: { id: quoteId, shop: actor.shop, lockVersion },
      data: { lockVersion: { increment: 1 } },
    });
    if (bumped.count !== 1) throw new ConflictError("quote.errors.changedByOther");

    const version = quote.currentVersion;
    await tx.quoteLine.deleteMany({ where: { versionId: version.id } });
    await tx.quoteLine.createMany({ data: lineRows(version.id, lines, currency) });
    await tx.quoteVersion.update({
      where: { id: version.id },
      data: {
        quoteDiscountPct,
        listTotal: quoteTotals.listTotal,
        subtotal: quoteTotals.subtotal,
        discountTotal: quoteTotals.discountTotal,
        total: quoteTotals.total,
      },
    });
    await audit(tx, actor, quoteId, "quote.lines_saved", {
      version: version.versionNumber,
      lines: lines.length,
      total: quoteTotals.total.toString(),
    });
  });
};

const breaksKey = (breaks: PriceBreak[]) =>
  breaks
    .map((priceBreak) => `${priceBreak.minimumQuantity}:${priceBreak.price.toString()}`)
    .sort()
    .join("|");

// Shopify's quantity breaks changed since the line was saved (only when they set its price: no own
// breaks, no override).
const catalogBreaksChanged = (line: QuoteLine, price: VariantPrice) =>
  !line.ownPriceBreaks &&
  line.overridePrice === null &&
  breaksKey(storedBreaks(line.priceBreaks)) !==
    breaksKey(price.priceBreaks.map((priceBreak) => ({ ...priceBreak, price: D(priceBreak.price) })));

// Before submit (and send, M2.6): re-check the current draft against Shopify. If catalog prices
// moved, the lines are re-saved and the user must review them (quote.errors.pricesChanged).
// If only line problems changed (product archived, stock), the lines are re-saved silently.
const refreshPrices = async (actor: StaffActor, quoteId: string) => {
  const quote = await db.quote.findFirst({
    where: { id: quoteId, shop: actor.shop },
    include: { currentVersion: { include: { lines: { orderBy: { position: "asc" } } } } },
  });
  if (!quote?.currentVersion) throw new NotFoundError();
  const version = quote.currentVersion;
  if (version.lines.length === 0) return;

  const variantIds = [...new Set(version.lines.flatMap((line) => (line.variantId ? [line.variantId] : [])))];
  const prices = await getVariantPrices(actor.admin, variantIds, quote.companyLocationId);
  let pricesChanged = false;
  let problemsChanged = false;
  for (const line of version.lines) {
    if (!line.variantId) continue; // custom lines have no catalog price to drift
    const price = prices.get(line.variantId);
    if (!price || !D(price.price).eq(line.catalogPrice) || catalogBreaksChanged(line, price)) pricesChanged = true;
    else if (
      JSON.stringify(line.problems ?? []) !==
      JSON.stringify(lineProblems(price, line.quantity, quote.currencyCode))
    ) {
      problemsChanged = true;
    }
  }
  if (!pricesChanged && !problemsChanged) return;

  logger.info({ quoteId, pricesChanged, problemsChanged }, "draft refreshed before submit");
  await saveDraftLines(
    actor,
    quoteId,
    quote.lockVersion,
    version.lines.map(toLineInput),
    version.quoteDiscountPct,
  );
  if (pricesChanged) throw new UserError("quote.errors.pricesChanged");
};

// APPROVED / SENT / DECLINED / EXPIRED → a new DRAFT version with a copy of the lines.
// The old version and its approval stay locked forever (scenario 2).
// `repriced` (M13.3): the new version's lines instead of a copy, priced for the quote as it was at `lockVersion`.
const reviseQuote = async (actor: StaffActor, quoteId: string, repriced?: PricedLines & { lockVersion: number }) => {
  requirePermission(actor, "quote.edit");
  return db.$transaction(async (tx) => {
    const quote = await tx.quote.findFirst({
      where: { id: quoteId, shop: actor.shop },
      include: { currentVersion: { include: { lines: { orderBy: { position: "asc" } } } } },
    });
    const old = quote?.currentVersion;
    if (!quote || !old) throw new NotFoundError();
    await transition(tx, actor.shop, quoteId, "revise", "DRAFT");
    if (repriced) {
      // Read under the row lock: another version, or another request from the buyer, came in between.
      const { lockVersion } = await tx.quote.findFirstOrThrow({
        where: { id: quoteId, shop: actor.shop },
        select: { lockVersion: true },
      });
      if (lockVersion !== repriced.lockVersion) throw new ConflictError("quote.errors.changedByOther");
    }
    // Past its expiry: a new one, as for a new quote, or the hourly job would expire it again.
    const now = new Date();
    const shop = quote.expiresAt && quote.expiresAt <= now ? await tx.shop.findUniqueOrThrow({ where: { id: actor.shop } }) : null;

    const { listTotal, subtotal, discountTotal, total } = repriced?.totals ?? old;
    const next = await tx.quoteVersion.create({
      data: {
        quoteId,
        versionNumber: old.versionNumber + 1,
        createdByUserId: actor.userId,
        quoteDiscountPct: old.quoteDiscountPct,
        listTotal,
        subtotal,
        discountTotal,
        total,
        note: old.note,
        internalNote: old.internalNote,
        lines: {
          create: (repriced ? [] : old.lines).map((line) => ({
            position: line.position,
            variantId: line.variantId,
            productId: line.productId,
            sku: line.sku,
            titleSnapshot: line.titleSnapshot,
            quantity: line.quantity,
            catalogPrice: line.catalogPrice,
            overridePrice: line.overridePrice,
            unitCost: line.unitCost,
            discountPct: line.discountPct,
            lineTotal: line.lineTotal,
            problems: line.problems ?? undefined,
            priceBreaks: line.priceBreaks ?? undefined,
            ownPriceBreaks: line.ownPriceBreaks,
            // M12.4: the buyer's last choice carries over until staff save the lines.
            choice: line.choice,
            selected: line.selected,
          })),
        },
      },
    });
    if (repriced) await tx.quoteLine.createMany({ data: lineRows(next.id, repriced.lines, quote.currencyCode) });
    await tx.quote.update({
      where: { id: quoteId },
      data: {
        currentVersionId: next.id,
        lockVersion: { increment: 1 },
        ...(shop && { expiresAt: addDaysEndOfDay(now, shop.defaultExpiryDays, shop.timezone) }),
      },
    });
    // The new version answers what the buyer asked for.
    await clearAttention(tx, actor.shop, quoteId, BUYER_REQUESTS);
    await audit(tx, actor, quoteId, "quote.revised", { from: old.versionNumber, to: next.versionNumber });
    return next;
  });
};

// M13.3: "Revise with these quantities": a new DRAFT version with the quantities the buyer asked for, at today's
// prices. Priced before anything is saved: if Shopify fails, the quote is still SENT and the request still there.
// lockVersion: as the page loaded it, so the numbers used are the ones the rep saw.
const reviseWithQuantities = async (actor: StaffActor, quoteId: string, lockVersion: number) => {
  requirePermission(actor, "quote.edit");
  const quote = await db.quote.findFirst({
    where: { id: quoteId, shop: actor.shop },
    include: { currentVersion: { include: { lines: { orderBy: { position: "asc" } } } } },
  });
  const version = quote?.currentVersion;
  if (!quote || !version) throw new NotFoundError();
  const item = attentionItems(quote.attention).find((existing) => existing.code === "QUANTITIES_REQUESTED");
  const wanted = item?.data as QuantityRequest | undefined; // written only by requestQuantities
  if (!wanted || wanted.versionId !== version.id) throw new ConflictError("attention.errors.gone");

  const quantities = new Map(wanted.lines.map((line) => [line.id, line.quantity]));
  const priced = await priceLines(
    actor.admin,
    actor.shop,
    quote.companyLocationId,
    quote.currencyCode,
    version.lines.map((line) => ({ ...toLineInput(line), quantity: quantities.get(line.id) ?? line.quantity })),
    version.quoteDiscountPct,
  );
  const next = await reviseQuote(actor, quoteId, { ...priced, lockVersion });
  logger.info(
    { shop: actor.shop, quoteId, version: next.versionNumber, changed: wanted.lines.length, total: next.total.toString() },
    "quote revised with the buyer's quantities",
  );
  return next;
};

// Any quote → a new DRAFT quote with the current version's lines, re-priced at today's catalog prices: for the
// same company location, or for another one (M13.4) with its own contact, currency, prices and payment terms.
// Left out: lines whose product was deleted (`dropped` counts them) and, in another currency, special prices
// and custom lines (`pricesLost`). The PO number, notes and messages are the first buyer's: never copied.
const duplicateQuote = async (actor: StaffActor, sourceId: string, locationId?: string) => {
  requirePermission(actor, "quote.create");
  const source = await db.quote.findFirst({
    where: { id: sourceId, shop: actor.shop },
    include: { currentVersion: { include: { lines: { orderBy: { position: "asc" } } } } },
  });
  if (!source?.currentVersion) throw new NotFoundError();
  const from = source.currentVersion;

  // Shopify first, outside the transaction: today's contact, currency and prices.
  const fields = await quoteFields(actor, locationId ?? source.companyLocationId);
  const sameLocation = fields.companyLocationId === source.companyLocationId;
  const sameCurrency = fields.currencyCode === source.currencyCode;
  const input = copyLines(from.lines, sameCurrency);
  const { lines, totals: quoteTotals } = await priceLines(
    actor.admin,
    actor.shop,
    fields.companyLocationId,
    fields.currencyCode,
    input,
    from.quoteDiscountPct,
    { skipMissing: true },
  );
  const dropped = input.length - lines.length;
  const pricesLost =
    !sameCurrency && from.lines.some((line) => line.variantId === null || line.overridePrice !== null || line.ownPriceBreaks);

  return db.$transaction(async (tx) => {
    // M10.4: same deal again, so the source's payment terms and deposit. Another location keeps its own.
    const terms = sameLocation && {
      paymentTermsTemplateId: source.paymentTermsTemplateId,
      paymentTermsName: source.paymentTermsName,
      depositPct: source.depositPct,
    };
    const { quote, version } = await insertQuote(tx, actor.shop, { ...fields, ...terms }, actor.userId);
    await tx.quoteLine.createMany({ data: lineRows(version.id, lines, fields.currencyCode) });
    await tx.quoteVersion.update({
      where: { id: version.id },
      data: {
        quoteDiscountPct: from.quoteDiscountPct,
        listTotal: quoteTotals.listTotal,
        subtotal: quoteTotals.subtotal,
        discountTotal: quoteTotals.discountTotal,
        total: quoteTotals.total,
      },
    });
    await audit(tx, actor, quote.id, "quote.created", { number: quote.number, duplicatedFrom: source.number });
    await audit(tx, actor, source.id, "quote.duplicated", { to: quote.number });
    logger.info(
      { shop: actor.shop, sourceId, quoteId: quote.id, lines: lines.length, dropped, pricesLost, sameLocation },
      "quote duplicated",
    );
    return { id: quote.id, dropped, pricesLost };
  });
};

// A line as the pages show it.
type LineView = {
  quantity: number;
  unitPrice: string;
  discountPct: string | null; // null = none, also for 0 %
  choice: string | null; // M12.4
  priceBreaks: string; // M12.3, "" = none
  lineTotal: string;
};
type LineDiff = {
  title: string;
  change: "added" | "removed" | "changed";
  before?: LineView;
  after?: LineView;
};
type DiffLine = {
  variantId: string | null;
  titleSnapshot: string;
  quantity: number;
  catalogPrice: Money;
  overridePrice: Money | null;
  discountPct: Money | null;
  lineTotal: Money;
  priceBreaks?: unknown;
  choice?: string | null;
};

// What changed from version `before` to `after`, per line (pure). Compared as shown: `money` formats for the
// page, so a difference too small to see isn't a change. No costs: the buyer gets this too (M13.2).
const diffVersions = (
  before: { lines: DiffLine[] },
  after: { lines: DiffLine[] },
  money: (value: Money) => string,
): LineDiff[] => {
  const entry = (line: DiffLine) => {
    const view: LineView = {
      quantity: line.quantity,
      unitPrice: money(quotedUnitPrice(line)),
      discountPct: line.discountPct && !line.discountPct.isZero() ? line.discountPct.toString() : null,
      choice: line.choice ?? null,
      priceBreaks: breaksLabel(line.priceBreaks, money),
      lineTotal: money(line.lineTotal),
    };
    return { key: lineKey(line.variantId, line.titleSnapshot), title: line.titleSnapshot, view, text: JSON.stringify(view) };
  };
  // Old lines not paired yet, per key: one variant can be on several lines (alternatives, M12.4).
  const old = new Map<string, ReturnType<typeof entry>[]>();
  for (const line of before.lines.map(entry)) old.set(line.key, [...(old.get(line.key) ?? []), line]);

  // Identical lines first, so an unchanged one is never paired with its changed neighbour; the rest in order.
  const unpaired: ReturnType<typeof entry>[] = [];
  for (const line of after.lines.map(entry)) {
    const candidates = old.get(line.key) ?? [];
    const same = candidates.findIndex((candidate) => candidate.text === line.text);
    if (same === -1) unpaired.push(line);
    else candidates.splice(same, 1);
  }
  const addedOrChanged = unpaired.map((line): LineDiff => {
    const previous = old.get(line.key)?.shift();
    return previous
      ? { title: line.title, change: "changed", before: previous.view, after: line.view }
      : { title: line.title, change: "added", after: line.view };
  });
  const removed = [...old.values()].flat().map((line): LineDiff => ({ title: line.title, change: "removed", before: line.view }));
  return [...removed, ...addedOrChanged];
};

export {
  copyLines,
  diffVersions,
  duplicateQuote,
  lineProblems,
  lineRows,
  priceLines,
  refreshPrices,
  reviseQuote,
  reviseWithQuantities,
  saveDraftLines,
  toLineInput,
};
export type { DraftLineInput, LineDiff };
