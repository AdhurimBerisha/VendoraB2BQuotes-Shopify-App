import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";
import db from "../db.server";
import { enqueue, getBoss } from "../jobs/queue.server";
import { D } from "../lib/money";
import { quoteTag } from "../shopify/draft-orders.server";
import { fakeShopify } from "../test/fake-shopify";
import { staff, testQuote, testShop } from "../test/factories";
import type { AttentionItem } from "./attention";
import { raise } from "./attention.server";
import { resolveAttention } from "./attention-actions.server";
import { runReconcileShop } from "../jobs/reconcile.server";
import { redactShop } from "./privacy.server";
import { cancelQuote, expireQuote, savePaymentTerms, setPoNumber } from "./quote.server";
import { STALE_MS, SyncInFlight, runSendInvoice, runSync } from "./sync.server";
import { reviseQuote } from "./version.server";
import { processWebhook } from "./webhooks.server";

vi.mock("../jobs/queue.server", () => ({ enqueue: vi.fn(async () => "job-id"), getBoss: vi.fn(async () => ({})) }));
const enqueueMock = vi.mocked(enqueue);

let SHOP: string;

beforeAll(async () => {
  SHOP = (await testShop()).id;
});

beforeEach(() => enqueueMock.mockClear());

afterAll(async () => {
  await redactShop(SHOP);
  await db.$disconnect();
});

// runSync runs inside the sync-draft-order job, so quotes start QUEUED.
const queuedQuote = () => testQuote(SHOP, { overrides: { status: "APPROVED", syncStatus: "QUEUED" } });
const upsert = (quoteId: string, send?: { message: string; versionId?: string }) => ({ shop: SHOP, quoteId, op: "upsert" as const, send });
const load = (id: string) => db.quote.findUniqueOrThrow({ where: { id } });
const codes = (attention: unknown) => ((attention as AttentionItem[] | null) ?? []).map((item) => item.code);
const actions = async (quoteId: string) =>
  (await db.auditEvent.findMany({ where: { quoteId }, orderBy: { createdAt: "asc" } })).map((event) => event.action);

test("quote synced twice at once creates one draft order", async () => {
  const shopify = fakeShopify();
  const quote = await queuedQuote();

  const results = await Promise.allSettled([
    runSync(shopify.admin, upsert(quote.id)),
    runSync(shopify.admin, upsert(quote.id)),
  ]);

  // The loser either sees SYNCING (throws so pg-boss retries) or already SYNCED.
  for (const result of results) {
    if (result.status === "rejected") expect(result.reason).toBeInstanceOf(SyncInFlight);
  }
  expect(shopify.creates()).toBe(1);
  const saved = await load(quote.id);
  expect(saved.syncStatus).toBe("SYNCED");
  expect(saved.draftOrderId).toBe(shopify.drafts[0].id);
  expect(saved.syncedVersionId).toBe(quote.currentVersionId);
});

test("create: input has addresses, tag, purchasing entity and note", async () => {
  const shopify = fakeShopify();
  const quote = await queuedQuote();

  await runSync(shopify.admin, upsert(quote.id));

  const input = shopify.drafts[0].input;
  expect(input.purchasingEntity).toEqual({
    purchasingCompany: {
      companyId: quote.companyId,
      companyLocationId: quote.companyLocationId,
      companyContactId: quote.companyContactId,
    },
  });
  const address = {
    address1: "1 Ship St",
    city: "Toronto",
    zip: "M5V 1A1",
    countryCode: "CA",
    provinceCode: "ON",
    company: "Fake Co",
    firstName: "Ada",
    lastName: "Lovelace King",
  };
  expect(input.shippingAddress).toMatchObject(address);
  expect(input.billingAddress).toMatchObject(address); // no billing address → shipping is used
  expect(input.tags).toEqual([quoteTag(quote.id)]);
  expect(input.note).toBe(`Vendora Q-${quote.number} v1`);
  expect(input.appliedDiscount).toBeUndefined();
  expect((await load(quote.id)).syncStatus).toBe("SYNCED");
});

