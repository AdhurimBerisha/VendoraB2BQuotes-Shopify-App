import type { HeadersFunction, LoaderFunctionArgs } from "react-router";
import { Form, useLoaderData } from "react-router";
import { z } from "zod";
import { useTranslation } from "react-i18next";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { withUserErrors } from "../lib/action.server";
import { addDaysEndOfDay, endOfLocalDay, localDateString, zonedToUtc } from "../lib/dates";
import { formatMoney } from "../lib/money";
import { getActor } from "../models/actor.server";
import { requirePermission } from "../models/permissions";
import { type ReportRow, quoteReport, reportCurrencies } from "../models/reports.server";
import { getShop, orB2bLost } from "../models/shop.server";
import { listStaff } from "../models/staff.server";
import { companyNames } from "../shopify/companies.server";

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const paramsSchema = z.object({
  from: z.string().regex(DATE).optional().catch(undefined),
  to: z.string().regex(DATE).optional().catch(undefined),
  currency: z.string().regex(/^[A-Z]{3}$/).optional().catch(undefined),
});
// ponytail: top 50 companies by quotes sent (one company-name lookup); paging if merchants ask.
const TOP_COMPANIES = 50;
// "2026-03" → "Mar 2026" in the admin's language.
const monthLabel = (key: string, locale: string) =>
  new Date(`${key}-15T12:00:00Z`).toLocaleDateString(locale, { month: "short", year: "numeric", timeZone: "UTC" });
const DEFAULT_DAYS = 90;

// M10.9: quote results for a period, every rep's numbers, so managers and owners only (like the
// full CSV export).
export const loader = withUserErrors(async ({ request }: LoaderFunctionArgs) => {
  const actor = await getActor(request);
  requirePermission(actor, "export.all");
  const shop = await getShop(actor.shop);
  const timezone = shop?.timezone ?? "UTC";
  const params = paramsSchema.parse(Object.fromEntries(new URL(request.url).searchParams));
  const now = new Date();

  // Shop-local days: from 00:00 of `from` to the end of `to`.
  let to = params.to ?? localDateString(now, timezone);
  let from = params.from ?? localDateString(addDaysEndOfDay(now, 1 - DEFAULT_DAYS, timezone), timezone);
  if (from > to) [from, to] = [to, from];
  const [fromYear, fromMonth, fromDay] = from.split("-").map(Number);
  const start = zonedToUtc(fromYear, fromMonth, fromDay, 0, 0, 0, 0, timezone);
  const endOfTo = endOfLocalDay(to, timezone);
  if (!endOfTo || Number.isNaN(start.getTime())) throw new Response("Bad date", { status: 400 });

  const currencies = await reportCurrencies(actor.shop);
  const shopCurrency = shop?.currencyCode ?? "USD";
  const currency = params.currency && currencies.includes(params.currency) ? params.currency : shopCurrency;
  const [report, staff] = await Promise.all([
    quoteReport(actor.shop, { from: start, to: new Date(endOfTo.getTime() + 1), currency, timezone }),
    listStaff(actor.shop),
  ]);

  const companies = report.byCompany.slice(0, TOP_COMPANIES);
  const names = await orB2bLost(actor.shop, new Map<string, string>(), () =>
    companyNames(actor.admin, actor.shop, companies.flatMap((row) => (row.key ? [row.key] : []))),
  );
  const staffNames = new Map(staff.map((member) => [member.shopifyUserId.toString(), member.displayName]));
  const view = (row: ReportRow, label: string) => ({
    label,
    sent: row.sent,
    won: row.won,
    winRatePct: row.winRatePct,
    quoted: formatMoney(row.quoted, currency, actor.locale),
    wonTotal: formatMoney(row.wonTotal, currency, actor.locale),
    discountPct: row.discountPct.toString(),
    medianDays: row.medianDaysToOrder,
  });

  return {
    filters: { from, to, currency, currencies: currencies.includes(shopCurrency) ? currencies : [shopCurrency, ...currencies] },
    total: view(report.total, ""),
    byMonth: report.byMonth.map((row) => view(row, monthLabel(row.key ?? "", actor.locale))),
    byRep: report.byRep.map((row) => view(row, row.key === null ? "" : (staffNames.get(row.key) ?? row.key))),
    byCompany: companies.map((row) => view(row, names.get(row.key ?? "") ?? "")),
    moreCompanies: Math.max(0, report.byCompany.length - TOP_COMPANIES),
    byReason: report.byReason.map((row) => ({ reason: row.key ?? "NONE", count: row.sent, quoted: formatMoney(row.quoted, currency, actor.locale) })),
  };
});

type RowView = ReturnType<typeof useLoaderData<typeof loader>>["total"];

