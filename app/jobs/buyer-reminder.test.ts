import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";
import db from "../db.server";
import { redactShop } from "../models/privacy.server";
import { fakeShopify } from "../test/fake-shopify";
import { testQuote, testShop } from "../test/factories";
import { queueBuyerReminders, runBuyerReminder } from "./buyer-reminder.server";
import { enqueue } from "./queue.server";

vi.mock("./queue.server", () => ({ enqueue: vi.fn(async () => "job-id"), getBoss: vi.fn(async () => ({})) }));
const enqueueMock = vi.mocked(enqueue);

const NOON = new Date("2026-12-10T12:00:00Z");
const EXPIRES = new Date("2026-12-12T23:59:59.999Z"); // 2 days left
const SENT = new Date("2026-12-01T10:00:00Z");
let SHOP: string;
let OFF: string;

beforeAll(async () => {
  process.env.APP_SIGNING_SECRET ??= "test-secret";
  SHOP = (await testShop({ timezone: "UTC", buyerReminderDays: 3 })).id;
  OFF = (await testShop({ timezone: "UTC" })).id;
});

beforeEach(() => enqueueMock.mockClear());

afterAll(async () => {
  await redactShop(SHOP);
  await redactShop(OFF);
  await db.$disconnect();
});

const event = (shop: string, quoteId: string, action: string, createdAt: Date) =>
  db.auditEvent.create({ data: { shop, quoteId, actorType: "SYSTEM", action, createdAt } });

const sentQuote = async (
  shopify: ReturnType<typeof fakeShopify>,
  { shop = SHOP, sentAt = SENT, ...overrides }: { shop?: string; sentAt?: Date } & NonNullable<Parameters<typeof testQuote>[1]>["overrides"] = {},
) => {
  shopify.drafts.push({
    id: `gid://shopify/DraftOrder/${shopify.drafts.length + 1}`,
    tags: [],
    companyId: "gid://shopify/Company/1",
    locationId: "gid://shopify/CompanyLocation/1",
    input: {},
    invoiceSentAt: null,
    updatedAt: SENT.toISOString(),
  } as (typeof shopify.drafts)[number]);
  const quote = await testQuote(shop, {
    overrides: { status: "SENT", syncStatus: "SYNCED", expiresAt: EXPIRES, draftOrderId: shopify.drafts.at(-1)!.id, ...overrides },
  });
  await event(shop, quote.id, "quote.sent", sentAt);
  return quote;
};

const run = (shopify: ReturnType<typeof fakeShopify>, quote: { shop: string; id: string }, now = NOON) =>
  runBuyerReminder({ shop: quote.shop, quoteId: quote.id }, async () => shopify.admin, now);
const queuedFor = (quoteId: string) =>
  enqueueMock.mock.calls.filter(([queue, data]) => queue === "buyer-reminder" && (data as { quoteId: string }).quoteId === quoteId).length;
const actions = async (quoteId: string) =>
  (await db.auditEvent.findMany({ where: { quoteId }, orderBy: { createdAt: "asc" } })).map((item) => item.action);