test("M10.4: payment terms and deposit go to the draft order; net terms get an issue date", async () => {
  const shopify = fakeShopify();
  const net = await testQuote(SHOP, {
    overrides: { status: "APPROVED", syncStatus: "QUEUED", paymentTermsTemplateId: "gid://shopify/PaymentTermsTemplate/4", paymentTermsName: "Net 30", depositPct: 30 },
  });
  const receipt = await testQuote(SHOP, {
    overrides: { status: "APPROVED", syncStatus: "QUEUED", paymentTermsTemplateId: "gid://shopify/PaymentTermsTemplate/1", paymentTermsName: "Due on receipt" },
  });
  const none = await queuedQuote();

  const before = Date.now();
  for (const quote of [net, receipt, none]) await runSync(shopify.admin, upsert(quote.id));

  type TermsInput = { paymentTerms?: { paymentTermsTemplateId: string; paymentSchedules?: { issuedAt: string }[] }; deposit?: unknown };
  const [netInput, receiptInput, noneInput] = shopify.drafts.map((draft) => draft.input as TermsInput);
  expect(netInput.paymentTerms?.paymentTermsTemplateId).toBe("gid://shopify/PaymentTermsTemplate/4");
  expect(Date.parse(netInput.paymentTerms?.paymentSchedules?.[0].issuedAt ?? "")).toBeGreaterThanOrEqual(before - 1000);
  expect(netInput.deposit).toEqual({ percentage: 30 });
  expect(receiptInput.paymentTerms).toEqual({ paymentTermsTemplateId: "gid://shopify/PaymentTermsTemplate/1" });
  expect(receiptInput.deposit).toBeNull(); // clears a deposit set earlier
  expect(noneInput.paymentTerms).toBeUndefined();
  expect(noneInput.deposit).toBeUndefined();
});

test("overrides and discounts are sent; a zero discount is not", async () => {
  const shopify = fakeShopify();
  const quote = await queuedQuote();
  await db.quoteLine.updateMany({
    where: { versionId: quote.currentVersionId! },
    data: { overridePrice: D("9.5"), discountPct: D(0) },
  });
  await db.quoteVersion.update({ where: { id: quote.currentVersionId! }, data: { quoteDiscountPct: D(5) } });

  await runSync(shopify.admin, upsert(quote.id));

  const input = shopify.drafts[0].input as { lineItems: Record<string, unknown>[]; appliedDiscount: unknown };
  expect(input.lineItems[0].priceOverride).toEqual({ amount: "9.50", currencyCode: "USD" });
  expect(input.lineItems[0].appliedDiscount).toBeUndefined();
  expect(input.appliedDiscount).toEqual({ valueType: "PERCENTAGE", value: 5, title: `Quote Q-${quote.number}` });
});

test("a line without an override still sends the quoted catalog price, so Shopify's later price can't change it", async () => {
  const shopify = fakeShopify();
  const quote = await queuedQuote(); // catalogPrice 10, no override

  await runSync(shopify.admin, upsert(quote.id));

  const input = shopify.drafts[0].input as { lineItems: Record<string, unknown>[] };
  expect(input.lineItems[0].priceOverride).toEqual({ amount: "10.00", currencyCode: "USD" });
});

test("B-34: a reached price break is the draft order's unit price, not the catalog price", async () => {
  const shopify = fakeShopify();
  const quote = await queuedQuote(); // catalogPrice 10
  await db.quoteLine.updateMany({
    where: { versionId: quote.currentVersionId! },
    data: { quantity: 10, priceBreaks: [{ minimumQuantity: 10, price: "8" }] },
  });

  await runSync(shopify.admin, upsert(quote.id));

  const input = shopify.drafts[0].input as { lineItems: Record<string, unknown>[] };
  expect(input.lineItems[0].priceOverride).toEqual({ amount: "8.00", currencyCode: "USD" });
});

test("crash after Shopify created the order: retry adopts it, no duplicate", async () => {
  const shopify = fakeShopify();
  shopify.failNext("VendoraDraftOrderCreate", "crashAfterCommit");
  const quote = await queuedQuote();

  await expect(runSync(shopify.admin, upsert(quote.id))).rejects.toThrow("socket hang up");
  // Ambiguous failure: stays SYNCING and an early retry backs off.
  await expect(runSync(shopify.admin, upsert(quote.id))).rejects.toBeInstanceOf(SyncInFlight);

  await db.quote.update({
    where: { id: quote.id },
    data: { syncClaimedAt: new Date(Date.now() - STALE_MS - 1000) },
  });
  await runSync(shopify.admin, upsert(quote.id));

  expect(shopify.creates()).toBe(1);
  expect(shopify.calls.update).toBe(1); // adopted, then filled with the version
  const saved = await load(quote.id);
  expect(saved.syncStatus).toBe("SYNCED");
  expect(saved.draftOrderId).toBe(shopify.drafts[0].id);
  expect(await actions(quote.id)).toEqual(["sync.adopted"]);
});

