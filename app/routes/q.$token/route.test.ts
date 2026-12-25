import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import db from "../../db.server";
import { enqueue } from "../../jobs/queue.server";
import { signQuoteToken } from "../../lib/signed-token.server";
import { redactShop } from "../../models/privacy.server";
import { recordView } from "../../models/public-quote.server";
import { recordSent, testQuote, testShop } from "../../test/factories";
import { action, loader } from "./route";

vi.mock("../../jobs/queue.server", () => ({ enqueue: vi.fn(async () => "job-id"), getBoss: vi.fn(async () => ({})) }));
const enqueueMock = vi.mocked(enqueue);
// M12.4: the buyer's choice syncs inline with the offline token; here the sync is a no-op (the quote
// stays QUEUED for its job), which the store test covers for real.
vi.mock("../../shopify.server", async (original) => ({
  ...(await original<typeof import("../../shopify.server")>()),
  unauthenticated: { admin: async () => ({ admin: {} }) },
}));
vi.mock("../../models/sync.server", async (original) => ({
  ...(await original<typeof import("../../models/sync.server")>()),
  runSync: vi.fn(async () => undefined),
}));

let SHOP_A: string;
let SHOP_B: string;

beforeAll(async () => {
  SHOP_A = (await testShop()).id;
  SHOP_B = (await testShop()).id;
});

afterAll(async () => {
  await redactShop(SHOP_A);
  await redactShop(SHOP_B);
  await db.$disconnect();
});

const tokenFor = (shop: string, quoteId: string, version = 1) =>
  signQuoteToken({ shop, quoteId, version, exp: Date.now() + 60_000 });

// Each call gets its own IP unless given one, so the rate limit doesn't leak between tests.
const get = (token: string, ip = randomUUID()) =>
  loader({
    request: new Request(`https://vendora.test/q/${token}`, { headers: { "x-forwarded-for": ip } }),
    params: { token },
    context: {},
  } as unknown as Parameters<typeof loader>[0]);

const statusOf = async (promise: Promise<unknown>) => {
  try {
    await promise;
    return 200;
  } catch (error) {
    if (error instanceof Response) return error.status;
    throw error;
  }
};

const views = (shop: string, quoteId: string) =>
  db.auditEvent.count({ where: { shop, quoteId, action: "quote.viewed" } });

test("valid token: lines shown, viewed logged once per hour", async () => {
  const quote = await testQuote(SHOP_A, { lines: 2, overrides: { status: "SENT", invoiceUrl: "https://shop.test/invoice" } });
  const token = tokenFor(SHOP_A, quote.id);

  const result = await get(token);
  await get(token);

  expect(result.data.superseded).toBe(false);
  expect(result.data.quote?.lines).toHaveLength(2);
  expect(result.data.quote?.invoiceUrl).toBe("https://shop.test/invoice");
  expect(result.init?.headers).toMatchObject({ "X-Robots-Tag": "noindex", "Referrer-Policy": "same-origin" });
  expect(await views(SHOP_A, quote.id)).toBe(1);
});

test("M10.3: one view per hour, the rep's email at most once a day; source stored", async () => {
  const REP = 77n;
  await db.staffMember.create({ data: { shop: SHOP_A, shopifyUserId: REP, displayName: "Rep", email: "rep@shop.test" } });
  const quote = await testQuote(SHOP_A, { overrides: { status: "SENT", assignedToUserId: REP } });
  const HOUR = 3_600_000;
  // Moves the views recorded so far back in time (createdAt comes from the database clock).
  const age = async (ms: number) => {
    const events = await db.auditEvent.findMany({ where: { quoteId: quote.id, action: "quote.viewed" } });
    for (const event of events) {
      await db.auditEvent.update({ where: { id: event.id }, data: { createdAt: new Date(event.createdAt.getTime() - ms) } });
    }
  };
  const emails = () =>
    enqueueMock.mock.calls.filter(([queue, data]) => queue === "send-email" && (data as { type: string }).type === "quoteViewed").length;
  enqueueMock.mockClear();

  await recordView(quote, 1, "page");
  await recordView(quote, 1, "pdf"); // same hour: ignored
  expect(await views(SHOP_A, quote.id)).toBe(1);
  expect(emails()).toBe(1);

  await age(2 * HOUR);
  await recordView(quote, 1, "pdf"); // new event, but emailed within the day already
  expect(await views(SHOP_A, quote.id)).toBe(2);
  expect(emails()).toBe(1);

  await age(25 * HOUR);
  await recordView(quote, 1, "account"); // no view in the last day: email again
  expect(await views(SHOP_A, quote.id)).toBe(3);
  expect(emails()).toBe(2);

  const sources = await db.auditEvent.findMany({ where: { quoteId: quote.id, action: "quote.viewed" }, orderBy: { createdAt: "asc" } });
  expect(sources.map((event) => (event.data as { source: string }).source)).toEqual(["page", "pdf", "account"]);
});