test("due: queued, one email with the date and link; a second run sends none; an extension earns one more", async () => {
  const shopify = fakeShopify();
  const graphql = vi.spyOn(shopify.admin, "graphql");
  const quote = await sentQuote(shopify);

  await queueBuyerReminders(NOON);
  expect(queuedFor(quote.id)).toBe(1);
  await run(shopify, quote);
  await run(shopify, quote);
  await queueBuyerReminders(NOON);

  expect(shopify.calls.invoice).toBe(1);
  expect(queuedFor(quote.id)).toBe(1);
  const send = graphql.mock.calls.find(([query]) => String(query).includes("VendoraInvoiceSend"));
  const { email } = (send?.[1] as { variables: { email: { to: string; subject: string; customMessage: string } } }).variables;
  expect(email.to).toBe("buyer@example.com");
  expect(email.subject).toMatch(/^Quote .*\d+ expires on Dec 12, 2026$/);
  expect(email.customMessage).toMatch(/valid until Dec 12, 2026[\s\S]*\/q\//);

  await db.quote.update({ where: { id: quote.id }, data: { expiresAt: new Date("2026-12-20T23:59:59.999Z") } });
  await run(shopify, quote);
  expect(shopify.calls.invoice).toBe(1); // 10 days left
  await run(shopify, quote, new Date("2026-12-18T12:00:00Z"));
  expect(shopify.calls.invoice).toBe(2);
});

test("two jobs at once for one quote: one email", async () => {
  const shopify = fakeShopify();
  const quote = await sentQuote(shopify);

  await Promise.all([run(shopify, quote), run(shopify, quote)]);

  expect(shopify.calls.invoice).toBe(1);
});

test("not due: setting off, too early, just sent, not SENT, not synced, needs attention, already expired", async () => {
  const shopify = fakeShopify();
  const quotes = [
    await sentQuote(shopify, { shop: OFF }),
    await sentQuote(shopify, { expiresAt: new Date("2026-12-14T23:59:59.999Z") }),
    await sentQuote(shopify, { sentAt: new Date("2026-12-09T10:00:00Z") }),
    await sentQuote(shopify, { status: "ORDERED" }),
    await sentQuote(shopify, { syncStatus: "FAILED" }),
    await sentQuote(shopify, { attention: [{ code: "CHANGES_REQUESTED", at: SENT.toISOString() }] }),
    await sentQuote(shopify, { expiresAt: new Date("2026-12-10T11:00:00Z") }),
  ];

  await queueBuyerReminders(NOON);
  for (const quote of quotes) await run(shopify, quote);

  expect(quotes.map((quote) => queuedFor(quote.id))).toEqual(quotes.map(() => 0));
  expect(shopify.calls.invoice).toBe(0);
});

test("queued only between 9:00 and 17:00 on the shop's clock", async () => {
  const shopify = fakeShopify();
  const quote = await sentQuote(shopify);

  await queueBuyerReminders(new Date("2026-12-10T08:59:00Z"));
  await queueBuyerReminders(new Date("2026-12-10T17:00:00Z"));
  expect(queuedFor(quote.id)).toBe(0);
  await queueBuyerReminders(new Date("2026-12-10T09:00:00Z"));
  expect(queuedFor(quote.id)).toBe(1);
});

test("the contact can't be read: thrown for a retry, nothing claimed", async () => {
  const shopify = fakeShopify();
  const quote = await sentQuote(shopify);
  vi.spyOn(shopify.admin, "graphql").mockRejectedValueOnce(new Error("socket hang up"));

  await expect(run(shopify, quote)).rejects.toThrow("socket hang up");
  expect(await actions(quote.id)).toEqual(["quote.sent"]);

  await run(shopify, quote);
  expect(shopify.calls.invoice).toBe(1);
});

test("the contact was erased (customers/redact): Shopify isn't asked, shown in the history, not tried again", async () => {
  const shopify = fakeShopify();
  const graphql = vi.spyOn(shopify.admin, "graphql");
  const quote = await sentQuote(shopify, { companyContactId: "redacted", contactCustomerId: "redacted" });

  await run(shopify, quote);
  await run(shopify, quote);

  expect(graphql).not.toHaveBeenCalled();
  expect(await actions(quote.id)).toEqual(["quote.sent", "quote.buyer_reminded", "quote.buyer_reminder_failed"]);
});

test("the contact has no email: shown in the history, not tried again", async () => {
  const shopify = fakeShopify({ contactEmail: null });
  const quote = await sentQuote(shopify);

  await run(shopify, quote);
  await run(shopify, quote);

  expect(shopify.calls.invoice).toBe(0);
  expect(await actions(quote.id)).toEqual(["quote.sent", "quote.buyer_reminded", "quote.buyer_reminder_failed"]);
});
