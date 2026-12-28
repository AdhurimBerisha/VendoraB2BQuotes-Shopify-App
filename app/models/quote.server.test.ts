import { afterAll, beforeAll, expect, test, vi } from "vitest";
import type { Prisma } from "@prisma/client";
import db from "../db.server";
import { ConflictError, ForbiddenError, NotFoundError, UserError } from "../lib/errors";
import { D } from "../lib/money";
import { fakeShopify } from "../test/fake-shopify";
import { staff, testQuote, testShop } from "../test/factories";
import { redactShop } from "./privacy.server";
import {
  assignQuote,
  bulkQuoteAction,
  createQuote,
  getQuote,
  listFiltersSchema,
  listQuotes,
  locationTerms,
  savePaymentTerms,
  setExpiry,
  setPoNumber,
  transition,
  viewFilters,
  viewQuery,
} from "./quote.server";
import { saveDraftLines } from "./version.server";

let SHOP: string;
const shopify = fakeShopify({
  variants: {
    "gid://shopify/ProductVariant/1": { price: "10.00" },
    "gid://shopify/ProductVariant/2": { price: "25.50" },
  },
});
const actor = () => staff(SHOP, shopify.admin);

beforeAll(async () => {
  SHOP = (await testShop()).id;
});

afterAll(async () => {
  await redactShop(SHOP);
  await db.$disconnect();
});

// Catalog prices come from the fake: variant 1 = 10.00, variant 2 = 25.50.
const line = (n: number, quantity: number) => ({
  variantId: `gid://shopify/ProductVariant/${n}`,
  quantity,
});

test("20 quotes created at once get numbers 1001…1020, no duplicates", async () => {
  const quotes = await Promise.all(
    Array.from({ length: 20 }, () =>
      createQuote(actor(), { locationId: "gid://shopify/CompanyLocation/1" }),
    ),
  );

  const numbers = quotes.map((quote) => quote.number).sort((a, b) => a - b);
  expect(numbers).toEqual(Array.from({ length: 20 }, (_, i) => 1001 + i));
  // Company, contact and currency come from Shopify.
  expect(quotes[0]).toMatchObject({
    companyId: "gid://shopify/Company/1",
    companyContactId: "gid://shopify/CompanyContact/1",
    contactCustomerId: "gid://shopify/Customer/1",
    currencyCode: "USD",
    status: "DRAFT",
  });
});

test("a company without a main contact can't get a quote", async () => {
  const noContact = fakeShopify({
    location: {
      id: "gid://shopify/CompanyLocation/2",
      name: "Main",
      currency: "USD",
      company: { id: "gid://shopify/Company/2", name: "Powderbound", mainContact: null },
    },
  });

  await expect(
    createQuote(staff(SHOP, noContact.admin), { locationId: "gid://shopify/CompanyLocation/2" }),
  ).rejects.toMatchObject({ key: "quote.errors.noMainContact" });
});

test("transition from the wrong status throws ConflictError", async () => {
  const quote = await testQuote(SHOP); // DRAFT

  await expect(
    db.$transaction((tx) => transition(tx, SHOP, quote.id, "approve", "APPROVED")),
  ).rejects.toBeInstanceOf(ConflictError);
  await db.$transaction((tx) => transition(tx, SHOP, quote.id, "submit", "PENDING_APPROVAL"));

  expect((await getQuote(SHOP, quote.id)).status).toBe("PENDING_APPROVAL");
});

test("another shop can't read the quote", async () => {
  const quote = await testQuote(SHOP);

  await expect(getQuote("other-shop.myshopify.com", quote.id)).rejects.toBeInstanceOf(
    NotFoundError,
  );
});

test("saving with a stale lockVersion is rejected", async () => {
  const quote = await testQuote(SHOP);
  await saveDraftLines(actor(), quote.id, 0, [line(1, 1)], null);

  await expect(
    saveDraftLines(actor(), quote.id, 0, [line(1, 2)], null),
  ).rejects.toMatchObject({ key: "quote.errors.changedByOther" });
});

