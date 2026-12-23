import { D, type Money, ZERO, roundMoney, roundMoneyDown, sum } from "../lib/money";

// Pure price math, no server imports, so pages can use it too (M2.8 live totals).

type QuantityRule = { minimum: number; maximum: number | null; increment: number };
type PriceBreak = { minimumQuantity: number; price: Money };
type PricedLine = {
  quantity: number;
  catalogPrice: Money;
  overridePrice?: Money | null;
  discountPct?: Money | null;
  priceBreaks?: PriceBreak[];
};

// Unit price before the line discount: best reached price break > override > catalog price.
// Callers pass only the breaks in effect (M12.3): staff's own, or Shopify's when there is no override.
const unitPrice = (line: PricedLine): Money => {
  let best: PriceBreak | undefined;
  for (const priceBreak of line.priceBreaks ?? []) {
    if (line.quantity < priceBreak.minimumQuantity) continue;
    if (!best || priceBreak.minimumQuantity > best.minimumQuantity) best = priceBreak;
  }
  return best?.price ?? line.overridePrice ?? line.catalogPrice;
};

// QuoteLine.priceBreaks (M12.3): written only by lineRows, prices as strings.
const storedBreaks = (json: unknown): PriceBreak[] =>
  Array.isArray(json)
    ? (json as { minimumQuantity: number; price: string }[]).map((priceBreak) => ({
        minimumQuantity: priceBreak.minimumQuantity,
        price: D(priceBreak.price),
      }))
    : [];

type StoredLine = { quantity: number; catalogPrice: Money; overridePrice: Money | null; priceBreaks?: unknown };

// A saved line as priced input again (its breaks are the ones in effect).
const storedPriced = (line: StoredLine & { discountPct?: Money | null }): PricedLine => ({
  ...line,
  priceBreaks: storedBreaks(line.priceBreaks),
});

// The unit price a saved line was quoted at (pages, PDF, draft order).
const quotedUnitPrice = (line: StoredLine): Money => unitPrice(storedPriced(line));

// "10+ $9.00 · 50+ $8.50"; "" without breaks.
const breaksLabel = (json: unknown, money: (value: Money) => string) =>
  storedBreaks(json)
    .map((priceBreak) => `${priceBreak.minimumQuantity}+ ${money(priceBreak.price)}`)
    .join(" · ");

// Line total after the line discount, computed the way the draft order is (B-33): Shopify gets the
// unit price rounded to the currency, and rounds a percentage discount on the line total down.
const lineTotal = (line: PricedLine, currency: string): Money => {
  const gross = roundMoney(unitPrice(line), currency).mul(line.quantity);
  const discount = line.discountPct ? roundMoneyDown(gross.mul(line.discountPct).div(100), currency) : ZERO;
  return gross.minus(discount);
};

// discountTotal / listTotal × 100, 4 decimals; 0 for an empty quote.
const discountPctOf = (listTotal: Money, discountTotal: Money): Money =>
  listTotal.isZero() ? ZERO : discountTotal.div(listTotal).mul(100).toDecimalPlaces(4);

type Totals = {
  listTotal: Money; // catalog price × quantity: the cost without any deal
  subtotal: Money; // after line prices and line discounts
  quoteDiscount: Money; // the quote-level discount amount
  total: Money; // subtotal − quoteDiscount (before tax and shipping)
  discountTotal: Money; // listTotal − total
  effectiveDiscountPct: Money; // discountTotal / listTotal × 100 (approval rules, M2.5)
};

// Rounded down like Shopify's percentage discount on the draft order (B-33).
const quoteDiscountOf = (subtotal: Money, quoteDiscountPct: Money | null | undefined, currency: string): Money =>
  quoteDiscountPct ? roundMoneyDown(subtotal.mul(quoteDiscountPct).div(100), currency) : ZERO;

// M12.4: the public page's total for the buyer's choice: chosen line totals minus the quote discount.
const chosenTotal = (lineTotals: Money[], quoteDiscountPct: Money | null, currency: string): Money => {
  const subtotal = sum(lineTotals);
  return subtotal.minus(quoteDiscountOf(subtotal, quoteDiscountPct, currency));
};

