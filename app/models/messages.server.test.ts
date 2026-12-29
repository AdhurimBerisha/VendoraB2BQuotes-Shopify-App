import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";
import db from "../db.server";
import { enqueue } from "../jobs/queue.server";
import { fakeShopify } from "../test/fake-shopify";
import { staff, testQuote, testShop } from "../test/factories";
import type { CustomerActor } from "./actor";
import { customerAction } from "./customer-quotes.server";
import { listMessages, postBuyerMessage, postStaffMessage, unansweredMessage } from "./messages.server";
import { redactShop } from "./privacy.server";

vi.mock("../jobs/queue.server", () => ({ enqueue: vi.fn(async () => "job-id"), getBoss: vi.fn(async () => ({})) }));
const enqueueMock = vi.mocked(enqueue);

const REP = 5n;
let SHOP: string;
let buyer: CustomerActor;

beforeAll(async () => {
  process.env.APP_SIGNING_SECRET ??= "test-secret";
  SHOP = (await testShop({ quotePrefix: "Q-" })).id;
  buyer = { type: "CUSTOMER", shop: SHOP, customerId: "gid://shopify/Customer/1" };
  await db.staffMember.create({
    data: { shop: SHOP, shopifyUserId: REP, displayName: "Rep", role: "REP", email: "rep@shop.test" },
  });
});

beforeEach(() => enqueueMock.mockClear());

afterAll(async () => {
  await redactShop(SHOP);
  await db.$disconnect();
});

const statusOf = async (promise: Promise<unknown>) => {
  try {
    await promise;
    return 200;
  } catch (error) {
    return (error as { status?: number }).status;
  }
};
const actions = async (quoteId: string) =>
  (await db.auditEvent.findMany({ where: { quoteId }, orderBy: { createdAt: "asc" } })).map((event) => event.action);

// A SENT quote with a draft order in the fake Shopify.
const sentQuote = async (shopify: ReturnType<typeof fakeShopify>) => {
  shopify.drafts.push({
    id: `gid://shopify/DraftOrder/${shopify.drafts.length + 1}`,
    tags: [],
    companyId: "gid://shopify/Company/1",
    locationId: "gid://shopify/CompanyLocation/1",
    input: {},
    invoiceSentAt: null,
    updatedAt: new Date().toISOString(),
  } as (typeof shopify.drafts)[number]);
  return testQuote(SHOP, {
    overrides: { status: "SENT", assignedToUserId: REP, draftOrderId: shopify.drafts.at(-1)!.id },
  });
};

test("unanswered: the buyer's last message, or the note of a quantity request; not once staff wrote after it", () => {
  const buyer = (body: string) => ({ author: "BUYER", body });
  const request = "Other quantities, please:\nBoard: 2 → 3";
  expect(unansweredMessage([])).toBeNull();
  expect(unansweredMessage([buyer("When?")])).toBe("When?");
  expect(unansweredMessage([buyer("When?"), { author: "STAFF", body: "Soon" }])).toBeNull();
  expect(unansweredMessage([buyer(request)])).toBeNull();
  expect(unansweredMessage([buyer(`${request}\n\nBefore February?`)])).toBe("Before February?");
});

test("staff message on a SENT quote: saved, audited, Shopify's invoice email carries it with the quote link", async () => {
  const shopify = fakeShopify();
  const graphql = vi.spyOn(shopify.admin, "graphql");
  const quote = await sentQuote(shopify);

  const result = await postStaffMessage(staff(SHOP, shopify.admin, "REP", REP), quote.id, "  Can you confirm the address?  ");

  expect(result).toEqual({ emailError: null });
  expect(await listMessages(SHOP, quote.id)).toEqual([
    expect.objectContaining({ author: "STAFF", staffUserId: REP, customerId: null, body: "Can you confirm the address?" }),
  ]);
  expect(await actions(quote.id)).toEqual(["quote.message"]);
  const send = graphql.mock.calls.find(([query]) => String(query).includes("VendoraInvoiceSend"));
  const email = (send?.[1] as { variables: { email: { to: string; subject: string; customMessage: string } } }).variables.email;
  expect(email.to).toBe("buyer@example.com");
  expect(email.subject).toBe(`Message about quote Q-${quote.number}`);
  expect(email.customMessage).toMatch(/^Can you confirm the address\?\n\nView the quote and reply: .*\/q\//);
});

test("staff message: not SENT → 409, empty or too long → 400, a viewer may not write", async () => {
  const shopify = fakeShopify();
  const draft = await testQuote(SHOP, { overrides: { status: "DRAFT" } });
  const sent = await sentQuote(shopify);
  const rep = staff(SHOP, shopify.admin, "REP", REP);

  expect(await statusOf(postStaffMessage(rep, draft.id, "hello"))).toBe(409);
  expect(await statusOf(postStaffMessage(rep, sent.id, "   "))).toBe(400);
  expect(await statusOf(postStaffMessage(rep, sent.id, "x".repeat(1001)))).toBe(400);
  expect(await statusOf(postStaffMessage(staff(SHOP, shopify.admin, "VIEWER", 9n), sent.id, "hello"))).toBe(403);
  expect(await listMessages(SHOP, sent.id)).toEqual([]);
});

test("staff message: the email fails (no contact email) → the message stays saved, the error is returned", async () => {
  const shopify = fakeShopify({ contactEmail: null });
  const quote = await sentQuote(shopify);

  const result = await postStaffMessage(staff(SHOP, shopify.admin, "REP", REP), quote.id, "Hello");

  expect(result.emailError).toBe("emailNoAddress");
  expect(await listMessages(SHOP, quote.id)).toHaveLength(1);
  expect(shopify.calls.invoice).toBe(0);
});

test("buyer message: saved, audited, the rep gets a buyerMessage email; closed quote → 409; the 11th in an hour → 429", async () => {
  const shopify = fakeShopify();
  const quote = await sentQuote(shopify);

  await postBuyerMessage(buyer, quote, "Yes, Ottawa.");

  expect(await listMessages(SHOP, quote.id)).toEqual([
    expect.objectContaining({ author: "BUYER", customerId: buyer.customerId, staffUserId: null, body: "Yes, Ottawa." }),
  ]);
  expect(await actions(quote.id)).toEqual(["quote.message"]);
  const emails = enqueueMock.mock.calls.filter(([queue]) => queue === "send-email").map(([, data]) => data);
  expect(emails).toContainEqual(
    expect.objectContaining({ type: "buyerMessage", to: "rep@shop.test", params: expect.objectContaining({ comment: "Yes, Ottawa." }) }),
  );

  expect(await statusOf(postBuyerMessage(buyer, { ...quote, status: "ORDERED" }, "hi"))).toBe(409);
  for (let i = 0; i < 9; i++) await postBuyerMessage(buyer, quote, `more ${i}`);
  expect(await statusOf(postBuyerMessage(buyer, quote, "one too many"))).toBe(429);
});

test("request changes becomes a buyer message in the thread (no second audit entry)", async () => {
  const shopify = fakeShopify();
  const quote = await sentQuote(shopify);

  await customerAction(buyer, ["gid://shopify/Company/1"], quote.id, "changes", "10 more units please");

  expect(await listMessages(SHOP, quote.id)).toEqual([expect.objectContaining({ author: "BUYER", body: "10 more units please" })]);
  expect(await actions(quote.id)).toEqual(["quote.changes_requested"]);
});