test("two saves with the same lockVersion at once: one wins, lines are the winner's", async () => {
  const quote = await testQuote(SHOP);

  const results = await Promise.allSettled([
    saveDraftLines(actor(), quote.id, 0, [line(1, 3)], null),
    saveDraftLines(actor(), quote.id, 0, [line(2, 7)], null),
  ]);

  expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
  const loser = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
  expect(loser.reason).toMatchObject({ key: "quote.errors.changedByOther" });
  const winner = results[0].status === "fulfilled" ? line(1, 3) : line(2, 7);
  const reloaded = await getQuote(SHOP, quote.id);
  expect(reloaded.lockVersion).toBe(1);
  expect(reloaded.currentVersion!.lines.map((l) => ({ variantId: l.variantId, quantity: l.quantity }))).toEqual([winner]);
});

test("a locked version can't be edited", async () => {
  const quote = await testQuote(SHOP);
  await db.quoteVersion.update({
    where: { id: quote.currentVersionId! },
    data: { lockedAt: new Date() },
  });

  await expect(
    saveDraftLines(actor(), quote.id, 0, [line(1, 1)], null),
  ).rejects.toMatchObject({ key: "quote.errors.versionLocked" });
});

test("totals: 10 % line discount, price override, 5 % quote discount", async () => {
  const { id } = await createQuote(actor(), { locationId: "gid://shopify/CompanyLocation/1" });

  await saveDraftLines(
    actor(),
    id,
    0,
    [
      { ...line(1, 3), discountPct: D(10) }, // 30.00 − 10 % = 27.00
      { ...line(2, 2), overridePrice: D("24.00") }, // 2 × 24.00 = 48.00
    ],
    D(5), // 75.00 − 3.75
  );

  const version = (await getQuote(SHOP, id)).currentVersion!;
  expect(version.lines.map((l) => l.lineTotal.toFixed(2))).toEqual(["27.00", "48.00"]);
  expect(version.listTotal.toFixed(2)).toBe("81.00"); // 30.00 + 51.00
  expect(version.subtotal.toFixed(2)).toBe("75.00");
  expect(version.total.toFixed(2)).toBe("71.25");
  expect(version.discountTotal.toFixed(2)).toBe("9.75");

  const actions = (await db.auditEvent.findMany({ where: { shop: SHOP, quoteId: id } })).map(
    (event) => event.action,
  );
  expect(actions).toEqual(expect.arrayContaining(["quote.created", "quote.lines_saved"]));
});

test("lines are priced from Shopify: price break, title, problems", async () => {
  const priced = fakeShopify({
    variants: {
      "gid://shopify/ProductVariant/3": {
        price: "50.00",
        priceBreaks: [
          { minimumQuantity: 10, price: "45.00" },
          { minimumQuantity: 20, price: "40.00" },
        ],
      },
      "gid://shopify/ProductVariant/4": {
        price: "5.00",
        quantityRule: { minimum: 5, maximum: null, increment: 5 },
        inventoryQuantity: 2,
      },
      "gid://shopify/ProductVariant/5": { price: "7.00", currencyCode: "CAD", status: "DRAFT" },
    },
  });
  const { id } = await createQuote(staff(SHOP, priced.admin), {
    locationId: "gid://shopify/CompanyLocation/1",
  });

  await saveDraftLines(
    staff(SHOP, priced.admin),
    id,
    0,
    [line(3, 20), line(4, 7), line(5, 1)],
    null,
  );

  const lines = (await getQuote(SHOP, id)).currentVersion!.lines;
  expect(
    lines.map((l) => [l.titleSnapshot, l.catalogPrice.toFixed(2), l.lineTotal.toFixed(2), l.problems]),
  ).toEqual([
    ["Product 3", "50.00", "800.00", null], // 20 × 40.00 break
    ["Product 4", "5.00", "35.00", ["QTY_NOT_INCREMENT", "OUT_OF_STOCK"]],
    ["Product 5", "7.00", "7.00", ["PRODUCT_NOT_ACTIVE", "CURRENCY_MISMATCH"]],
  ]);
  // M12.3: Shopify's breaks are stored with the line, so the quoted unit price can be shown and sent.
  expect(lines[0].priceBreaks).toEqual([
    { minimumQuantity: 10, price: "45" },
    { minimumQuantity: 20, price: "40" },
  ]);
  expect(lines[0].ownPriceBreaks).toBe(false);
  expect(lines[1].priceBreaks).toBeNull();
});