const totals = (
  lines: PricedLine[],
  quoteDiscountPct: Money | null | undefined,
  currency: string,
): Totals => {
  // Unit price rounded first, like lineTotal: a price with more decimals isn't a discount (or a markup).
  const listTotal = sum(lines.map((line) => roundMoney(line.catalogPrice, currency).mul(line.quantity)));
  const subtotal = sum(lines.map((line) => lineTotal(line, currency)));
  const quoteDiscount = quoteDiscountOf(subtotal, quoteDiscountPct, currency);
  const total = subtotal.minus(quoteDiscount);
  const discountTotal = listTotal.minus(total);
  const effectiveDiscountPct = discountPctOf(listTotal, discountTotal);
  return { listTotal, subtotal, quoteDiscount, total, discountTotal, effectiveDiscountPct };
};

// M10.2 margin. Lines without a cost don't count (unknown is not zero). The quote discount is
// spread over the lines in proportion to their totals.
type MarginLine = { lineTotal: Money; quantity: number; unitCost: Money | null };
type Margin = {
  revenue: Money; // over lines with a cost, after the quote discount
  cost: Money;
  marginPct: Money | null; // 1 decimal; null when no line has a cost or revenue is 0
  linesWithCost: number;
  lines: number;
};

const marginOf = (lines: MarginLine[], subtotal: Money, total: Money): Margin => {
  const share = subtotal.isZero() ? D(1) : total.div(subtotal);
  let revenue = ZERO;
  let cost = ZERO;
  let linesWithCost = 0;
  for (const line of lines) {
    if (line.unitCost === null) continue;
    revenue = revenue.plus(line.lineTotal.mul(share));
    cost = cost.plus(line.unitCost.mul(line.quantity));
    linesWithCost += 1;
  }
  const marginPct =
    linesWithCost === 0 || revenue.isZero() ? null : revenue.minus(cost).div(revenue).mul(100).toDecimalPlaces(1);
  return { revenue, cost, marginPct, linesWithCost, lines: lines.length };
};

// M12.4: null = required; OPTIONAL = the buyer may add it; A–E = alternatives, the buyer takes one per group.
const CHOICES = ["OPTIONAL", "A", "B", "C", "D", "E"] as const;
type Choice = (typeof CHOICES)[number];
const GROUPS: readonly string[] = CHOICES.slice(1);
const isGroup = (choice: string | null) => choice !== null && GROUPS.includes(choice);

// The default choice, per line in position order: required in, optional out, first of each group in.
const defaultSelection = (choices: (string | null)[]): boolean[] => {
  const seen = new Set<string>();
  return choices.map((choice) => {
    if (choice === null) return true;
    if (!isGroup(choice) || seen.has(choice)) return false;
    seen.add(choice);
    return true;
  });
};

// Every choice the buyer could make (selected per line): each optional line in or out × one line per group.
// Approvals check all of them (worstChoice), so their number is capped on save (MAX_SELECTIONS).
const MAX_SELECTIONS = 256;
const selectionCount = (choices: (string | null)[]) => {
  let count = 1;
  for (const choice of choices) if (choice === "OPTIONAL") count *= 2;
  for (const group of new Set(choices.filter(isGroup))) count *= choices.filter((choice) => choice === group).length;
  return count;
};
const selections = (choices: (string | null)[]): boolean[][] => {
  let result = [choices.map((choice) => choice === null)];
  const pick = (selection: boolean[], index: number) => selection.map((value, i) => value || i === index);
  choices.forEach((choice, index) => {
    if (choice === "OPTIONAL") result = result.flatMap((selection) => [selection, pick(selection, index)]);
  });
  for (const group of new Set(choices.filter(isGroup))) {
    const members = choices.flatMap((choice, index) => (choice === group ? [index] : []));
    result = result.flatMap((selection) => members.map((index) => pick(selection, index)));
  }
  return result;
};

// Staff's line types, checked on save: a group needs 2+ lines, not every line may be optional, and the
// buyer may have at most MAX_SELECTIONS possible choices.
const choiceError = (choices: (string | null)[]): "groupTooSmall" | "allOptional" | "tooManyChoices" | null => {
  const counts = new Map<string, number>();
  for (const choice of choices) if (isGroup(choice)) counts.set(choice!, (counts.get(choice!) ?? 0) + 1);
  if ([...counts.values()].some((count) => count < 2)) return "groupTooSmall";
  if (choices.length > 0 && choices.every((choice) => choice === "OPTIONAL")) return "allOptional";
  if (selectionCount(choices) > MAX_SELECTIONS) return "tooManyChoices";
  return null;
};

