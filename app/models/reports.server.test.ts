import { afterAll, beforeAll, expect, test } from "vitest";
import db from "../db.server";
import { D } from "../lib/money";
import { testQuote, testShop } from "../test/factories";
import { redactShop } from "./privacy.server";
import { quoteReport, reportCurrencies } from "./reports.server";

let SHOP: string;
const day = (iso: string) => new Date(`${iso}T12:00:00Z`);

// A quote with a current version of the given totals, sent (and maybe ordered) on those days.
const quote = async (opts: {
  status: string;
  total: number;
  list: number;
  sentOn?: string;
  orderedOn?: string;
  rep?: bigint;
  company?: string;
  currency?: string;
  declineReason?: string;
}) => {
  const created = await testQuote(SHOP, {
    overrides: {
      status: opts.status,
      assignedToUserId: opts.rep ?? null,
      companyId: opts.company ?? "gid://shopify/Company/1",
      currencyCode: opts.currency ?? "USD",
      declineReason: opts.declineReason ?? null,
    },
  });
  await db.quoteVersion.update({
    where: { id: created.currentVersionId ?? "" },
    data: { total: D(opts.total), listTotal: D(opts.list), discountTotal: D(opts.list - opts.total) },
  });
  const events = [
    ...(opts.sentOn ? [{ action: "quote.sent", createdAt: day(opts.sentOn) }] : []),
    ...(opts.orderedOn ? [{ action: "quote.ordered", createdAt: day(opts.orderedOn) }] : []),
  ];
  await db.auditEvent.createMany({
    data: events.map((event) => ({ ...event, shop: SHOP, quoteId: created.id, actorType: "STAFF", actorId: "1" })),
  });
  return created;
};

beforeAll(async () => {
  SHOP = (await testShop()).id;
  // In range (2026-03-01 … 2026-04-30):
  await quote({ status: "ORDERED", total: 900, list: 1000, sentOn: "2026-03-02", orderedOn: "2026-03-06", rep: 7n }); // 4 days
  await quote({ status: "ORDERED", total: 450, list: 500, sentOn: "2026-04-10", orderedOn: "2026-04-20", rep: 7n, company: "gid://shopify/Company/2" }); // 10 days
  await quote({ status: "SENT", total: 200, list: 200, sentOn: "2026-04-15", rep: 8n });
  await quote({ status: "EXPIRED", total: 100, list: 100, sentOn: "2026-03-20" }); // unassigned
  // Not counted: sent before the range, another currency, never sent, ordered without a send.
  await quote({ status: "ORDERED", total: 5000, list: 5000, sentOn: "2026-02-27", orderedOn: "2026-03-03", rep: 7n });
  await quote({ status: "ORDERED", total: 5000, list: 5000, sentOn: "2026-03-05", orderedOn: "2026-03-07", currency: "CAD" });
  await quote({ status: "DRAFT", total: 5000, list: 5000 });
  await quote({ status: "ORDERED", total: 5000, list: 5000, orderedOn: "2026-03-10" });
});

afterAll(async () => {
  await redactShop(SHOP);
  await db.$disconnect();
});

test("M10.9: win rate, totals, discount and days to order, overall and per rep, company and month", async () => {
  const report = await quoteReport(SHOP, { from: day("2026-03-01"), to: day("2026-04-30"), currency: "USD", timezone: "UTC" });

  // 4 sent, 2 won; quoted 900 + 450 + 200 + 100; discount (100 + 50) ÷ 1800 = 8.3 %; median of 4 and 10 days.
  expect(report.total).toMatchObject({ sent: 4, won: 2, winRatePct: 50, medianDaysToOrder: 7 });
  expect(report.total.quoted.toString()).toBe("1650");
  expect(report.total.wonTotal.toString()).toBe("1350");
  expect(report.total.discountPct.toString()).toBe("8.3");

  expect(report.byRep.map((row) => [row.key, row.sent, row.won])).toEqual([
    ["7", 2, 2],
    ["8", 1, 0],
    [null, 1, 0],
  ]);
  expect(report.byCompany.map((row) => [row.key, row.sent])).toEqual([
    ["gid://shopify/Company/1", 3],
    ["gid://shopify/Company/2", 1],
  ]);
  expect(report.byMonth.map((row) => [row.key, row.sent, row.won, row.medianDaysToOrder])).toEqual([
    ["2026-03", 2, 1, 4],
    ["2026-04", 2, 1, 10],
  ]);
});

test("an empty range or another shop is all zeros", async () => {
  const empty = await quoteReport(SHOP, { from: day("2020-01-01"), to: day("2020-02-01"), currency: "USD", timezone: "UTC" });
  expect(empty.total).toMatchObject({ sent: 0, won: 0, winRatePct: null, medianDaysToOrder: null });
  expect(empty.byRep).toEqual([]);
  const other = (await testShop()).id;
  const report = await quoteReport(other, { from: day("2026-03-01"), to: day("2026-04-30"), currency: "USD", timezone: "UTC" });
  expect(report.total.sent).toBe(0);
  await redactShop(other);
  expect(await reportCurrencies(SHOP)).toEqual(["CAD", "USD"]);
});

test("months are shop-local: a send on Mar 1 02:00 UTC is February in New York", async () => {
  const shop = (await testShop()).id;
  const late = await testQuote(shop, { overrides: { status: "SENT" } });
  await db.auditEvent.create({
    data: { shop, quoteId: late.id, actorType: "STAFF", action: "quote.sent", createdAt: new Date("2026-03-01T02:00:00Z") },
  });
  const range = { from: new Date("2026-02-01T05:00:00Z"), to: new Date("2026-04-01T04:00:00Z"), currency: "USD" };
  const newYork = await quoteReport(shop, { ...range, timezone: "America/New_York" });
  expect(newYork.byMonth.map((row) => row.key)).toEqual(["2026-02"]);
  const utc = await quoteReport(shop, { ...range, timezone: "UTC" });
  expect(utc.byMonth.map((row) => row.key)).toEqual(["2026-03"]);
  await redactShop(shop);
});

test("M12.1: declined quotes by reason; no reason = NONE; a revised quote isn't counted", async () => {
  // EUR so the other tests' numbers stay as they are.
  await quote({ status: "DECLINED", total: 300, list: 300, sentOn: "2026-03-03", currency: "EUR", declineReason: "PRICE" });
  await quote({ status: "DECLINED", total: 200, list: 200, sentOn: "2026-03-04", currency: "EUR" });
  await quote({ status: "DRAFT", total: 900, list: 900, sentOn: "2026-03-05", currency: "EUR", declineReason: "LEAD_TIME" });
  const report = await quoteReport(SHOP, { from: day("2026-03-01"), to: day("2026-04-30"), currency: "EUR", timezone: "UTC" });

  // Same count, so sort by code: the SQL order of ties isn't fixed.
  const rows = report.byReason.map((row) => [row.key, row.sent, row.quoted.toString()]).sort();
  expect(rows).toEqual([
    ["NONE", 1, "200"],
    ["PRICE", 1, "300"],
  ]);
  expect(report.total.sent).toBe(3);
});