test("B-1: our tag on another company's draft order: NEEDS_ATTENTION, nothing created or changed", async () => {
  const shopify = fakeShopify();
  const quote = await queuedQuote();
  shopify.seedDraft({
    tags: [quoteTag(quote.id)],
    companyId: "gid://shopify/Company/999",
    locationId: "gid://shopify/CompanyLocation/999",
  });

  await runSync(shopify.admin, upsert(quote.id));

  expect(shopify.creates()).toBe(0);
  expect(shopify.calls.update).toBe(0);
  const saved = await load(quote.id);
  expect(saved.syncStatus).toBe("NEEDS_ATTENTION");
  expect(saved.draftOrderId).toBeNull();
  expect(codes(saved.attention)).toEqual(["TAG_COLLISION"]);
});

test("a synced quote syncs again with an update, not a second draft order", async () => {
  const shopify = fakeShopify();
  const quote = await queuedQuote();
  await runSync(shopify.admin, upsert(quote.id));
  await db.quote.update({ where: { id: quote.id }, data: { syncStatus: "QUEUED" } });

  await runSync(shopify.admin, upsert(quote.id));

  expect(shopify.creates()).toBe(1);
  expect(shopify.calls.update).toBe(1);
});

test("Shopify rejects the input: FAILED with SYNC_FAILED", async () => {
  const shopify = fakeShopify();
  shopify.failNext("VendoraDraftOrderCreate", "userErrors");
  const quote = await queuedQuote();

  await runSync(shopify.admin, upsert(quote.id));

  const saved = await load(quote.id);
  expect(saved.syncStatus).toBe("FAILED");
  expect(saved.syncError).toBe("Variant is invalid");
  expect(codes(saved.attention)).toEqual(["SYNC_FAILED"]);
});

test("Shopify's subtotal differs by 1.00: PRICE_MISMATCH and no invoice queued", async () => {
  const shopify = fakeShopify({ subtotal: "1.00" });
  const quote = await queuedQuote();

  await runSync(shopify.admin, upsert(quote.id, { message: "Hi" }));

  const saved = await load(quote.id);
  expect(saved.syncStatus).toBe("NEEDS_ATTENTION");
  expect(saved.draftOrderId).not.toBeNull();
  expect(codes(saved.attention)).toEqual(["PRICE_MISMATCH"]);
  expect(enqueueMock).not.toHaveBeenCalled();
});

test("sync with send queues the invoice for this version", async () => {
  const shopify = fakeShopify();
  const quote = await queuedQuote();

  await runSync(shopify.admin, upsert(quote.id, { message: "Hi" }));

  expect(enqueueMock).toHaveBeenCalledWith(
    "send-invoice",
    { shop: SHOP, quoteId: quote.id, versionId: quote.currentVersionId, message: "Hi" },
    expect.objectContaining({ singletonKey: quote.currentVersionId }),
  );
});

test("another shop cannot sync the quote", async () => {
  const shopify = fakeShopify();
  const quote = await queuedQuote();

  await expect(runSync(shopify.admin, { ...upsert(quote.id), shop: "other-shop.myshopify.com" })).rejects.toThrow();

  expect(shopify.creates()).toBe(0);
  expect((await load(quote.id)).syncStatus).toBe("QUEUED");
});

test("a quote that isn't QUEUED is never synced without going through the queue", async () => {
  const shopify = fakeShopify();
  const quote = await testQuote(SHOP); // syncStatus NONE

  await runSync(shopify.admin, upsert(quote.id));

  expect(shopify.creates()).toBe(0);
  expect((await load(quote.id)).syncStatus).toBe("NONE");
});

test("cancel: the delete job removes the draft order", async () => {
  const shopify = fakeShopify();
  const quote = await queuedQuote();
  await runSync(shopify.admin, upsert(quote.id));

  await cancelQuote(staff(SHOP, shopify.admin), quote.id, "customer went elsewhere");
  expect(enqueueMock).toHaveBeenCalledWith(
    "sync-draft-order",
    { shop: SHOP, quoteId: quote.id, op: "delete" },
    expect.objectContaining({ singletonKey: `${quote.id}:delete` }),
  );
  await runSync(shopify.admin, { shop: SHOP, quoteId: quote.id, op: "delete" });

  expect(shopify.calls.delete).toBe(1);
  expect(shopify.drafts).toHaveLength(0);
  const saved = await load(quote.id);
  expect(saved.status).toBe("CANCELLED");
  expect(saved.draftOrderId).toBeNull();
  expect(saved.syncStatus).toBe("NONE");
});

