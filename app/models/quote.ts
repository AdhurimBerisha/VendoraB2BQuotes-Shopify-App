import type { LineDiff } from "./version.server";

// Shared with the browser (the quote list's status filter); server logic lives in quote.server.ts.
const QUOTE_STATUSES = [
  "DRAFT",
  "PENDING_APPROVAL",
  "APPROVED",
  "SENT",
  "ORDERED",
  "DECLINED",
  "EXPIRED",
  "CANCELLED",
] as const;
type QuoteStatus = (typeof QUOTE_STATUSES)[number];

// With staff: a new quote, or a sent one while its next version is being made.
const PREPARING: readonly string[] = ["DRAFT", "PENDING_APPROVAL", "APPROVED"] satisfies QuoteStatus[];

// M12.1: why the buyer declined (Quote.declineReason). The customer extension has the same codes.
const DECLINE_REASONS = ["PRICE", "LEAD_TIME", "WENT_ELSEWHERE", "NO_LONGER_NEEDED", "OTHER"] as const;
type DeclineReason = (typeof DECLINE_REASONS)[number];

type Translate = (key: string, values?: Record<string, string | number>) => string;

// M13.3: a line's name for the buyer, with its type, so one product on two lines can be told apart.
const lineName = (title: string, choice: string | null, t: Translate) => {
  if (choice === null) return title;
  return `${title} (${choice === "OPTIONAL" ? t("publicQuote.optional") : t("publicQuote.option", { group: choice })})`;
};

// Only the fields that differ, e.g. "quantity 1 → 20, discount 0 % → 8 %".
const changedFields = ({ before, after }: LineDiff, t: Translate, optionKey: string) => {
  if (!before || !after) return "";
  const lineType = (choice: string | null) => {
    if (choice === null) return t("quote.lines.required");
    return choice === "OPTIONAL" ? t("quote.lines.optional") : t(optionKey, { group: choice });
  };
  const noBreaks = t("quote.versions.noPriceBreaks");
  const parts: string[] = [];
  if (before.quantity !== after.quantity) parts.push(t("quote.versions.quantity", { before: before.quantity, after: after.quantity }));
  if (before.unitPrice !== after.unitPrice) parts.push(t("quote.versions.price", { before: before.unitPrice, after: after.unitPrice }));
  if (before.discountPct !== after.discountPct) {
    parts.push(t("quote.versions.discount", { before: before.discountPct ?? "0", after: after.discountPct ?? "0" }));
  }
  if (before.priceBreaks !== after.priceBreaks) {
    parts.push(t("quote.versions.priceBreaks", { before: before.priceBreaks || noBreaks, after: after.priceBreaks || noBreaks }));
  }
  if (before.choice !== after.choice) {
    parts.push(t("quote.versions.lineType", { before: lineType(before.choice), after: lineType(after.choice) }));
  }
  // Only the total differs (a version saved under older rounding rules).
  if (parts.length === 0) parts.push(t("quote.versions.lineTotal", { before: before.lineTotal, after: after.lineTotal }));
  return parts.join(", ");
};

// One entry of a version's changes, on the staff page and the buyer's page (M13.2).
// optionKey: what the page calls an alternative ("Alternative A" for staff, "Option A" for the buyer).
const changeText = (change: LineDiff, t: Translate, optionKey: "quote.lines.alternative" | "publicQuote.option") =>
  t(`quote.versions.${change.change}`, {
    title: change.title,
    beforeQty: change.before?.quantity ?? "",
    afterQty: change.after?.quantity ?? "",
    afterPrice: change.after?.unitPrice ?? "",
    changes: changedFields(change, t, optionKey),
  });

export { DECLINE_REASONS, PREPARING, QUOTE_STATUSES, changeText, lineName };
export type { DeclineReason, QuoteStatus };
