import { Prisma } from "@prisma/client";
import db from "../db.server";
import { D, type Money } from "../lib/money";
import { logger } from "../lib/logger.server";
import { discountPctOf } from "./pricing";

// M10.9: quote results for a date range. The cohort is the quotes first sent in the range (shop
// time); "won" = ORDERED now. One currency at a time: totals in different currencies don't add up.
// A quote ordered without ever being sent (merchant completed the draft order) isn't counted.

type ReportRow = {
  key: string | null; // rep user id, company id, "YYYY-MM" or decline reason ("NONE" = not given); null = unassigned rep
  sent: number;
  won: number;
  winRatePct: number | null; // won ÷ sent × 100, whole number
  quoted: Money; // Σ current version totals
  wonTotal: Money; // Σ totals of the won ones
  discountPct: Money; // Σ discount ÷ Σ list price × 100
  medianDaysToOrder: number | null; // first send → order, of the won ones
};
// byReason (M12.1): the quotes DECLINED now, by the buyer's reason.
type QuoteReport = { total: ReportRow; byRep: ReportRow[]; byCompany: ReportRow[]; byMonth: ReportRow[]; byReason: ReportRow[] };

type RawRow = {
  grouping: number; // GROUPING(rep, company, month, reason): bit set = that column rolled up
  rep: bigint | null;
  company: string | null;
  month: string | null;
  reason: string | null;
  sent: bigint;
  won: bigint;
  quoted: Prisma.Decimal | null;
  won_total: Prisma.Decimal | null;
  list_total: Prisma.Decimal | null;
  discount_total: Prisma.Decimal | null;
  median_days: number | null;
};

// GROUPING(rep, company, month, reason) per grouping set.
const SETS = { total: 0b1111, rep: 0b0111, company: 0b1011, month: 0b1101, reason: 0b1110 };

const toRow = (raw: RawRow, key: string | null): ReportRow => {
  const sent = Number(raw.sent);
  const won = Number(raw.won);
  return {
    key,
    sent,
    won,
    winRatePct: sent ? Math.round((won / sent) * 100) : null,
    quoted: D(raw.quoted ?? 0),
    wonTotal: D(raw.won_total ?? 0),
    discountPct: discountPctOf(D(raw.list_total ?? 0), D(raw.discount_total ?? 0)).toDecimalPlaces(1),
    medianDaysToOrder: raw.median_days === null ? null : Math.round(raw.median_days * 10) / 10,
  };
};

const EMPTY: RawRow = {
  grouping: SETS.total,
  rep: null,
  company: null,
  month: null,
  reason: null,
  sent: 0n,
  won: 0n,
  quoted: null,
  won_total: null,
  list_total: null,
  discount_total: null,
  median_days: null,
};

// One query, five grouping sets (all, by rep, by company, by month, by decline reason). `to` is exclusive.
// Measured 2026-11-29: 50 000 quotes / 465 000 audit events in one shop, a year with 25 000 sends:
// ~0.55 s. ponytail: AuditEvent has no (shop, action, createdAt) index; adding one took it to ~0.39 s,
// add it (migration) if shops that big show up.
const quoteReport = async (
  shop: string,
  range: { from: Date; to: Date; currency: string; timezone: string },
): Promise<QuoteReport> => {
  const started = Date.now();
  const rows = await db.$queryRaw<RawRow[]>`
    WITH sent AS (
      SELECT "quoteId", min("createdAt") AS sent_at FROM "AuditEvent"
      WHERE shop = ${shop} AND action = 'quote.sent' AND "quoteId" IS NOT NULL
      GROUP BY "quoteId"
      HAVING min("createdAt") >= ${range.from} AND min("createdAt") < ${range.to}
    ), ordered AS (
      SELECT "quoteId", min("createdAt") AS ordered_at FROM "AuditEvent"
      WHERE shop = ${shop} AND action = 'quote.ordered' AND "quoteId" IS NOT NULL
      GROUP BY "quoteId"
    ), base AS (
      SELECT q."assignedToUserId" AS rep, q."companyId" AS company,
        -- createdAt is UTC in a timestamp without time zone: mark it UTC first, then convert to shop time.
        to_char((s.sent_at AT TIME ZONE 'UTC') AT TIME ZONE ${range.timezone}, 'YYYY-MM') AS month,
        CASE WHEN q.status = 'DECLINED' THEN COALESCE(q."declineReason", 'NONE') END AS reason,
        q.status = 'ORDERED' AS won, v.total, v."listTotal", v."discountTotal",
        EXTRACT(EPOCH FROM o.ordered_at - s.sent_at) / 86400 AS days_to_order
      FROM sent s
      JOIN "Quote" q ON q.id = s."quoteId" AND q.shop = ${shop}
      JOIN "QuoteVersion" v ON v.id = q."currentVersionId"
      LEFT JOIN ordered o ON o."quoteId" = q.id
      WHERE q."currencyCode" = ${range.currency}
    )
    SELECT GROUPING(rep, company, month, reason)::int AS grouping, rep, company, month, reason,
      count(*) AS sent,
      count(*) FILTER (WHERE won) AS won,
      sum(total) AS quoted,
      sum(total) FILTER (WHERE won) AS won_total,
      sum("listTotal") AS list_total,
      sum("discountTotal") AS discount_total,
      (percentile_cont(0.5) WITHIN GROUP (ORDER BY days_to_order) FILTER (WHERE won))::float8 AS median_days
    FROM base
    GROUP BY GROUPING SETS ((), (rep), (company), (month), (reason))`;

  const of = (set: number) => rows.filter((row) => row.grouping === set);
  const bySent = (a: ReportRow, b: ReportRow) => b.sent - a.sent;
  const report = {
    total: toRow(of(SETS.total)[0] ?? EMPTY, null),
    byRep: of(SETS.rep).map((row) => toRow(row, row.rep?.toString() ?? null)).sort(bySent),
    byCompany: of(SETS.company).map((row) => toRow(row, row.company)).sort(bySent),
    byMonth: of(SETS.month).map((row) => toRow(row, row.month)).sort((a, b) => (a.key ?? "").localeCompare(b.key ?? "")),
    // The (reason) set also has a row for every quote not declined (reason null): left out.
    byReason: of(SETS.reason).flatMap((row) => (row.reason === null ? [] : [toRow(row, row.reason)])).sort(bySent),
  };
  logger.info({ shop, currency: range.currency, sent: report.total.sent, ms: Date.now() - started }, "quote report");
  return report;
};

// Currencies the shop has quotes in, for the report's currency picker.
const reportCurrencies = async (shop: string) =>
  (await db.quote.findMany({ where: { shop }, distinct: ["currencyCode"], select: { currencyCode: true } }))
    .map((quote) => quote.currencyCode)
    .sort();

export { quoteReport, reportCurrencies };
export type { QuoteReport, ReportRow };