test("cancelled while the first sync creates the draft order: the sync queues its delete", async () => {
  const shopify = fakeShopify();
  const quote = await queuedQuote();
  const graphql = shopify.admin.graphql;
  shopify.admin.graphql = (async (query: string, options?: Parameters<typeof graphql>[1]) => {
    const response = await graphql(query, options);
    // The cancel lands after Shopify created the draft order, before the sync saved its id.
    if (query.includes("VendoraDraftOrderCreate")) await cancelQuote(staff(SHOP, shopify.admin), quote.id);
    return response;
  }) as typeof graphql;

  await runSync(shopify.admin, upsert(quote.id));

  const saved = await load(quote.id);
  expect(saved.status).toBe("CANCELLED");
  expect(saved.draftOrderId).toBe(shopify.drafts[0].id);
  expect(saved.syncStatus).toBe("QUEUED");
  expect(enqueueMock.mock.calls.map(([name, data]) => [name, data])).toEqual([
    ["sync-draft-order", { shop: SHOP, quoteId: quote.id, op: "delete" }],
  ]);
  await runSync(shopify.admin, { shop: SHOP, quoteId: quote.id, op: "delete" });
  expect(shopify.drafts).toHaveLength(0);
});

test("a successful sync clears its own items, not one raised while it ran", async () => {
  const shopify = fakeShopify();
  const quote = await queuedQuote();
  await db.$transaction((tx) => raise(tx, SHOP, quote.id, { code: "SYNC_FAILED", message: "earlier" }));
  const graphql = shopify.admin.graphql;
  shopify.admin.graphql = (async (query: string, options?: Parameters<typeof graphql>[1]) => {
    const response = await graphql(query, options);
    // The buyer asks for changes while Shopify creates the draft order.
    if (query.includes("VendoraDraftOrderCreate")) {
      await db.$transaction((tx) => raise(tx, SHOP, quote.id, { code: "CHANGES_REQUESTED", message: "more" }));
    }
    return response;
  }) as typeof graphql;

  await runSync(shopify.admin, upsert(quote.id));

  expect(codes((await load(quote.id)).attention)).toEqual(["CHANGES_REQUESTED"]);
});

test("two items raised at once are both kept", async () => {
  const quote = await queuedQuote();
  await Promise.all(
    (["PRODUCT_DELETED", "ORDER_ON_CLOSED_QUOTE"] as const).map((code) =>
      db.$transaction((tx) => raise(tx, SHOP, quote.id, { code })),
    ),
  );
  expect(codes((await load(quote.id)).attention).sort()).toEqual(["ORDER_ON_CLOSED_QUOTE", "PRODUCT_DELETED"]);
});

test("an upsert that claims a cancelled quote deletes instead", async () => {
  const shopify = fakeShopify();
  const quote = await queuedQuote();
  await runSync(shopify.admin, upsert(quote.id));
  await db.quote.update({ where: { id: quote.id }, data: { status: "CANCELLED", syncStatus: "QUEUED" } });

  await runSync(shopify.admin, upsert(quote.id));

  expect(shopify.calls.update).toBe(0);
  expect(shopify.drafts).toHaveLength(0);
});

test("Retry (an upsert) on a declined quote whose delete failed deletes, never re-creates", async () => {
  const shopify = fakeShopify();
  const quote = await queuedQuote();
  await runSync(shopify.admin, upsert(quote.id));
  await db.quote.update({ where: { id: quote.id }, data: { status: "DECLINED", syncStatus: "QUEUED" } });

  await runSync(shopify.admin, upsert(quote.id));

  expect(shopify.calls.update).toBe(0);
  expect(shopify.drafts).toHaveLength(0);
});

// send-invoice: an APPROVED quote whose version is synced to a draft order.
const syncedApprovedQuote = async (shopify: ReturnType<typeof fakeShopify>) => {
  const quote = await testQuote(SHOP, { overrides: { status: "APPROVED" } });
  const draft = shopify.seedDraft({ tags: [quoteTag(quote.id)], companyId: quote.companyId, locationId: quote.companyLocationId });
  await db.quote.update({ where: { id: quote.id }, data: { draftOrderId: draft.id, syncStatus: "SYNCED" } });
  return { shop: SHOP, quoteId: quote.id, versionId: quote.currentVersionId!, message: "Hi" };
};

test("send-invoice: one invoice, quote SENT", async () => {
  const shopify = fakeShopify();
  const job = await syncedApprovedQuote(shopify);

  await runSendInvoice(shopify.admin, job);

  expect(shopify.calls.invoice).toBe(1);
  const saved = await load(job.quoteId);
  expect(saved.status).toBe("SENT");
  expect(saved.invoiceSentVersionId).toBe(job.versionId);
});