test("M12.3: own price breaks replace Shopify's; an override drops Shopify's", async () => {
  const priced = fakeShopify({
    variants: {
      "gid://shopify/ProductVariant/3": { price: "50.00", priceBreaks: [{ minimumQuantity: 10, price: "45.00" }] },
    },
  });
  const { id } = await createQuote(staff(SHOP, priced.admin), { locationId: "gid://shopify/CompanyLocation/1" });

  await saveDraftLines(
    staff(SHOP, priced.admin),
    id,
    0,
    [{ ...line(3, 25), priceBreaks: [{ minimumQuantity: 20, price: D("38") }, { minimumQuantity: 5, price: D("44") }] }],
    null,
  );
  let [saved] = (await getQuote(SHOP, id)).currentVersion!.lines;
  expect(saved.lineTotal.toFixed(2)).toBe("950.00"); // 25 × 38
  expect(saved.priceBreaks).toEqual([
    { minimumQuantity: 5, price: "44" },
    { minimumQuantity: 20, price: "38" },
  ]);
  expect(saved.ownPriceBreaks).toBe(true);

  await saveDraftLines(staff(SHOP, priced.admin), id, 1, [{ ...line(3, 25), overridePrice: D("48") }], null);
  [saved] = (await getQuote(SHOP, id)).currentVersion!.lines;
  expect(saved.lineTotal.toFixed(2)).toBe("1200.00"); // 25 × 48, Shopify's 45 break not applied
  expect(saved.priceBreaks).toBeNull();
});

test("M12.4: line types are stored, the default choice is selected, totals count only chosen lines", async () => {
  const { id } = await createQuote(actor(), { locationId: "gid://shopify/CompanyLocation/1" });

  await saveDraftLines(
    actor(),
    id,
    0,
    [
      line(1, 3), // required: 30.00
      { ...line(2, 1), choice: "OPTIONAL" }, // 25.50, out until the buyer picks it
      { custom: { title: "Standard freight", price: D("5") }, quantity: 1, choice: "A" }, // first of A: in
      { custom: { title: "Express freight", price: D("15") }, quantity: 1, choice: "A" },
    ],
    null,
  );

  const version = (await getQuote(SHOP, id)).currentVersion!;
  expect(version.lines.map((l) => [l.choice, l.selected])).toEqual([
    [null, true],
    ["OPTIONAL", false],
    ["A", true],
    ["A", false],
  ]);
  expect(version.total.toFixed(2)).toBe("35.00"); // 30.00 + 5.00
  expect(version.listTotal.toFixed(2)).toBe("35.00");
});

test("M12.4: a group of one line, or only optional lines, is refused", async () => {
  const { id } = await createQuote(actor(), { locationId: "gid://shopify/CompanyLocation/1" });
  await expect(saveDraftLines(actor(), id, 0, [line(1, 1), { ...line(2, 1), choice: "B" }], null)).rejects.toMatchObject({
    key: "quote.errors.groupTooSmall",
  });
  await expect(saveDraftLines(actor(), id, 0, [{ ...line(1, 1), choice: "OPTIONAL" }], null)).rejects.toMatchObject({
    key: "quote.errors.allOptional",
  });
});

test("a deleted variant is rejected and nothing is saved", async () => {
  const quote = await testQuote(SHOP);

  await expect(
    saveDraftLines(actor(), quote.id, 0, [line(1, 1), line(99, 1)], null),
  ).rejects.toMatchObject({ key: "quote.errors.variantNotFound" });
  const reloaded = await getQuote(SHOP, quote.id);
  expect(reloaded.lockVersion).toBe(0);
  expect(reloaded.currentVersion!.lines).toHaveLength(1); // testQuote's original line
});

test("a viewer can't create or edit quotes, even bypassing the page", async () => {
  const viewer = staff(SHOP, shopify.admin, "VIEWER");
  const quote = await testQuote(SHOP);

  await expect(
    createQuote(viewer, { locationId: "gid://shopify/CompanyLocation/1" }),
  ).rejects.toBeInstanceOf(ForbiddenError);
  await expect(saveDraftLines(viewer, quote.id, 0, [line(1, 1)], null)).rejects.toBeInstanceOf(
    ForbiddenError,
  );
});

