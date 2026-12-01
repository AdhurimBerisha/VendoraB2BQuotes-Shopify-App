import { z } from "zod";
import { D, type Money, formatMoney } from "../lib/money";

// Pure approval rules: which reasons (if any) make a submitted quote need a manager.

// Shop.approvalRules. Totals are limited per currency so no exchange rates are needed
// (Snowdevil buys in CAD from a USD shop). A currency without a limit always needs approval.
const approvalRulesSchema = z.object({
  maxDiscountPct: z.number().min(0).max(100).nullable(), // null = no discount limit
  minMarginPct: z.number().min(0).max(100).nullable(), // M10.2; null = no margin rule
  maxTotalByCurrency: z.record(z.string().regex(/^[A-Z]{3}$/), z.number().min(0)),
  alwaysRequire: z.boolean(),
  requireDifferentApprover: z.boolean(), // the requester can't approve their own quote
  // M11.1: over these an owner must also approve (second level). null / missing currency = no owner check.
  ownerMaxDiscountPct: z.number().min(0).max(100).nullable(),
  ownerMaxTotalByCurrency: z.record(z.string().regex(/^[A-Z]{3}$/), z.number().min(0)),
});
type ApprovalRules = z.infer<typeof approvalRulesSchema>;

const DEFAULT_RULES: ApprovalRules = {
  maxDiscountPct: 15,
  minMarginPct: null,
  maxTotalByCurrency: {},
  alwaysRequire: false,
  requireDifferentApprover: true,
  ownerMaxDiscountPct: null,
  ownerMaxTotalByCurrency: {},
};

// Missing keys fall back to the defaults; invalid stored rules fall back entirely (and say so).
const parseRules = (json: unknown): ApprovalRules => {
  const parsed = approvalRulesSchema.partial().safeParse(json);
  if (!parsed.success) {
    console.warn("invalid approval rules, using defaults", { issues: parsed.error.issues.length });
    return DEFAULT_RULES;
  }
  return { ...DEFAULT_RULES, ...parsed.data };
};

type ApprovalReason = {
  code:
    | "ALWAYS"
    | "DISCOUNT_OVER"
    | "MARGIN_UNDER"
    | "TOTAL_OVER"
    | "NO_THRESHOLD_FOR_CURRENCY"
    | "OWNER_DISCOUNT_OVER" // M11.1: owner-level reasons
    | "OWNER_TOTAL_OVER";
  detail?: string;
};

// marginPct: the quote's margin (M10.2), null when unknown (no costs, or a quote in another currency
// than the shop's): the margin rule then doesn't apply. For a member with their own discount limit
// (M11.1), pass rules with maxDiscountPct replaced (rulesFor).
const approvalReasons = (
  totals: { effectiveDiscountPct: Money; total: Money },
  rules: ApprovalRules,
  currency: string,
  marginPct: Money | null = null,
): ApprovalReason[] => {
  const reasons: ApprovalReason[] = [];
  if (rules.alwaysRequire) reasons.push({ code: "ALWAYS" });
  if (rules.maxDiscountPct !== null && totals.effectiveDiscountPct.gt(rules.maxDiscountPct)) {
    reasons.push({
      code: "DISCOUNT_OVER",
      detail: `${totals.effectiveDiscountPct.toFixed(1)}% > ${rules.maxDiscountPct}%`,
    });
  }
  if (rules.minMarginPct !== null && marginPct !== null && marginPct.lt(rules.minMarginPct)) {
    // The limit only, not the margin itself: reasons are shown to staff who may not see costs.
    reasons.push({ code: "MARGIN_UNDER", detail: `${rules.minMarginPct}%` });
  }
  const maxTotal = rules.maxTotalByCurrency[currency];
  if (maxTotal === undefined) {
    reasons.push({ code: "NO_THRESHOLD_FOR_CURRENCY", detail: currency });
  } else if (totals.total.gt(maxTotal)) {
    // e.g. "$24,881.00 > $10,000.00": shown on the quote page and in the approval email.
    reasons.push({ code: "TOTAL_OVER", detail: `${formatMoney(totals.total, currency)} > ${formatMoney(D(maxTotal), currency)}` });
  }
  if (rules.ownerMaxDiscountPct !== null && totals.effectiveDiscountPct.gt(rules.ownerMaxDiscountPct)) {
    reasons.push({
      code: "OWNER_DISCOUNT_OVER",
      detail: `${totals.effectiveDiscountPct.toFixed(1)}% > ${rules.ownerMaxDiscountPct}%`,
    });
  }
  const ownerMaxTotal = rules.ownerMaxTotalByCurrency[currency];
  if (ownerMaxTotal !== undefined && totals.total.gt(ownerMaxTotal)) {
    reasons.push({
      code: "OWNER_TOTAL_OVER",
      detail: `${formatMoney(totals.total, currency)} > ${formatMoney(D(ownerMaxTotal), currency)}`,
    });
  }
  return reasons;
};