test("send-invoice: the message is in the thread once, by who sent it; no message → nothing in the thread", async () => {
  const shopify = fakeShopify();
  const job = await syncedApprovedQuote(shopify);
  await runSendInvoice(shopify.admin, { ...job, message: " Yes, before February ", by: "7" });
  await runSendInvoice(shopify.admin, { ...job, message: " Yes, before February ", by: "7" });
  expect(await db.quoteMessage.findMany({ where: { quoteId: job.quoteId } })).toEqual([
    expect.objectContaining({ author: "STAFF", staffUserId: 7n, body: "Yes, before February" }),
  ]);

  const silent = await syncedApprovedQuote(shopify);
  await runSendInvoice(shopify.admin, { ...silent, message: "" });
  expect(await db.quoteMessage.count({ where: { quoteId: silent.quoteId } })).toBe(0);
});

test("send-invoice: from version 2 the subject says so; the link text offers changes and the link is short", async () => {
  const shopify = fakeShopify();
  const graphql = vi.spyOn(shopify.admin, "graphql");
  const job = await syncedApprovedQuote(shopify);
  await db.quoteVersion.update({ where: { id: job.versionId }, data: { versionNumber: 2 } });
  await runSendInvoice(shopify.admin, job);
  const send = graphql.mock.calls.find(([query]) => String(query).includes("VendoraInvoiceSend"));
  const { email } = (send?.[1] as unknown as { variables: { email: { subject: string; customMessage: string } } }).variables;
  expect(email.subject).toMatch(/^Quote Q-\d+ – version 2$/);
  expect(email.customMessage).toMatch(/^Hi\n\nNot ready to confirm\? .*ask for changes.*: \S*\/q\/\S{1,120}$/);
});

test("send-invoice runs twice: one invoice", async () => {
  const shopify = fakeShopify();
  const job = await syncedApprovedQuote(shopify);

  await runSendInvoice(shopify.admin, job);
  await runSendInvoice(shopify.admin, job);

  expect(shopify.calls.invoice).toBe(1);
});

test("send-invoice crashes after Shopify sent it: the retry doesn't send again", async () => {
  const crashing = fakeShopify();
  const job = await syncedApprovedQuote(crashing);
  crashing.failNext("VendoraInvoiceSend", "crashAfterCommit");

  await expect(runSendInvoice(crashing.admin, job)).rejects.toThrow("socket hang up");
  expect((await load(job.quoteId)).status).toBe("APPROVED");
  await runSendInvoice(crashing.admin, job);

  expect(crashing.calls.invoice).toBe(1);
  expect((await load(job.quoteId)).status).toBe("SENT");
});

test("send-invoice: contact without email → INVOICE_FAILED, stays APPROVED", async () => {
  const shopify = fakeShopify({ contactEmail: null });
  const job = await syncedApprovedQuote(shopify);

  await runSendInvoice(shopify.admin, job);

  expect(shopify.calls.invoice).toBe(0);
  const saved = await load(job.quoteId);
  expect(saved.status).toBe("APPROVED");
  expect(saved.invoiceSentVersionId).toBeNull();
  expect(codes(saved.attention)).toEqual(["INVOICE_FAILED"]);
  expect(await db.quoteMessage.count({ where: { quoteId: job.quoteId } })).toBe(0); // the buyer didn't get it

  // "Send again" sends the same message.
  await resolveAttention(staff(SHOP, shopify.admin), job.quoteId, "INVOICE_FAILED", "retrySend");
  expect(enqueueMock).toHaveBeenLastCalledWith(
    "sync-draft-order",
    expect.objectContaining({ send: { message: "Hi", versionId: job.versionId, by: "1" } }),
    expect.anything(),
  );
});

// Overlapping actions (bug hunt round 5).
// Names only: printing a call's transaction client on a failed expect hangs vitest.
const jobNames = () => enqueueMock.mock.calls.map(([name]) => name);

// Runs `during` once, right after Shopify answered the next `operation`.
const interrupt = (shopify: ReturnType<typeof fakeShopify>, operation: string, during: () => Promise<unknown>) => {
  const graphql = shopify.admin.graphql;
  let ran = false;
  shopify.admin.graphql = (async (query: string, options?: Parameters<typeof graphql>[1]) => {
    const response = await graphql(query, options);
    if (!ran && query.includes(operation)) {
      ran = true;
      await during();
    }
    return response;
  }) as typeof graphql;
};
const syncedQuote = async (shopify: ReturnType<typeof fakeShopify>, status = "SENT") => {
  // Each fake numbers its draft orders from 1: release the ids earlier tests used, webhooks look quotes up by them.
  await db.quote.updateMany({ where: { shop: SHOP }, data: { draftOrderId: null } });
  const quote = await queuedQuote();
  await runSync(shopify.admin, upsert(quote.id));
  return db.quote.update({ where: { id: quote.id }, data: { status } });
};
const paidPayload = (draftOrderId: string) => ({
  id: Number(draftOrderId.split("/").pop()),
  status: "completed",
  order_id: 77,
  updated_at: new Date(Date.now() + 60_000).toISOString(),
  line_items: [],
});

