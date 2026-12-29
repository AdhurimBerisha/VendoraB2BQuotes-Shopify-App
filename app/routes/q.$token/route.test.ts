import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import db from "../../db.server";
import { enqueue, getBoss } from "../../jobs/queue.server";
import { signQuoteToken } from "../../lib/signed-token.server";
import { attentionItems } from "../../models/attention";
import { customerAction } from "../../models/customer-quotes.server";
import { redactCustomer, redactShop } from "../../models/privacy.server";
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

const post = (token: string, fields: [string, string][], ip: string = randomUUID()) =>
  action({
    request: new Request(`https://vendora.test/q/${token}`, {
      method: "POST",
      headers: { "x-forwarded-for": ip, "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(fields),
    }),
    params: { token },
    context: {},
  } as unknown as Parameters<typeof action>[0]);
const accept = (token: string, poNumber: string, picks: [string, string][] = []) => post(token, [["poNumber", poNumber], ...picks]);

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

// M13.3: posts the "Ask for other quantities" form; `quantities` in line order, as typed.
const linesOf = (versionId: string | null) =>
  db.quoteLine.findMany({ where: { versionId: versionId ?? "" }, orderBy: { position: "asc" } });
const askQuantities = async (
  quote: { id: string; shop: string; currentVersionId: string | null },
  quantities: (string | number)[],
  { note = "", ip = randomUUID() as string } = {},
) => {
  const lines = await linesOf(quote.currentVersionId);
  const fields = quantities.map((value, index): [string, string] => [lines[index].id, String(value)]);
  return post(tokenFor(quote.shop, quote.id), [["intent", "quantities"], ["note", note], ...fields], ip);
};
// Everything a request saves.
const requestState = async (quoteId: string) => ({
  attention: attentionItems((await db.quote.findUniqueOrThrow({ where: { id: quoteId } })).attention),
  thread: (await db.quoteMessage.findMany({ where: { quoteId }, orderBy: { createdAt: "asc" } })).map((message) => message.body),
  history: await db.auditEvent.findMany({ where: { quoteId, action: { in: ["quote.quantities_requested", "quote.message"] } } }),
});
const NOTHING = { attention: [], thread: [], history: [] };

test("M13.3: other quantities go to the thread, an attention item, the history and the rep; the quote stays as it is", async () => {
  const rep = await db.staffMember.create({ data: { shop: SHOP_A, shopifyUserId: 79n, displayName: "Rep", email: "rep3@shop.test" } });
  const quote = await testQuote(SHOP_A, {
    lines: 3,
    overrides: { status: "SENT", invoiceUrl: "https://shop.test/invoice", assignedToUserId: rep.shopifyUserId },
  });
  await db.quoteLine.updateMany({ where: { versionId: quote.currentVersionId!, position: 1 }, data: { choice: "OPTIONAL", selected: false } });
  const versionOf = () =>
    db.quoteVersion.findUniqueOrThrow({ where: { id: quote.currentVersionId! }, include: { lines: { orderBy: { position: "asc" } } } });
  const before = await versionOf();
  enqueueMock.mockClear();

  const response = await askQuantities(quote, [5, 1, 2], { note: " Leave out the gloves.\r\nThanks " });

  expect(response.headers.get("Location")).toMatch(/\?message=requested#messages$/);
  const body = "Other quantities, please:\nProduct 1: 2 → 5\nProduct 2 (Optional): 2 → 1\n\nLeave out the gloves.\nThanks";
  const { attention, thread, history } = await requestState(quote.id);
  expect(thread).toEqual([body]);
  expect(attention).toEqual([
    {
      code: "QUANTITIES_REQUESTED",
      message: "Product 1: 2 → 5, Product 2 (Optional): 2 → 1",
      data: { versionId: quote.currentVersionId, lines: [{ id: before.lines[0].id, quantity: 5 }, { id: before.lines[1].id, quantity: 1 }] },
      at: expect.any(String),
    },
  ]);
  expect(history.map((event) => [event.action, event.actorType, event.data])).toEqual([
    [
      "quote.quantities_requested",
      "CUSTOMER",
      { version: 1, lines: [{ title: "Product 1", from: 2, to: 5 }, { title: "Product 2 (Optional)", from: 2, to: 1 }] },
    ],
  ]);
  expect(enqueueMock.mock.calls.map(([queue, job]) => [queue, job])).toEqual([
    ["send-email", expect.objectContaining({ type: "changesRequested", to: "rep3@shop.test", params: expect.objectContaining({ comment: body }) })],
  ]);

  const after = await db.quote.findUniqueOrThrow({ where: { id: quote.id } });
  expect(after).toMatchObject({ status: "SENT", currentVersionId: quote.currentVersionId, invoiceUrl: "https://shop.test/invoice", syncStatus: quote.syncStatus });
  expect(await versionOf()).toEqual(before); // lines and totals
});

test("M13.3: bad numbers, another quote's line and an unchanged form save nothing", async () => {
  const quote = await testQuote(SHOP_A, { lines: 2, overrides: { status: "SENT" } });
  const other = await testQuote(SHOP_A, { overrides: { status: "SENT" } });
  for (const bad of ["0", "1.5", "100001", "", "-3", "ten"]) {
    expect(await statusOf(askQuantities(quote, [bad, 2])), bad).toBe(400);
  }
  const [foreign] = await linesOf(other.currentVersionId);
  expect(await statusOf(post(tokenFor(SHOP_A, quote.id), [["intent", "quantities"], [foreign.id, "5"]]))).toBe(400);
  expect(await statusOf(askQuantities(quote, [5, 2], { note: "x".repeat(1001) }))).toBe(400);

  const unchanged = await askQuantities(quote, [2, 2], { note: "  " });
  expect(unchanged.headers.get("Location")).toMatch(/\?message=unchanged#quantities$/);
  expect(await requestState(quote.id)).toEqual(NOTHING);
  expect(await requestState(other.id)).toEqual(NOTHING);
});

test("same quantities with a note: a change request in words", async () => {
  const quote = await testQuote(SHOP_A, { lines: 2, overrides: { status: "SENT" } });
  const response = await askQuantities(quote, [2, 2], { note: " Blue ones,\r\nplease " });
  expect(response.headers.get("Location")).toMatch(/\?message=requested#messages$/);
  const { attention, thread } = await requestState(quote.id);
  expect(thread).toEqual(["Blue ones,\nplease"]);
  expect(attention).toMatchObject([{ code: "CHANGES_REQUESTED", message: "Blue ones,\nplease" }]);
  expect((await db.quote.findUniqueOrThrow({ where: { id: quote.id } })).status).toBe("SENT");
});

test("declining on the link: needs a reason, closes the quote, only the current sent version", async () => {
  const decline = (quoteId: string, reason: string, message = "") =>
    post(tokenFor(SHOP_A, quoteId), [["intent", "decline"], ["reason", reason], ["message", message]]);
  const quote = await testQuote(SHOP_A, { overrides: { status: "SENT", expiresAt: new Date(Date.now() + 86_400_000) } });
  const read = (id: string) => db.quote.findUniqueOrThrow({ where: { id } });
  expect((await get(tokenFor(SHOP_A, quote.id))).data.quote?.expiresAt).toEqual(expect.any(String));

  expect(await statusOf(decline(quote.id, ""))).toBe(400);
  expect(await statusOf(decline(quote.id, "OTHER"))).toBe(400); // "Other" needs words
  expect((await read(quote.id)).status).toBe("SENT");

  await decline(quote.id, "PRICE");
  expect(await read(quote.id)).toMatchObject({ status: "DECLINED", declineReason: "PRICE" });
  const page = (await get(tokenFor(SHOP_A, quote.id))).data;
  expect(page).toMatchObject({ notice: "declined", quote: { expiresAt: null, canMessage: false } });

  const ordered = await testQuote(SHOP_A, { overrides: { status: "ORDERED" } });
  await decline(ordered.id, "PRICE");
  expect((await read(ordered.id)).status).toBe("ORDERED");
  expect((await get(tokenFor(SHOP_A, ordered.id))).data.notice).toBe("ordered");

  const revised = await testQuote(SHOP_A, { overrides: { status: "SENT" } });
  await addVersion(revised.id, 2, [{ id: 1, quantity: 3 }], { sent: true });
  await decline(revised.id, "PRICE"); // the old version's link
  expect((await read(revised.id)).status).toBe("SENT");
});

test("M13.3: a full-length note with line breaks fits (browsers send them as two characters)", async () => {
  const quote = await testQuote(SHOP_A, { overrides: { status: "SENT" } });
  const note = `${"x".repeat(989)}${"\n".repeat(10)}y`; // 1,000 characters in the text area
  const response = await askQuantities(quote, [5], { note: note.replace(/\n/g, "\r\n") });
  expect(response.headers.get("Location")).toMatch(/message=requested/);
  expect((await requestState(quote.id)).thread[0]).toContain(note);
});

test("M13.3: an old version's link and a quote that isn't SENT are closed for requests", async () => {
  const ordered = await testQuote(SHOP_A, { overrides: { status: "ORDERED" } });
  expect((await askQuantities(ordered, [5])).headers.get("Location")).toMatch(/message=closed/);
  expect(await requestState(ordered.id)).toEqual(NOTHING);

  const revised = await testQuote(SHOP_A, { overrides: { status: "SENT" } });
  await addVersion(revised.id, 2, [{ id: 1, quantity: 3 }], { sent: true });
  expect((await askQuantities(revised, [5])).headers.get("Location")).toMatch(/message=closed/); // version 1's link
  expect(await requestState(revised.id)).toEqual(NOTHING);

  // Revised after the request found the quote open: starting pg-boss is the last step before the transaction.
  const late = await testQuote(SHOP_A, { overrides: { status: "SENT" } });
  vi.mocked(getBoss).mockImplementationOnce(async () => {
    await addVersion(late.id, 2, [{ id: 1, quantity: 3 }], { sent: true });
    return {} as Awaited<ReturnType<typeof getBoss>>;
  });
  expect((await askQuantities(late, [5])).headers.get("Location")).toMatch(/message=closed/);
  expect(await requestState(late.id)).toEqual(NOTHING);
});

test("M13.3: requests and messages share the limit of 10 an hour; the last request replaces the item", async () => {
  const quote = await testQuote(SHOP_A, { overrides: { status: "SENT" } });
  const ip = randomUUID();
  const message = () => post(tokenFor(SHOP_A, quote.id), [["intent", "message"], ["body", "hello"]], ip);
  for (let i = 0; i < 5; i++) expect((await message()).headers.get("Location")).toMatch(/message=sent/);
  for (let i = 0; i < 5; i++) expect((await askQuantities(quote, [10 + i], { ip })).headers.get("Location")).toMatch(/message=requested/);
  expect((await askQuantities(quote, [99], { ip })).headers.get("Location")).toMatch(/message=limited/);
  expect((await message()).headers.get("Location")).toMatch(/message=limited/);

  const { attention, thread } = await requestState(quote.id);
  expect(attention).toEqual([expect.objectContaining({ code: "QUANTITIES_REQUESTED", message: "Product 1: 2 → 14" })]);
  expect(thread).toHaveLength(10); // earlier requests stay in the thread

  // "Request changes" from the account page is an item of its own: the numbers stay.
  await customerAction(
    { type: "CUSTOMER", shop: SHOP_A, customerId: "gid://shopify/Customer/1" },
    ["gid://shopify/Company/1"],
    quote.id,
    "changes",
    "Call me",
  );
  expect((await requestState(quote.id)).attention.map((item) => item.code)).toEqual(["QUANTITIES_REQUESTED", "CHANGES_REQUESTED"]);
});

test("M13.3: after 20 lines the rest are counted; the item has every number", async () => {
  const quote = await testQuote(SHOP_A, { lines: 22, overrides: { status: "SENT" } });
  await askQuantities(quote, Array.from({ length: 22 }, () => 3));
  const { attention, thread } = await requestState(quote.id);
  expect(thread[0].split("\n")).toHaveLength(22); // the heading, 20 lines, "and 2 more"
  expect(thread[0]).toMatch(/Product 20: 2 → 3\nand 2 more$/);
  expect(attention[0].message).toMatch(/, and 2 more$/);
  expect(attention[0].data?.lines).toHaveLength(22);
});

test("M13.3: customer redaction removes the note everywhere; the numbers stay", async () => {
  const shop = (await testShop()).id;
  const quote = await testQuote(shop, { overrides: { status: "SENT" } });
  await askQuantities(quote, [5], { note: "Ask for Ana on 555-0100" });
  expect(JSON.stringify(await requestState(quote.id))).toContain("555-0100");

  await redactCustomer(shop, 1);

  const { attention, thread, history } = await requestState(quote.id);
  expect(JSON.stringify([attention, thread, history])).not.toContain("555-0100");
  expect(attention).toHaveLength(1);
  expect(history.map((event) => event.actorId)).toEqual(["redacted"]);
  await redactShop(shop);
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

  expect(result.data).toEqual({ superseded: true, notice: "superseded", label: expect.any(String), seller: expect.any(String), version: 1, quote: null });
  expect(await views(SHOP_A, quote.id)).toBe(0);

  // v2 isn't sent yet: "being updated", still nothing of v2.
  for (const status of ["DRAFT", "PENDING_APPROVAL", "APPROVED"]) {
    await db.quote.update({ where: { id: quote.id }, data: { status } });
    expect((await get(tokenFor(SHOP_A, quote.id, 1))).data).toMatchObject({ superseded: true, notice: "updating", quote: null });
  }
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

test("a cancelled or expired quote says so, on an old link and on the current one", async () => {
  const quote = await testQuote(SHOP_A, { overrides: { status: "CANCELLED" } });
  const v2 = await db.quoteVersion.create({ data: { quoteId: quote.id, versionNumber: 2 } });
  await db.quote.update({ where: { id: quote.id }, data: { currentVersionId: v2.id } });

  for (const status of ["CANCELLED", "EXPIRED"]) {
    await db.quote.update({ where: { id: quote.id }, data: { status } });
    expect((await get(tokenFor(SHOP_A, quote.id, 1))).data).toMatchObject({ superseded: true, notice: "unavailable", quote: null });
    expect((await get(tokenFor(SHOP_A, quote.id, 2))).data).toMatchObject({ superseded: false, notice: "unavailable" });
  }
});

test("a link older than 120 days opens while the quote is valid; without an expiry date it stops", async () => {
  const quote = await testQuote(SHOP_A, { overrides: { status: "SENT", expiresAt: new Date(Date.now() + 86_400_000) } });
  const token = signQuoteToken({ shop: SHOP_A, quoteId: quote.id, version: 1, exp: Date.now() - 1 });

  expect((await get(token)).data).toMatchObject({ superseded: false, notice: null });
  await db.quote.update({ where: { id: quote.id }, data: { expiresAt: null } });
  expect(await statusOf(get(token))).toBe(404);
});