test("M9.3: the PO number goes on the quote and only the PO number on its draft order", async () => {
  const draft = shopify.seedDraft({ tags: [], companyId: "gid://shopify/Company/1", locationId: "gid://shopify/CompanyLocation/1" });
  draft.input = { lineItems: [{ variantId: "gid://shopify/ProductVariant/1", quantity: 2 }], note: "Vendora Q-1 v1" };
  const quote = await testQuote(SHOP, { overrides: { status: "SENT", draftOrderId: draft.id } });

  await setPoNumber(actor(), quote.id, " PO-77 ");

  expect((await db.quote.findUniqueOrThrow({ where: { id: quote.id } })).poNumber).toBe("PO-77");
  expect(draft.input).toMatchObject({ poNumber: "PO-77", note: "Vendora Q-1 v1", lineItems: [{ quantity: 2 }] });

  await setPoNumber(actor(), quote.id, "");
  expect((await db.quote.findUniqueOrThrow({ where: { id: quote.id } })).poNumber).toBeNull();
  expect(draft.input.poNumber).toBeNull();

  await expect(setPoNumber(actor(), quote.id, "x".repeat(101))).rejects.toBeInstanceOf(UserError);
  await db.quote.update({ where: { id: quote.id }, data: { status: "ORDERED" } });
  await expect(setPoNumber(actor(), quote.id, "PO-78")).rejects.toBeInstanceOf(ConflictError);
});

test("M10.4: a new quote starts with the company location's terms and deposit", async () => {
  const withTerms = fakeShopify({
    location: {
      id: "gid://shopify/CompanyLocation/3",
      name: "Main",
      currency: "USD",
      company: { id: "gid://shopify/Company/3", name: "Termed Co", mainContact: { id: "gid://shopify/CompanyContact/3", customer: null } },
      buyerExperienceConfiguration: {
        paymentTermsTemplate: { id: "gid://shopify/PaymentTermsTemplate/4", name: "Net 30" },
        deposit: { percentage: 25.4 },
      },
    },
  });
  const quote = await createQuote(staff(SHOP, withTerms.admin), { locationId: "gid://shopify/CompanyLocation/3" });
  expect(quote).toMatchObject({ paymentTermsTemplateId: "gid://shopify/PaymentTermsTemplate/4", paymentTermsName: "Net 30", depositPct: 25 });

  // No terms on the location: no terms, and a deposit without terms is ignored.
  expect(locationTerms({ buyerExperienceConfiguration: { paymentTermsTemplate: null, deposit: { percentage: 30 } } })).toEqual({
    paymentTermsTemplateId: null,
    paymentTermsName: null,
    depositPct: null,
  });
  expect(locationTerms({})).toMatchObject({ paymentTermsTemplateId: null });
});

test("M10.4: payment terms are saved on a draft, checked, and audited", async () => {
  const quote = await testQuote(SHOP);
  await savePaymentTerms(actor(), quote.id, { templateId: "gid://shopify/PaymentTermsTemplate/4", depositPct: 30 });
  expect(await db.quote.findUniqueOrThrow({ where: { id: quote.id } })).toMatchObject({
    paymentTermsTemplateId: "gid://shopify/PaymentTermsTemplate/4",
    paymentTermsName: "Net 30",
    depositPct: 30,
  });
  const event = await db.auditEvent.findFirstOrThrow({ where: { quoteId: quote.id, action: "quote.payment_terms_set" } });
  expect(event.data).toMatchObject({ paymentTermsName: "Net 30", depositPct: 30 });

  const save = (templateId: string | null, depositPct: number | null) => savePaymentTerms(actor(), quote.id, { templateId, depositPct });
  await expect(save(null, 30)).rejects.toMatchObject({ key: "quote.errors.depositNeedsTerms" });
  await expect(save("gid://shopify/PaymentTermsTemplate/4", 100)).rejects.toMatchObject({ key: "quote.errors.depositRange" });
  await expect(save("gid://shopify/PaymentTermsTemplate/4", 2.5)).rejects.toMatchObject({ key: "quote.errors.depositRange" });
  await expect(save("gid://shopify/PaymentTermsTemplate/7", null)).rejects.toMatchObject({ key: "quote.errors.unknownTerms" }); // FIXED isn't offered
  await expect(save("gid://shopify/PaymentTermsTemplate/999", null)).rejects.toBeInstanceOf(UserError);

  await save(null, null); // back to Shopify's default
  expect(await db.quote.findUniqueOrThrow({ where: { id: quote.id } })).toMatchObject({ paymentTermsTemplateId: null, depositPct: null });

  // Back to "no terms" is refused once a draft order has them: Shopify would keep them.
  const synced = await testQuote(SHOP, {
    overrides: { draftOrderId: "gid://shopify/DraftOrder/1", paymentTermsTemplateId: "gid://shopify/PaymentTermsTemplate/4", paymentTermsName: "Net 30" },
  });
  await expect(savePaymentTerms(actor(), synced.id, { templateId: null, depositPct: null })).rejects.toMatchObject({
    key: "quote.errors.termsCantBeRemoved",
  });
  await savePaymentTerms(actor(), synced.id, { templateId: "gid://shopify/PaymentTermsTemplate/1", depositPct: null }); // other terms: fine

  const sent = await testQuote(SHOP, { overrides: { status: "SENT" } });
  await expect(savePaymentTerms(actor(), sent.id, { templateId: null, depositPct: null })).rejects.toBeInstanceOf(ConflictError);
});