test("paid just before a cancel: the completed draft order is kept, the order linked, managers told once", async () => {
  const shopify = fakeShopify();
  const quote = await syncedQuote(shopify);
  shopify.completeDraft(quote.draftOrderId!, "gid://shopify/Order/77"); // its webhook hasn't arrived yet
  await cancelQuote(staff(SHOP, shopify.admin), quote.id);
  enqueueMock.mockClear();

  await runSync(shopify.admin, { shop: SHOP, quoteId: quote.id, op: "delete" });
  await processWebhook("DRAFT_ORDERS_UPDATE", SHOP, paidPayload(quote.draftOrderId!));

  expect(shopify.calls.delete).toBe(0); // Shopify would delete even a completed one
  const saved = await load(quote.id);
  expect(saved).toMatchObject({ status: "CANCELLED", orderId: "gid://shopify/Order/77", draftOrderId: quote.draftOrderId, syncStatus: "SYNCED" });
  expect(codes(saved.attention)).toEqual(["ORDER_ON_CLOSED_QUOTE"]);
});

test("paid, expired and revised before the delete ran: the draft order is kept and the webhook marks it ORDERED", async () => {
  const shopify = fakeShopify();
  const quote = await syncedQuote(shopify);
  shopify.completeDraft(quote.draftOrderId!, "gid://shopify/Order/77");
  await db.quote.update({ where: { id: quote.id }, data: { status: "EXPIRED", syncStatus: "QUEUED" } });
  await reviseQuote(staff(SHOP, shopify.admin), quote.id);

  await runSync(shopify.admin, { shop: SHOP, quoteId: quote.id, op: "delete" });
  await processWebhook("DRAFT_ORDERS_UPDATE", SHOP, paidPayload(quote.draftOrderId!));

  expect(await load(quote.id)).toMatchObject({ status: "ORDERED", currentVersionId: quote.currentVersionId });
});

test("overwrite while a revision is open restores the sent version, never the unapproved draft", async () => {
  const shopify = fakeShopify();
  const quote = await syncedQuote(shopify);
  const draft = await reviseQuote(staff(SHOP, shopify.admin), quote.id);
  await db.quoteLine.updateMany({ where: { versionId: draft.id }, data: { overridePrice: D(1) } });
  await db.quote.update({ where: { id: quote.id }, data: { syncStatus: "QUEUED", paymentTermsTemplateId: "gid://shopify/PaymentTermsTemplate/4" } });

  await runSync(shopify.admin, upsert(quote.id));

  const input = shopify.drafts[0].input as { note: string; lineItems: { priceOverride: { amount: string } }[]; paymentTerms?: unknown };
  expect(input.note).toMatch(/ v1$/);
  expect(Number(input.lineItems[0].priceOverride.amount)).toBe(10);
  expect(input.paymentTerms).toBeUndefined(); // the revision's terms aren't approved either
  expect(await load(quote.id)).toMatchObject({ syncStatus: "SYNCED", syncedVersionId: quote.currentVersionId, currentVersionId: draft.id });
});

test("revised after Send, before the sync ran: nothing goes to Shopify, no invoice", async () => {
  const shopify = fakeShopify();
  const quote = await queuedQuote();
  await reviseQuote(staff(SHOP, shopify.admin), quote.id);
  enqueueMock.mockClear();

  await runSync(shopify.admin, upsert(quote.id, { message: "Hi" }));

  expect(shopify.creates()).toBe(0);
  expect((await load(quote.id)).syncStatus).toBe("NONE");
  expect(jobNames()).toEqual([]);
});

test("Send was for v1 but v2 is approved by the time it runs: synced, not emailed", async () => {
  const shopify = fakeShopify();
  const quote = await queuedQuote();
  const next = await reviseQuote(staff(SHOP, shopify.admin), quote.id);
  await db.quote.update({ where: { id: quote.id }, data: { status: "APPROVED" } });
  enqueueMock.mockClear();

  await runSync(shopify.admin, upsert(quote.id, { message: "Hi", versionId: quote.currentVersionId! }));

  expect((await load(quote.id)).syncedVersionId).toBe(next.id);
  expect(jobNames()).toEqual([]);
});

test("a sync that runs after the quote was paid does nothing and raises nothing", async () => {
  const shopify = fakeShopify();
  const quote = await syncedQuote(shopify);
  await db.quote.update({ where: { id: quote.id }, data: { status: "ORDERED", syncStatus: "QUEUED" } });

  await runSync(shopify.admin, upsert(quote.id));

  expect(shopify.calls.update).toBe(0);
  expect(await load(quote.id)).toMatchObject({ syncStatus: "SYNCED", attention: null });
});