export default function Reports() {
  const { filters, total, byMonth, byRep, byCompany, moreCompanies, byReason } = useLoaderData<typeof loader>();
  const { t } = useTranslation();

  const metric = (label: string, value: string | number) => (
    <s-box padding="base" border="base" borderRadius="base">
      <s-stack direction="block" gap="small-200">
        <s-text color="subdued">{label}</s-text>
        <s-heading>{value}</s-heading>
      </s-stack>
    </s-box>
  );
  const none = t("reports.none");

  return (
    <s-page heading={t("reports.title")}>
      <s-section>
        <Form method="get">
          <s-grid gridTemplateColumns="1fr 1fr 1fr auto" gap="base" alignItems="end">
            <s-date-field label={t("reports.from")} name="from" value={filters.from} required></s-date-field>
            <s-date-field label={t("reports.to")} name="to" value={filters.to} required></s-date-field>
            <s-select label={t("reports.currency")} name="currency" value={filters.currency}>
              {filters.currencies.map((code) => (
                // defaultSelected too: on a server-rendered page the select showed its first option.
                <s-option key={code} value={code} defaultSelected={code === filters.currency}>
                  {code}
                </s-option>
              ))}
            </s-select>
            <s-button type="submit">{t("reports.apply")}</s-button>
          </s-grid>
        </Form>
        <s-paragraph color="subdued">{t("reports.explain")}</s-paragraph>
      </s-section>

      {total.sent === 0 ? (
        <s-section>
          <s-paragraph>{t("reports.empty")}</s-paragraph>
        </s-section>
      ) : (
        <>
          <s-section>
            <s-grid gridTemplateColumns="repeat(3, 1fr)" gap="base">
              {metric(t("reports.columns.sent"), total.sent)}
              {metric(
                t("reports.columns.won"),
                total.winRatePct === null ? total.won : t("reports.wonWithRate", { count: total.won, rate: total.winRatePct }),
              )}
              {metric(t("reports.columns.quoted"), total.quoted)}
              {metric(t("reports.columns.wonTotal"), total.wonTotal)}
              {metric(t("reports.columns.discount"), `${total.discountPct} %`)}
              {metric(t("reports.columns.medianDays"), total.medianDays === null ? none : t("reports.days", { count: total.medianDays }))}
            </s-grid>
          </s-section>
          <ReportTable heading={t("reports.byMonth")} first={t("reports.columns.month")} rows={byMonth} />
          <ReportTable heading={t("reports.byRep")} first={t("reports.columns.rep")} rows={byRep} emptyLabel={t("reports.unassigned")} />
          <ReportTable heading={t("reports.byCompany")} first={t("reports.columns.company")} rows={byCompany} />
          {moreCompanies > 0 && (
            <s-paragraph color="subdued">{t("reports.moreCompanies", { count: moreCompanies })}</s-paragraph>
          )}
          {byReason.length > 0 && (
            <s-section heading={t("reports.byReason")} padding="none">
              <s-table>
                <s-table-header-row>
                  <s-table-header listSlot="primary">{t("reports.columns.reason")}</s-table-header>
                  <s-table-header format="numeric">{t("reports.columns.declined")}</s-table-header>
                  <s-table-header format="currency">{t("reports.columns.quoted")}</s-table-header>
                </s-table-header-row>
                <s-table-body>
                  {byReason.map((row) => (
                    <s-table-row key={row.reason}>
                      <s-table-cell>{t(`quote.declineReasons.${row.reason}`)}</s-table-cell>
                      <s-table-cell>{row.count}</s-table-cell>
                      <s-table-cell>{row.quoted}</s-table-cell>
                    </s-table-row>
                  ))}
                </s-table-body>
              </s-table>
            </s-section>
          )}
        </>
      )}
    </s-page>
  );
}

const ReportTable = ({ heading, first, rows, emptyLabel = "" }: { heading: string; first: string; rows: RowView[]; emptyLabel?: string }) => {
  const { t } = useTranslation();
  const none = t("reports.none");
  return (
    <s-section heading={heading} padding="none">
      <s-table>
        <s-table-header-row>
          <s-table-header listSlot="primary">{first}</s-table-header>
          <s-table-header format="numeric">{t("reports.columns.sent")}</s-table-header>
          <s-table-header format="numeric">{t("reports.columns.won")}</s-table-header>
          <s-table-header format="numeric">{t("reports.columns.winRate")}</s-table-header>
          <s-table-header format="currency">{t("reports.columns.quoted")}</s-table-header>
          <s-table-header format="currency">{t("reports.columns.wonTotal")}</s-table-header>
          <s-table-header format="numeric">{t("reports.columns.discount")}</s-table-header>
          <s-table-header format="numeric">{t("reports.columns.medianDays")}</s-table-header>
        </s-table-header-row>
        <s-table-body>
          {rows.map((row, index) => (
            <s-table-row key={`${row.label}-${index}`}>
              <s-table-cell>{row.label || emptyLabel}</s-table-cell>
              <s-table-cell>{row.sent}</s-table-cell>
              <s-table-cell>{row.won}</s-table-cell>
              <s-table-cell>{row.winRatePct === null ? none : `${row.winRatePct} %`}</s-table-cell>
              <s-table-cell>{row.quoted}</s-table-cell>
              <s-table-cell>{row.wonTotal}</s-table-cell>
              <s-table-cell>{`${row.discountPct} %`}</s-table-cell>
              <s-table-cell>{row.medianDays === null ? none : row.medianDays}</s-table-cell>
            </s-table-row>
          ))}
        </s-table-body>
      </s-table>
    </s-section>
  );
};

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
