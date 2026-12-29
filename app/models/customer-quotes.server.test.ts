import { createHmac } from "node:crypto";
import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";
import db from "../db.server";
import { enqueue, getBoss } from "../jobs/queue.server";
import { recordSent, testQuote, testShop } from "../test/factories";
import type { CustomerActor } from "./actor";
import { attentionItems } from "./attention";
import { authenticateCustomer, customerAction, customerSetPoNumber, listCustomerQuotes, shopFromDest } from "./customer-quotes.server";
import { redactShop } from "./privacy.server";

vi.mock("../jobs/queue.server", () => ({ enqueue: vi.fn(async () => "job-id"), getBoss: vi.fn(async () => ({})) }));
const enqueueMock = vi.mocked(enqueue);

const COMPANY_A = "gid://shopify/Company/1";
const COMPANY_B = "gid://shopify/Company/2";
const REP = 5n;

let SHOP: string;
let actor: CustomerActor;

beforeAll(async () => {
  process.env.APP_SIGNING_SECRET ??= "test-secret";
  SHOP = (await testShop({ quotePrefix: "Q-" })).id;
  actor = { type: "CUSTOMER", shop: SHOP, customerId: "gid://shopify/Customer/1" };
  await db.staffMember.create({
    data: { shop: SHOP, shopifyUserId: REP, displayName: "Rep", role: "REP", email: "rep@shop.test" },
  });
});

beforeEach(() => enqueueMock.mockClear());

afterAll(async () => {
  await redactShop(SHOP);
  await db.$disconnect();
});

const sentQuote = (overrides = {}) =>
  testQuote(SHOP, { overrides: { status: "SENT", assignedToUserId: REP, invoiceUrl: "https://shop.test/invoice", ...overrides } });

const jobs = (name: string) => enqueueMock.mock.calls.filter(([queue]) => queue === name).map(([, data]) => data);

const statusOf = async (promise: Promise<unknown>) => {
  try {
    await promise;
    return 200;
  } catch (error) {
    return (error as { status?: number }).status;
  }
};