test("a new version opened within an hour of the old one is its own view; still one email a day", async () => {
  const rep = await db.staffMember.create({ data: { shop: SHOP_A, shopifyUserId: 78n, displayName: "Rep", email: "rep2@shop.test" } });
  const quote = await testQuote(SHOP_A, { overrides: { status: "SENT", assignedToUserId: rep.shopifyUserId } });
  enqueueMock.mockClear();

  await recordView(quote, 1, "page");
  await recordView(quote, 2, "page"); // revised and sent again within the hour
  await recordView(quote, 2, "pdf"); // same version, same hour: ignored

  const events = await db.auditEvent.findMany({ where: { quoteId: quote.id, action: "quote.viewed" }, orderBy: { createdAt: "asc" } });
  expect(events.map((event) => (event.data as { version: number }).version)).toEqual([1, 2]);
  expect(enqueueMock.mock.calls.filter(([queue]) => queue === "send-email")).toHaveLength(1);
});

test("M10.4: the payment terms line, only when the quote has terms", async () => {
  const termed = await testQuote(SHOP_A, { overrides: { status: "SENT", paymentTermsName: "Net 30", depositPct: 30 } });
  const plain = await testQuote(SHOP_A, { overrides: { status: "SENT" } });
  expect((await get(tokenFor(SHOP_A, termed.id))).data.quote?.paymentTerms).toEqual({ name: "Net 30", depositPct: 30 });
  expect((await get(tokenFor(SHOP_A, plain.id))).data.quote?.paymentTerms).toBeNull();
});