test("paid while a sync runs: Shopify's refusal isn't a sync problem, before or after the webhook", async () => {
  for (const webhookFirst of [true, false]) {
    const shopify = fakeShopify();
    const quote = await syncedQuote(shopify, "APPROVED");
    await db.quote.update({ where: { id: quote.id }, data: { syncStatus: "QUEUED" } });
    const pay = () => processWebhook("DRAFT_ORDERS_UPDATE", SHOP, paidPayload(quote.draftOrderId!));
    if (webhookFirst) interrupt(shopify, "companyLocation(", pay);
    shopify.failNext("VendoraDraftOrderUpdate", "userErrors");

    await runSync(shopify.admin, upsert(quote.id));
    if (!webhookFirst) await pay();

    expect(await load(quote.id)).toMatchObject({ status: "ORDERED", syncStatus: "SYNCED", attention: null });
  }
});

test("cancelled while a sync runs that Shopify then refuses: the draft order is still deleted, no sync problem", async () => {
  const shopify = fakeShopify();
  const quote = await syncedQuote(shopify, "APPROVED");
  await db.quote.update({ where: { id: quote.id }, data: { syncStatus: "QUEUED" } });
  interrupt(shopify, "companyLocation(", () => cancelQuote(staff(SHOP, shopify.admin), quote.id));
  shopify.failNext("VendoraDraftOrderUpdate", "userErrors");

  await runSync(shopify.admin, upsert(quote.id));
  await runSync(shopify.admin, { shop: SHOP, quoteId: quote.id, op: "delete" });

  expect(shopify.calls.delete).toBe(1);
  expect(await load(quote.id)).toMatchObject({ status: "CANCELLED", syncStatus: "NONE", draftOrderId: null, attention: null });
});

test("a PO number saved while a sync runs reaches the draft order, and the invoice waits for it", async () => {
  const shopify = fakeShopify();
  const quote = await queuedQuote();
  interrupt(shopify, "VendoraDraftOrderCreate", () => setPoNumber(staff(SHOP, shopify.admin), quote.id, "PO-9"));

  await runSync(shopify.admin, upsert(quote.id, { message: "Hi" }));
  const jobs = enqueueMock.mock.calls.filter(([name]) => name === "sync-draft-order" || name === "send-invoice");
  expect(jobs.map(([name]) => name)).toEqual(["sync-draft-order"]);
  await runSync(shopify.admin, jobs[0][1] as Parameters<typeof runSync>[1]);

  expect(shopify.drafts).toHaveLength(1);
  expect(shopify.drafts[0].input.poNumber).toBe("PO-9");
  expect(jobNames().filter((name) => name === "send-invoice")).toHaveLength(1);
});

test("a draft order made again gives the sent quote its new checkout link", async () => {
  const shopify = fakeShopify();
  shopify.seedDraft({ tags: [], companyId: "x", locationId: "x", lines: [] });
  const quote = await testQuote(SHOP, { overrides: { status: "SENT", syncStatus: "QUEUED", invoiceUrl: "https://shop.test/invoices/deleted" } });

  await runSync(shopify.admin, upsert(quote.id));

  expect((await load(quote.id)).invoiceUrl).toBe("https://shop.test/invoices/2");
});

test("an expiry extended while the hourly job runs is respected", async () => {
  const quote = await testQuote(SHOP, { overrides: { status: "SENT", expiresAt: new Date(Date.now() - 1000) } });
  vi.mocked(getBoss).mockImplementationOnce((async () => {
    await db.quote.update({ where: { id: quote.id }, data: { expiresAt: new Date(Date.now() + 86_400_000) } });
    return {};
  }) as unknown as typeof getBoss);

  expect(await expireQuote(SHOP, quote.id)).toBe(false);
  expect((await load(quote.id)).status).toBe("SENT");
});

test("revising an expired quote gives it a new expiry; a date still ahead stays", async () => {
  const ahead = new Date(Date.now() + 5 * 86_400_000);
  for (const expiresAt of [new Date(Date.now() - 1000), ahead]) {
    const quote = await testQuote(SHOP, { overrides: { status: "EXPIRED", expiresAt } });
    await reviseQuote(staff(SHOP, fakeShopify().admin), quote.id);
    const saved = await load(quote.id);
    if (expiresAt === ahead) expect(saved.expiresAt).toEqual(ahead);
    else expect(saved.expiresAt!.getTime()).toBeGreaterThan(Date.now() + 86_400_000);
  }
});