// M10.6: the list's view filters (built-in views; saved views are the same query strings).
test("view filters: mine, needs my action, expiring this week, sent not opened", async () => {
  const shop = (await testShop({ timezone: "America/New_York" })).id;
  const now = new Date("2026-11-28T15:00:00Z");
  const day = (n: number) => new Date(now.getTime() + n * 86_400_000);
  const make = async (name: string, overrides: Partial<Prisma.QuoteUncheckedCreateInput>) => {
    const quote = await testQuote(shop, { overrides });
    return [name, quote] as const;
  };
  const quotes = Object.fromEntries(
    await Promise.all([
      make("sentMine", { status: "SENT", assignedToUserId: 1n, expiresAt: day(2) }),
      make("sentViewed", { status: "SENT", assignedToUserId: 2n, expiresAt: day(20) }),
      make("pendingOther", { status: "PENDING_APPROVAL", assignedToUserId: 2n }),
      make("pendingOwn", { status: "PENDING_APPROVAL", assignedToUserId: 1n }),
      make("approvedMine", { status: "APPROVED", assignedToUserId: 1n }),
      make("attentionMine", { status: "DRAFT", assignedToUserId: 1n, attention: [{ code: "SYNC_FAILED", at: "" }] }),
      make("draftMine", { status: "DRAFT", assignedToUserId: 1n }),
    ]),
  );
  const approval = (name: string, requestedBy: bigint) =>
    db.approval.create({ data: { versionId: quotes[name].currentVersionId!, reasons: [], requestedBy } });
  await approval("pendingOther", 2n);
  await approval("pendingOwn", 1n);
  const event = (name: string, action: string, at: Date) =>
    db.auditEvent.create({ data: { shop, quoteId: quotes[name].id, actorType: "STAFF", action, createdAt: at } });
  await event("sentMine", "quote.viewed", day(-5)); // before the send: doesn't count
  await event("sentMine", "quote.sent", day(-3));
  await event("sentViewed", "quote.sent", day(-3));
  await event("sentViewed", "quote.viewed", day(-1));

  const dbShop = await db.shop.findUniqueOrThrow({ where: { id: shop } });
  const names = async (query: string, who = staff(shop, shopify.admin)) => {
    const and = await viewFilters(who, listFiltersSchema.parse(Object.fromEntries(new URLSearchParams(query))), dbShop, now);
    const { quotes: rows } = await listQuotes(shop, { and });
    return Object.keys(quotes).filter((name) => rows.some((row) => row.id === quotes[name].id)).sort();
  };

  expect(await names("assigned=me")).toEqual(["approvedMine", "attentionMine", "draftMine", "pendingOwn", "sentMine"]);
  expect(await names("action=me")).toEqual(["approvedMine", "attentionMine", "pendingOther"]);
  // A rep can't approve: only their own ready-to-send and attention quotes.
  expect(await names("action=me", staff(shop, shopify.admin, "REP"))).toEqual(["approvedMine", "attentionMine"]);
  expect(await names("expiring=7")).toEqual(["sentMine"]);
  expect(await names("notViewed=1")).toEqual(["sentMine"]);
  expect(await names("assigned=me&notViewed=1")).toEqual(["sentMine"]);
  await redactShop(shop);
});