// M12.4: what the approval rules check on a quote with choices: the worst of every choice the buyer
// could make (highest discount %, highest total, lowest margin), so no pick escapes a rule.
type ChoiceLine = StoredLine & MarginLine & { discountPct: Money | null; choice: string | null };
const worstChoice = (lines: ChoiceLine[], quoteDiscountPct: Money | null, currency: string) => {
  let effectiveDiscountPct = ZERO;
  let total = ZERO;
  let marginPct: Money | null = null;
  for (const selection of selections(lines.map((line) => line.choice))) {
    const chosen = lines.filter((_, index) => selection[index]);
    const sums = totals(chosen.map(storedPriced), quoteDiscountPct, currency);
    if (sums.effectiveDiscountPct.gt(effectiveDiscountPct)) effectiveDiscountPct = sums.effectiveDiscountPct;
    if (sums.total.gt(total)) total = sums.total;
    const margin = marginOf(chosen, sums.subtotal, sums.total).marginPct;
    if (margin !== null && (marginPct === null || margin.lt(marginPct))) marginPct = margin;
  }
  return { effectiveDiscountPct, total, marginPct };
};

// M12.4: the buyer's picks → selected per line, or null when they don't fit the quote (an id that
// isn't optional or in a group, or not exactly one pick per group). Required lines are always in.
const buyerSelection = (lines: { id: string; choice: string | null }[], picked: string[]): boolean[] | null => {
  const ids = new Set(picked);
  if ([...ids].some((id) => !lines.some((line) => line.id === id && line.choice !== null))) return null;
  const groups = new Set(lines.flatMap((line) => (isGroup(line.choice) ? [line.choice] : [])));
  for (const group of groups) {
    if (lines.filter((line) => line.choice === group && ids.has(line.id)).length !== 1) return null;
  }
  return lines.map((line) => line.choice === null || ids.has(line.id));
};

type LineProblem =
  | "QTY_BELOW_MIN"
  | "QTY_ABOVE_MAX"
  | "QTY_NOT_INCREMENT"
  | "OUT_OF_STOCK"
  | "PRODUCT_NOT_ACTIVE"
  | "GIFT_CARD"
  | "CURRENCY_MISMATCH"
  | "PRODUCT_DELETED";

const quantityProblems = (quantity: number, rule: QuantityRule | null | undefined): LineProblem[] => {
  if (!rule) return [];
  const problems: LineProblem[] = [];
  // Below the minimum, steps don't matter yet: one clear problem is enough.
  if (quantity < rule.minimum) return ["QTY_BELOW_MIN"];
  if (rule.maximum !== null && quantity > rule.maximum) problems.push("QTY_ABOVE_MAX");
  if (rule.increment > 1 && (quantity - rule.minimum) % rule.increment !== 0) {
    problems.push("QTY_NOT_INCREMENT");
  }
  return problems;
};

// Problems that block sending; the rest (OUT_OF_STOCK) are warnings.
const BLOCKING: LineProblem[] = [
  "QTY_BELOW_MIN",
  "QTY_ABOVE_MAX",
  "QTY_NOT_INCREMENT",
  "PRODUCT_NOT_ACTIVE",
  "GIFT_CARD",
  "CURRENCY_MISMATCH",
  "PRODUCT_DELETED",
];

// Identifies a line across versions and draft orders: its variant, or custom:<title> (M9.2).
// The title is encoded so linesKey's ":" and "|" separators stay unambiguous.
const lineKey = (variantId: string | null, title: string) => variantId ?? `custom:${encodeURIComponent(title)}`;

// Order-independent fingerprint of line × quantity (draft order ↔ quote comparison).
const linesKey = (lines: { variantId: string | null; title: string; quantity: number }[]) =>
  lines
    .map((line) => `${lineKey(line.variantId, line.title)}:${line.quantity}`)
    .sort()
    .join("|");

export {
  BLOCKING,
  CHOICES,
  breaksLabel,
  buyerSelection,
  choiceError,
  chosenTotal,
  defaultSelection,
  discountPctOf,
  isGroup,
  lineKey,
  lineTotal,
  linesKey,
  marginOf,
  quantityProblems,
  quotedUnitPrice,
  selections,
  storedBreaks,
  storedPriced,
  totals,
  unitPrice,
  worstChoice,
};
export type { Choice, LineProblem, Margin, MarginLine, PriceBreak, PricedLine, QuantityRule, Totals };