// Changes the quote in a transaction that is still open while `action` starts.
const whileLocked = async (quoteId: string, data: Parameters<typeof db.quote.update>[0]["data"], action: () => Promise<unknown>) => {
  let started: Promise<unknown> = Promise.resolve();
  await db.$transaction(async (tx) => {
    await tx.quote.update({ where: { id: quoteId }, data });
    started = action().then(() => "done", (error: unknown) => error);
    await new Promise((resolve) => setTimeout(resolve, 400));
  });
  return started;
};

test("payment terms saved while someone submits don't change the submitted quote", async () => {
  const quote = await testQuote(SHOP);
  const terms = { templateId: "gid://shopify/PaymentTermsTemplate/4", depositPct: null };
  const result = await whileLocked(quote.id, { status: "PENDING_APPROVAL" }, () =>
    savePaymentTerms(staff(SHOP, fakeShopify().admin), quote.id, terms),
  );
  expect(result).toMatchObject({ key: "quote.errors.termsLocked" });
  expect((await load(quote.id)).paymentTermsTemplateId).toBeNull();
});

test("paid at the moment staff revise: ORDERED on the version that was paid", async () => {
  const shopify = fakeShopify();
  const quote = await syncedQuote(shopify);
  const revision = await db.quoteVersion.create({ data: { quoteId: quote.id, versionNumber: 2 } });
  await whileLocked(quote.id, { status: "DRAFT", currentVersionId: revision.id }, () =>
    processWebhook("DRAFT_ORDERS_UPDATE", SHOP, paidPayload(quote.draftOrderId!)),
  );
  expect(await load(quote.id)).toMatchObject({ status: "ORDERED", currentVersionId: quote.currentVersionId });
});

test("Shopify took v2 but the answer was lost, then the buyer paid: ORDERED on v2, by webhook or reconcile", async () => {
  for (const via of ["webhook", "reconcile"]) {
    const shopify = fakeShopify();
    const quote = await syncedQuote(shopify);
    const v2 = await reviseQuote(staff(SHOP, shopify.admin), quote.id);
    await db.quote.update({ where: { id: quote.id }, data: { status: "APPROVED", syncStatus: "QUEUED" } });
    shopify.failNext("VendoraDraftOrderUpdate", "crashAfterCommit");
    await expect(runSync(shopify.admin, upsert(quote.id))).rejects.toThrow("socket hang up");
    expect((await load(quote.id)).syncedVersionId).toBe(quote.currentVersionId); // still v1 here

    if (via === "webhook") {
      const note = shopify.drafts[0].input.note as string;
      await processWebhook("DRAFT_ORDERS_UPDATE", SHOP, { ...paidPayload(quote.draftOrderId!), note });
    } else {
      shopify.completeDraft(quote.draftOrderId!, "gid://shopify/Order/77");
      await db.quote.update({ where: { id: quote.id }, data: { syncStatus: "NEEDS_ATTENTION" } }); // the sync gave up
      await runReconcileShop(SHOP, { getAdmin: async () => shopify.admin });
    }

    expect(await load(quote.id)).toMatchObject({ status: "ORDERED", currentVersionId: v2.id, syncedVersionId: v2.id });
  }
});

test("the create's answer was lost, then the quote was cancelled: the retry finds and deletes the draft order", async () => {
  const shopify = fakeShopify();
  const quote = await queuedQuote();
  shopify.failNext("VendoraDraftOrderCreate", "crashAfterCommit");
  await expect(runSync(shopify.admin, upsert(quote.id))).rejects.toThrow("socket hang up");
  await cancelQuote(staff(SHOP, shopify.admin), quote.id);
  expect(shopify.drafts).toHaveLength(1);
  await db.quote.update({ where: { id: quote.id }, data: { syncClaimedAt: new Date(Date.now() - STALE_MS - 1000) } });

  await runSync(shopify.admin, upsert(quote.id));

  expect(shopify.drafts).toHaveLength(0);
  expect(await load(quote.id)).toMatchObject({ status: "CANCELLED", syncStatus: "NONE", draftOrderId: null });
});

test("a PO number Shopify didn't take is undone, so the next try sends it", async () => {
  const shopify = fakeShopify();
  const quote = await syncedQuote(shopify);
  await setPoNumber(staff(SHOP, shopify.admin), quote.id, "PO-1");
  shopify.failNext("VendoraDraftOrderUpdate", "network");

  await expect(setPoNumber(staff(SHOP, shopify.admin), quote.id, "PO-2")).rejects.toThrow();
  expect((await load(quote.id)).poNumber).toBe("PO-1");

  await setPoNumber(staff(SHOP, shopify.admin), quote.id, "PO-2");
  expect((await load(quote.id)).poNumber).toBe("PO-2");
  expect(shopify.drafts[0].input.poNumber).toBe("PO-2");
});