test("viewQuery keeps only view filters, in a fixed order", () => {
  expect(viewQuery(new URLSearchParams("cursor=abc&notViewed=1&status=SENT&q=acme&prev=first"))).toBe(
    "q=acme&status=SENT&notViewed=1",
  );
  expect(viewQuery(new URLSearchParams("status=BOGUS&expiring=500"))).toBe("");
  expect(viewQuery(new URLSearchParams(""))).toBe("");
});

test("M10.7: bulk actions run each quote through its own function and count what was skipped", async () => {
  await db.staffMember.createMany({
    data: [
      { shop: SHOP, shopifyUserId: 7n, displayName: "Rep Seven", role: "REP" },
      { shop: SHOP, shopifyUserId: 8n, displayName: "Viewer Eight", role: "VIEWER" },
    ],
  });
  const draft = await testQuote(SHOP);
  const ordered = await testQuote(SHOP, { overrides: { status: "ORDERED" } });
  const ids = [draft.id, ordered.id, "not-a-quote"];

  // Reassign works in any status; an unknown id is skipped as not found.
  expect(await bulkQuoteAction(actor(), ids, { op: "assign", userId: 7n })).toEqual({
    done: 2,
    skipped: [{ key: "errors.notFound", count: 1 }],
  });
  expect((await getQuote(SHOP, ordered.id)).assignedToUserId).toBe(7n);
  await expect(assignQuote(actor(), draft.id, 8n)).rejects.toThrow("quote.errors.cantAssign");

  // Expiry only moves on open quotes.
  expect(await bulkQuoteAction(actor(), [draft.id, ordered.id], { op: "extend", days: 10 })).toEqual({
    done: 1,
    skipped: [{ key: "quote.errors.invalidTransition", count: 1 }],
  });
  expect((await getQuote(SHOP, draft.id)).expiresAt!.getTime()).toBeGreaterThan(Date.now() + 9 * 86_400_000);

  // A rep may cancel only their own quotes (draft is assigned to 7n now, the rep below is 9n).
  const rep = staff(SHOP, shopify.admin, "REP", 9n);
  expect(await bulkQuoteAction(rep, [draft.id], { op: "cancel" })).toEqual({
    done: 0,
    skipped: [{ key: "errors.forbidden", count: 1 }],
  });
  expect(await bulkQuoteAction(actor(), [draft.id, ordered.id], { op: "cancel" })).toEqual({
    done: 1,
    skipped: [{ key: "quote.errors.invalidTransition", count: 1 }],
  });
  expect((await getQuote(SHOP, draft.id)).status).toBe("CANCELLED");
});

test("a new expiry moves the stock reservation; a Shopify failure changes nothing; a draft order that's gone doesn't block", async () => {
  const shop = (await testShop({ timezone: "UTC", reserveInventory: true })).id;
  try {
    const own = fakeShopify();
    const draft = own.seedDraft({ tags: [], companyId: "gid://shopify/Company/1", locationId: "gid://shopify/CompanyLocation/1" });
    const quote = await testQuote(shop, { overrides: { status: "SENT", draftOrderId: draft.id } });
    const expiry = async () => (await db.quote.findUniqueOrThrow({ where: { id: quote.id } })).expiresAt?.toISOString();

    await setExpiry(staff(shop, own.admin), quote.id, "2099-06-01");
    const saved = await expiry();
    expect(saved).toMatch(/^2099-06-01T23:59/);
    expect(own.drafts[0].input).toMatchObject({ reserveInventoryUntil: saved });

    vi.spyOn(own.admin, "graphql").mockRejectedValueOnce(new Error("socket hang up"));
    await expect(setExpiry(staff(shop, own.admin), quote.id, "2099-07-01")).rejects.toThrow("quote.errors.expiryNotSynced");
    expect(await expiry()).toBe(saved);

    own.drafts.length = 0; // deleted in Shopify
    await setExpiry(staff(shop, own.admin), quote.id, "2099-07-01");
    expect(await expiry()).toMatch(/^2099-07-01/);

    await db.shop.update({ where: { id: shop }, data: { reserveInventory: false } });
    const updates = own.calls.update;
    await setExpiry(staff(shop, own.admin), quote.id, "2099-08-01");
    expect(own.calls.update).toBe(updates); // nothing reserved: no call
  } finally {
    await redactShop(shop);
  }
});