const accept = (token: string, poNumber: string, picks: [string, string][] = []) =>
  action({
    request: new Request(`https://vendora.test/q/${token}`, {
      method: "POST",
      headers: { "x-forwarded-for": randomUUID(), "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams([["poNumber", poNumber], ...picks]),
    }),
    params: { token },
    context: {},
  } as unknown as Parameters<typeof action>[0]);

test("M9.3: accept saves the PO number and goes to checkout; a closed quote goes back to the page", async () => {
  const quote = await testQuote(SHOP_A, { overrides: { status: "SENT", invoiceUrl: "https://shop.test/invoice" } });
  const token = tokenFor(SHOP_A, quote.id);

  const response = await accept(token, "  PO-4711 ");

  expect(response.status).toBe(302);
  expect(response.headers.get("Location")).toBe("https://shop.test/invoice");
  expect((await db.quote.findUniqueOrThrow({ where: { id: quote.id } })).poNumber).toBe("PO-4711");
  expect(await db.auditEvent.count({ where: { shop: SHOP_A, quoteId: quote.id, action: "quote.po_number_set" } })).toBe(1);
  expect((await get(token)).data.quote?.poNumber).toBe("PO-4711");

  // Same number again: nothing to save.
  await accept(token, "PO-4711");
  expect(await db.auditEvent.count({ where: { shop: SHOP_A, quoteId: quote.id, action: "quote.po_number_set" } })).toBe(1);

  await db.quote.update({ where: { id: quote.id }, data: { status: "ORDERED" } });
  const closed = await accept(token, "PO-9");
  expect(closed.headers.get("Location")).toBe(`/q/${token}`);
  expect((await db.quote.findUniqueOrThrow({ where: { id: quote.id } })).poNumber).toBe("PO-4711");
});

test("M12.4: the buyer's picks are saved, totals recomputed and a sync queued; a bad pick is refused", async () => {
  const quote = await testQuote(SHOP_A, { lines: 4, overrides: { status: "SENT", invoiceUrl: "https://shop.test/invoice" } });
  const versionId = quote.currentVersionId!;
  // Line 1 required, 2 optional (out), 3 + 4 alternative A (3 in): the default choice.
  const setLine = (position: number, choice: string, selected: boolean) =>
    db.quoteLine.updateMany({ where: { versionId, position }, data: { choice, selected } });
  await setLine(1, "OPTIONAL", false);
  await setLine(2, "A", true);
  await setLine(3, "A", false);
  const lines = await db.quoteLine.findMany({ where: { versionId }, orderBy: { position: "asc" } });
  const token = tokenFor(SHOP_A, quote.id);
  enqueueMock.mockClear();

  // No pick in group A: refused, nothing saved.
  expect(await statusOf(accept(token, "", [["optional", lines[1].id]]))).toBe(400);

  const response = await accept(token, "", [
    ["optional", lines[1].id],
    ["group-A", lines[3].id],
  ]);
  const saved = await db.quoteLine.findMany({ where: { versionId }, orderBy: { position: "asc" } });
  expect(saved.map((line) => line.selected)).toEqual([true, true, false, true]);
  const version = await db.quoteVersion.findUniqueOrThrow({ where: { id: versionId } });
  expect(version.total.toFixed(2)).toBe("60.00"); // 3 chosen lines × 20.00
  expect(enqueueMock.mock.calls.filter(([queue]) => queue === "sync-draft-order")).toHaveLength(1);
  expect(await db.auditEvent.count({ where: { shop: SHOP_A, quoteId: quote.id, action: "quote.lines_chosen" } })).toBe(1);
  // The (mocked) sync didn't finish, so the buyer is sent back to the page with a message.
  expect(response.headers.get("Location")).toBe(`/q/${token}?choice=failed`);
});

test("M12.4: same picks after a failed sync → synced again, never the old checkout", async () => {
  const quote = await testQuote(SHOP_A, {
    lines: 3,
    overrides: { status: "SENT", invoiceUrl: "https://shop.test/invoice", syncStatus: "FAILED" },
  });
  const versionId = quote.currentVersionId!;
  await db.quoteLine.updateMany({ where: { versionId, position: 1 }, data: { choice: "A", selected: true } });
  await db.quoteLine.updateMany({ where: { versionId, position: 2 }, data: { choice: "A", selected: false } });
  const lines = await db.quoteLine.findMany({ where: { versionId }, orderBy: { position: "asc" } });
  const token = tokenFor(SHOP_A, quote.id);
  enqueueMock.mockClear();

  const response = await accept(token, "", [["group-A", lines[1].id]]); // the choice already saved

  expect(enqueueMock.mock.calls.filter(([queue]) => queue === "sync-draft-order")).toHaveLength(1);
  expect(response.headers.get("Location")).toBe(`/q/${token}?choice=failed`);
});

// Adds version `versionNumber` with these lines as the quote's current one; `sent` also records the send.
const addVersion = async (
  quoteId: string,
  versionNumber: number,
  lines: { id: number; quantity: number }[],
  { sent, ...fields }: { sent: boolean; quoteDiscountPct?: number; internalNote?: string },
) => {
  const version = await db.quoteVersion.create({
    data: {
      quoteId,
      versionNumber,
      ...fields,
      lines: {
        create: lines.map(({ id, quantity }, position) => ({
          position,
          variantId: `gid://shopify/ProductVariant/${id}`,
          titleSnapshot: `Product ${id}`,
          quantity,
          catalogPrice: 10,
          unitCost: 7.77,
          lineTotal: 10 * quantity,
        })),
      },
    },
  });
  await db.quote.update({ where: { id: quoteId }, data: { currentVersionId: version.id } });
  if (sent) await recordSent(SHOP_A, quoteId, version.id);
};

test("M13.2: changes since the last version sent; a version that never went out stays hidden", async () => {
  const quote = await testQuote(SHOP_A, { lines: 2, overrides: { status: "SENT" } });
  await recordSent(SHOP_A, quote.id, quote.currentVersionId);
  expect((await get(tokenFor(SHOP_A, quote.id))).data.quote?.changes).toBeNull(); // the first one sent

  await addVersion(quote.id, 2, [{ id: 1, quantity: 99 }], { sent: false, internalNote: "secret two" });
  expect((await get(tokenFor(SHOP_A, quote.id, 2))).data.quote?.changes).toBeNull(); // never sent

  const lines = [{ id: 1, quantity: 5 }, { id: 3, quantity: 1 }];
  await addVersion(quote.id, 3, lines, { sent: true, quoteDiscountPct: 5, internalNote: "secret three" });
  const { data } = await get(tokenFor(SHOP_A, quote.id, 3));
  const changes = data.quote?.changes;
  expect(changes?.since).toBe(1);
  expect(changes?.quoteDiscount).toEqual({ before: "0", after: "5" });
  expect(changes?.lines.map((line) => [line.change, line.title, line.before?.quantity, line.after?.quantity])).toEqual([
    ["removed", "Product 2", 2, undefined],
    ["changed", "Product 1", 2, 5],
    ["added", "Product 3", undefined, 1],
  ]);
  expect(JSON.stringify(data)).not.toMatch(/secret|internalNote|unitCost/);
  expect(JSON.stringify(changes)).not.toMatch(/99/); // version 2's quantity

  // Sent again with the same lines and discount: nothing to list.
  await addVersion(quote.id, 4, lines, { sent: true, quoteDiscountPct: 5 });
  expect((await get(tokenFor(SHOP_A, quote.id, 4))).data.quote?.changes).toBeNull();

  // Only the quote discount changed.
  await addVersion(quote.id, 5, lines, { sent: true });
  expect((await get(tokenFor(SHOP_A, quote.id, 5))).data.quote?.changes).toEqual({
    since: 4,
    lines: [],
    quoteDiscount: { before: "5", after: "0" },
  });
});

test("no checkout link unless the quote is SENT", async () => {
  const quote = await testQuote(SHOP_A, { overrides: { status: "ACCEPTED", invoiceUrl: "https://shop.test/invoice" } });
  const result = await get(tokenFor(SHOP_A, quote.id));
  expect(result.data.quote?.invoiceUrl).toBeNull();
});

test("M13.1: the link follows the quote's expiry date, not the date when it was sent", async () => {
  const day = 86_400_000;
  const quote = await testQuote(SHOP_A, { overrides: { status: "SENT", expiresAt: new Date(Date.now() - 8 * day) } });
  const token = tokenFor(SHOP_A, quote.id);
  expect(await statusOf(get(token))).toBe(404);

  await db.quote.update({ where: { id: quote.id }, data: { expiresAt: new Date(Date.now() + 30 * day) } }); // extended
  expect(await statusOf(get(token))).toBe(200);

  await db.quote.update({ where: { id: quote.id }, data: { expiresAt: new Date(Date.now() - 6 * day) } }); // still readable
  expect(await statusOf(get(token))).toBe(200);
});

test("a token for shop A with shop B's quote id → 404 (scenario 4)", async () => {
  const quoteOfB = await testQuote(SHOP_B);
  expect(await statusOf(get(tokenFor(SHOP_A, quoteOfB.id)))).toBe(404);
});

test("opening an ordered quote's link logs no view (no 'viewed' email to the rep)", async () => {
  const quote = await testQuote(SHOP_A, { overrides: { status: "ORDERED" } });
  await get(tokenFor(SHOP_A, quote.id));
  expect(await views(SHOP_A, quote.id)).toBe(0);
});

test("v1 link after v2 exists: superseded, no lines or total", async () => {
  const quote = await testQuote(SHOP_A, { overrides: { status: "SENT" } });
  const v2 = await db.quoteVersion.create({ data: { quoteId: quote.id, versionNumber: 2 } });
  await db.quote.update({ where: { id: quote.id }, data: { currentVersionId: v2.id } });

  const result = await get(tokenFor(SHOP_A, quote.id, 1));

  expect(result.data).toEqual({ superseded: true, label: expect.any(String), version: 1, quote: null });
  expect(await views(SHOP_A, quote.id)).toBe(0);
});

test("tampered and unknown-version tokens → 404", async () => {
  const quote = await testQuote(SHOP_A);
  const token = tokenFor(SHOP_A, quote.id);
  expect(await statusOf(get(`${token}x`))).toBe(404);
  expect(await statusOf(get(tokenFor(SHOP_A, quote.id, 9)))).toBe(404);
});

test("uninstalled shop → 404", async () => {
  const shop = await testShop({ uninstalledAt: new Date() });
  const quote = await testQuote(shop.id);
  expect(await statusOf(get(tokenFor(shop.id, quote.id)))).toBe(404);
  await redactShop(shop.id);
});

test("61st request in a minute from one IP → 429", async () => {
  const ip = randomUUID();
  for (let i = 0; i < 60; i++) expect(await statusOf(get("bad", ip))).toBe(404);
  expect(await statusOf(get("bad", ip))).toBe(429);
});