// A session token signed with the wrong secret, otherwise well-formed (M4.5).
const forgedToken = () => {
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const body = `${part({ alg: "HS256", typ: "JWT" })}.${part({
    iss: `https://${SHOP}/admin`,
    dest: `https://${SHOP}`,
    aud: process.env.SHOPIFY_API_KEY,
    sub: "gid://shopify/Customer/1",
    exp: now + 60,
    nbf: now - 60,
    iat: now,
  })}`;
  return `${body}.${createHmac("sha256", "not-the-app-secret").update(body).digest("base64url")}`;
};

test("customer API without a token or with a forged one → 401", async () => {
  const request = (headers: Record<string, string>) =>
    new Request("https://vendora.test/api/customer/quotes", { headers: { Origin: "https://extensions.shopifycdn.com", ...headers } });
  const statusOfAuth = (req: Request) =>
    authenticateCustomer(req).then(
      () => 200,
      (thrown: unknown) => (thrown instanceof Response ? thrown.status : thrown),
    );

  expect(await statusOfAuth(request({}))).toBe(401);
  expect(await statusOfAuth(request({ Authorization: `Bearer ${forgedToken()}` }))).toBe(401);
});

test("shopFromDest: domain with or without https://", () => {
  expect(shopFromDest("https://a.myshopify.com")).toBe("a.myshopify.com");
  expect(shopFromDest("a.myshopify.com")).toBe("a.myshopify.com");
});

test("lists only the buyer's companies' sent and closed quotes, without internal data", async () => {
  const visible = await Promise.all(
    ["SENT", "ORDERED", "DECLINED", "EXPIRED"].map((status) => testQuote(SHOP, { overrides: { status } })),
  );
  await recordSent(SHOP, visible[3].id, visible[3].currentVersionId);
  await testQuote(SHOP, { overrides: { status: "DRAFT" } });
  await testQuote(SHOP, { overrides: { status: "APPROVED" } });
  await testQuote(SHOP, { overrides: { status: "SENT", companyId: COMPANY_B } });

  const { quotes } = await listCustomerQuotes(SHOP, [COMPANY_A]);
  expect(quotes.map((quote) => quote.id).sort()).toEqual(expect.arrayContaining(visible.map((quote) => quote.id)));
  expect(quotes.every((quote) => ["SENT", "ORDERED", "DECLINED", "EXPIRED"].includes(quote.status))).toBe(true);
  const first = quotes.find((quote) => quote.id === visible[0].id);
  expect(first).toMatchObject({ label: `Q-${visible[0].number}`, currencyCode: "USD" });
  expect(first?.pdfUrl).toMatch(/\/q\/[^/]+\/pdf$/);
  expect(Object.keys(first ?? {})).not.toContain("internalNote");
  expect(Object.keys(first ?? {})).not.toContain("attention");
  expect(JSON.stringify(quotes)).not.toMatch(/unitCost|margin/i); // M10.2: costs never reach the buyer
  expect(await listCustomerQuotes(SHOP, [])).toEqual({ quotes: [], nextCursor: null });
});

test("M10.3: opening the list is an 'account' view of each SENT quote, once per hour", async () => {
  const sent = await sentQuote();
  const ordered = await sentQuote({ status: "ORDERED" });
  const viewsOf = (quoteId: string) => db.auditEvent.findMany({ where: { quoteId, action: "quote.viewed" } });

  await listCustomerQuotes(SHOP, [COMPANY_A]);
  await listCustomerQuotes(SHOP, [COMPANY_A]); // reload after an action: no second view

  const views = await viewsOf(sent.id);
  expect(views).toHaveLength(1);
  expect(views[0].data).toMatchObject({ source: "account" });
  expect(await viewsOf(ordered.id)).toHaveLength(0);
});

test("M10.4: the list carries the quote's payment terms", async () => {
  const termed = await sentQuote({ paymentTermsName: "Due on receipt" });
  const listed = (await listCustomerQuotes(SHOP, [COMPANY_A])).quotes.find((quote) => quote.id === termed.id);
  expect(listed?.paymentTerms).toEqual({ name: "Due on receipt", depositPct: null });
});

test("acting on another company's quote is a 404 (scenario 4)", async () => {
  const other = await sentQuote({ companyId: COMPANY_B });
  expect(await statusOf(customerAction(actor, [COMPANY_A], other.id, "decline", "no", "PRICE"))).toBe(404);
  expect((await db.quote.findUniqueOrThrow({ where: { id: other.id } })).status).toBe("SENT");
});

test("decline: DECLINED, draft order deleted, audited as the customer, rep emailed", async () => {
  const quote = await sentQuote({ draftOrderId: "gid://shopify/DraftOrder/9" });
  await customerAction(actor, [COMPANY_A], quote.id, "decline", "  Too expensive  ", "PRICE");

  const after = await db.quote.findUniqueOrThrow({ where: { id: quote.id } });
  expect(after.status).toBe("DECLINED");
  expect(after.declineReason).toBe("PRICE");
  expect(after.syncStatus).toBe("QUEUED");
  expect(jobs("sync-draft-order")).toEqual([{ shop: SHOP, quoteId: quote.id, op: "delete" }]);
  const event = await db.auditEvent.findFirstOrThrow({ where: { shop: SHOP, quoteId: quote.id, action: "quote.declined" } });
  expect(event).toMatchObject({ actorType: "CUSTOMER", actorId: actor.customerId, data: { reason: "PRICE", message: "Too expensive" } });
  expect(jobs("send-email")).toEqual([
    expect.objectContaining({
      type: "quoteDeclined",
      to: "rep@shop.test",
      params: expect.objectContaining({ comment: "Too expensive", declineReason: "PRICE" }),
    }),
  ]);
});

test("decline (M12.1): a reason is required; the message only for OTHER", async () => {
  const quote = await sentQuote();
  expect(await statusOf(customerAction(actor, [COMPANY_A], quote.id, "decline", "Too expensive"))).toBe(400);
  expect(await statusOf(customerAction(actor, [COMPANY_A], quote.id, "decline", " ", "OTHER"))).toBe(400);
  await customerAction(actor, [COMPANY_A], quote.id, "decline", "", "WENT_ELSEWHERE");
  expect((await db.quote.findUniqueOrThrow({ where: { id: quote.id } })).declineReason).toBe("WENT_ELSEWHERE");
  expect(jobs("send-email")).toEqual([
    expect.objectContaining({ params: expect.not.objectContaining({ comment: expect.anything() }) }),
  ]);
});

test("request changes: stays SENT, needs attention, rep emailed", async () => {
  const quote = await sentQuote();
  await customerAction(actor, [COMPANY_A], quote.id, "changes", "10 more units please");

  const after = await db.quote.findUniqueOrThrow({ where: { id: quote.id } });
  expect(after.status).toBe("SENT");
  expect(attentionItems(after.attention)).toEqual([
    expect.objectContaining({ code: "CHANGES_REQUESTED", message: "10 more units please" }),
  ]);
  expect(jobs("sync-draft-order")).toEqual([]);
  expect(jobs("send-email")).toContainEqual(expect.objectContaining({ type: "changesRequested", to: "rep@shop.test" }));
});

test("request changes: a rep who is a manager gets one email, other managers hear it needs attention", async () => {
  const quote = await sentQuote();
  await db.staffMember.updateMany({ where: { shop: SHOP, shopifyUserId: REP }, data: { role: "MANAGER" } });
  const other = await db.staffMember.create({
    data: { shop: SHOP, shopifyUserId: 990n, displayName: "Boss", role: "MANAGER", email: "boss@shop.test" },
  });
  try {
    await customerAction(actor, [COMPANY_A], quote.id, "changes", "10 more units please");
    const sent = jobs("send-email").map((job) => `${(job as { type: string }).type} ${(job as { to: string }).to}`);
    expect(sent.sort()).toEqual(["changesRequested rep@shop.test", "needsAttention boss@shop.test"]);
  } finally {
    await db.staffMember.delete({ where: { id: other.id } });
    await db.staffMember.updateMany({ where: { shop: SHOP, shopifyUserId: REP }, data: { role: "REP" } });
  }
});

test("declining after asking for changes clears the change request; other attention stays", async () => {
  const quote = await sentQuote();
  await db.quote.update({
    where: { id: quote.id },
    data: { attention: [{ code: "PRICE_MISMATCH", at: "2026-12-01T00:00:00.000Z" }] },
  });
  await customerAction(actor, [COMPANY_A], quote.id, "changes", "10 more units please");
  await customerAction(actor, [COMPANY_A], quote.id, "decline", "", "PRICE");

  const after = await db.quote.findUniqueOrThrow({ where: { id: quote.id } });
  expect(attentionItems(after.attention).map((item) => item.code)).toEqual(["PRICE_MISMATCH"]);
});

test("a quote that isn't SENT is a 409; an empty message a 400", async () => {
  const draft = await testQuote(SHOP, { overrides: { status: "DRAFT", assignedToUserId: REP } });
  expect(await statusOf(customerAction(actor, [COMPANY_A], draft.id, "decline", "no", "PRICE"))).toBe(409);
  const sent = await sentQuote();
  expect(await statusOf(customerAction(actor, [COMPANY_A], sent.id, "changes", "   "))).toBe(400);
  expect(enqueueMock).not.toHaveBeenCalled();
});

test("M9.3: the buyer saves a PO number on a SENT quote (no draft order → no Shopify call); listed back", async () => {
  const quote = await sentQuote({ companyId: COMPANY_A });

  await customerSetPoNumber(actor, [COMPANY_A], quote.id, " PO-555 ");

  expect((await db.quote.findUniqueOrThrow({ where: { id: quote.id } })).poNumber).toBe("PO-555");
  const event = await db.auditEvent.findFirstOrThrow({ where: { shop: SHOP, quoteId: quote.id, action: "quote.po_number_set" } });
  expect([event.actorType, event.actorId]).toEqual(["CUSTOMER", "gid://shopify/Customer/1"]);
  expect((await listCustomerQuotes(SHOP, [COMPANY_A])).quotes.find((item) => item.id === quote.id)?.poNumber).toBe("PO-555");

  await expect(customerSetPoNumber(actor, [COMPANY_B], quote.id, "PO-1")).rejects.toMatchObject({ status: 404 });
  await db.quote.update({ where: { id: quote.id }, data: { status: "ORDERED" } });
  await expect(customerSetPoNumber(actor, [COMPANY_A], quote.id, "PO-1")).rejects.toMatchObject({ status: 409 });
});

test("M10.8: open and past views page 20 at a time, newest first", async () => {
  const company = "gid://shopify/Company/810";
  const past = [];
  for (let i = 0; i < 21; i++) {
    const quote = await testQuote(SHOP, { overrides: { status: i % 2 ? "ORDERED" : "EXPIRED", companyId: company } });
    if (quote.status === "EXPIRED") await recordSent(SHOP, quote.id, quote.currentVersionId);
    past.push(quote);
  }
  const open = await testQuote(SHOP, { overrides: { status: "SENT", companyId: company } });
  await testQuote(SHOP, { overrides: { status: "DRAFT", companyId: company } });

  const first = await listCustomerQuotes(SHOP, [company], { view: "past" });
  expect(first.quotes).toHaveLength(20);
  expect(first.quotes[0].id).toBe(past[20].id); // newest first
  const second = await listCustomerQuotes(SHOP, [company], { view: "past", cursor: first.nextCursor ?? "" });
  expect(second).toMatchObject({ nextCursor: null });
  expect(second.quotes.map((quote) => quote.id)).toEqual([past[0].id]);
  expect(await listCustomerQuotes(SHOP, [company], { view: "open" })).toMatchObject({ quotes: [{ id: open.id }], nextCursor: null });
});

test("expired quotes show only what the buyer was sent, never a draft that expired", async () => {
  const company = "gid://shopify/Company/812";
  const expired = async () => {
    const quote = await testQuote(SHOP, { overrides: { status: "EXPIRED", companyId: company, paymentTermsName: "Net 30" } });
    await db.quoteVersion.update({ where: { id: quote.currentVersionId! }, data: { total: 100 } });
    return quote;
  };
  await expired(); // a draft staff never sent
  const sent = await expired();
  await recordSent(SHOP, sent.id, sent.currentVersionId);
  // Sent at 100, then a revision at 55 expired before it was sent.
  const revised = await expired();
  await recordSent(SHOP, revised.id, revised.currentVersionId);
  const draft = await db.quoteVersion.create({ data: { quoteId: revised.id, versionNumber: 2, total: 55 } });
  await db.quote.update({ where: { id: revised.id }, data: { currentVersionId: draft.id } });

  const past = (await listCustomerQuotes(SHOP, [company], { view: "past" })).quotes;
  expect(past.map((quote) => quote.id)).toEqual([revised.id, sent.id]); // newest first
  expect(past[0]).toMatchObject({ total: "100", pdfUrl: null, paymentTerms: null }); // the sent version; its link is replaced
  expect(past[1]).toMatchObject({ total: "100", paymentTerms: { name: "Net 30" } });
  expect(past[1].pdfUrl).toMatch(/\/pdf$/);
  // The list without a view (older extensions) follows the same rule.
  expect((await listCustomerQuotes(SHOP, [company])).quotes.map((quote) => quote.id)).toEqual([revised.id, sent.id]);
});

test("a buyer's own request shows under Open as REQUESTED until sent; staff drafts and Flow drafts stay hidden", async () => {
  const company = "gid://shopify/Company/811";
  const created = async (status: string, source: string) => {
    const quote = await testQuote(SHOP, { overrides: { status, companyId: company } });
    await db.quoteVersion.update({ where: { id: quote.currentVersionId! }, data: { total: 100 } });
    await db.auditEvent.create({ data: { shop: SHOP, quoteId: quote.id, actorType: "CUSTOMER", action: "quote.created", data: { source } } });
    return quote;
  };
  const fromButton = await created("DRAFT", "storefront_button");
  const again = await created("PENDING_APPROVAL", "customer_again");
  await created("DRAFT", "flow");
  await testQuote(SHOP, { overrides: { status: "DRAFT", companyId: company } }); // staff's own

  const { quotes } = await listCustomerQuotes(SHOP, [company], { view: "open" });
  expect(quotes.map((quote) => quote.id).sort()).toEqual([fromButton.id, again.id].sort());
  // Staff are still working on the price, so it isn't in the response either.
  expect(quotes.every((quote) => quote.status === "REQUESTED" && quote.pdfUrl === null && quote.total === "0")).toBe(true);
  expect((await listCustomerQuotes(SHOP, [company], { view: "past" })).quotes).toEqual([]);
});

test("a sent quote staff are revising shows under Open as UPDATING, without the new price or terms", async () => {
  const company = "gid://shopify/Company/813";
  const revising = [];
  for (const status of ["DRAFT", "PENDING_APPROVAL", "APPROVED"]) {
    const quote = await testQuote(SHOP, { overrides: { status, companyId: company, paymentTermsName: "Net 60", invoiceUrl: "https://shop.test/invoice" } });
    await recordSent(SHOP, quote.id, quote.currentVersionId);
    const next = await db.quoteVersion.create({ data: { quoteId: quote.id, versionNumber: 2, total: 55 } });
    await db.quote.update({ where: { id: quote.id }, data: { currentVersionId: next.id } });
    revising.push(quote.id);
  }
  // Asked for by the buyer, then sent, then revised: they know the quote, so not "Requested" again.
  await db.auditEvent.create({
    data: { shop: SHOP, quoteId: revising[0], actorType: "CUSTOMER", action: "quote.created", data: { source: "storefront" } },
  });

  const { quotes } = await listCustomerQuotes(SHOP, [company], { view: "open" });
  expect(quotes.map((quote) => quote.id).sort()).toEqual([...revising].sort());
  for (const quote of quotes) {
    expect(quote).toMatchObject({ status: "UPDATING", total: "0", paymentTerms: null, pdfUrl: null, invoiceUrl: null });
  }
  expect((await listCustomerQuotes(SHOP, [company], { view: "past" })).quotes).toEqual([]);
});

test("a change request that crosses with a revise or cancel is refused and leaves nothing behind", async () => {
  for (const status of ["DRAFT", "CANCELLED"]) {
    const quote = await sentQuote();
    // Between reading the quote and saving the request.
    vi.mocked(getBoss).mockImplementationOnce(async () => {
      await db.quote.update({ where: { id: quote.id }, data: { status } });
      return {} as Awaited<ReturnType<typeof getBoss>>;
    });
    expect(await statusOf(customerAction(actor, [COMPANY_A], quote.id, "changes", "10 more"))).toBe(409);
    expect((await db.quote.findUniqueOrThrow({ where: { id: quote.id } })).attention).toBeNull();
    expect(await db.quoteMessage.count({ where: { quoteId: quote.id } })).toBe(0);
  }
  expect(enqueueMock).not.toHaveBeenCalled();
});