// M11.1: a member's own discount limit replaces the shop's (the owner level still applies).
const rulesFor = (rules: ApprovalRules, memberMaxDiscountPct: number | null): ApprovalRules =>
  memberMaxDiscountPct === null ? rules : { ...rules, maxDiscountPct: memberMaxDiscountPct };

const isOwnerReason = (reason: ApprovalReason) => reason.code.startsWith("OWNER_");

// M11.1: may this person decide the pending approval? Level 2 needs an owner; with
// requireDifferentApprover neither the requester nor the level-1 approver may decide it.
// Used by decide(), the quote page and the list's next action; quote.server's needsActionOf mirrors it.
type PendingApproval = { level: number; requestedBy: bigint | null; previousApprover: bigint | null };
type Approver = {
  userId: bigint | null;
  canApprove: boolean; // quote.approve
  canApproveOwner: boolean; // quote.approve.owner
  requireDifferentApprover: boolean;
};

const mayDecide = (pending: PendingApproval, viewer: Approver): "ok" | "forbidden" | "self" => {
  if (!(pending.level >= 2 ? viewer.canApproveOwner : viewer.canApprove)) return "forbidden";
  if (!viewer.requireDifferentApprover) return "ok";
  const involved = viewer.userId !== null && [pending.requestedBy, pending.previousApprover].includes(viewer.userId);
  return involved ? "self" : "ok";
};

// Empty fields mean "no limit"; currency rows with neither a currency nor an amount are skipped.
const optionalNumber = z.preprocess((value) => (value === "" ? null : value), z.coerce.number().nullable());
const rulesFormSchema = z.object({
  intent: z.literal("saveApprovalRules"),
  maxDiscountPct: optionalNumber,
  minMarginPct: optionalNumber.optional(), // a form without the field keeps no margin rule
  currency: z.array(z.string()),
  maxTotal: z.array(z.string()),
  alwaysRequire: z.literal("on").optional(),
  requireDifferentApprover: z.literal("on").optional(),
  ownerMaxDiscountPct: optionalNumber.optional(),
  ownerCurrency: z.array(z.string()),
  ownerMaxTotal: z.array(z.string()),
});

// Currency rows → { CAD: 5000 }; rows with neither a currency nor an amount are skipped.
const limitsByCurrency = (currencies: string[], amounts: string[]) => {
  const limits: Record<string, number> = {};
  currencies.forEach((currency, index) => {
    const code = currency.trim().toUpperCase();
    const amount = amounts[index]?.trim() ?? "";
    if (!code && !amount) return;
    limits[code] = amount === "" ? Number.NaN : Number(amount); // NaN fails validation
  });
  return limits;
};

// Settings form → rules. Validated again by approvalRulesSchema when saved.
const rulesFromForm = (form: FormData): ApprovalRules => {
  const input = rulesFormSchema.parse({
    ...Object.fromEntries(form),
    currency: form.getAll("currency"),
    maxTotal: form.getAll("maxTotal"),
    ownerCurrency: form.getAll("ownerCurrency"),
    ownerMaxTotal: form.getAll("ownerMaxTotal"),
  });
  return {
    maxDiscountPct: input.maxDiscountPct,
    minMarginPct: input.minMarginPct ?? null,
    maxTotalByCurrency: limitsByCurrency(input.currency, input.maxTotal),
    alwaysRequire: input.alwaysRequire === "on",
    requireDifferentApprover: input.requireDifferentApprover === "on",
    ownerMaxDiscountPct: input.ownerMaxDiscountPct ?? null,
    ownerMaxTotalByCurrency: limitsByCurrency(input.ownerCurrency, input.ownerMaxTotal),
  };
};

export { DEFAULT_RULES, approvalReasons, approvalRulesSchema, isOwnerReason, mayDecide, parseRules, rulesFor, rulesFromForm };
export type { ApprovalReason, ApprovalRules, Approver, PendingApproval };
