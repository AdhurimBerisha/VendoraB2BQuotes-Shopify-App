import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import db from "../db.server";
import { ConflictError, ForbiddenError } from "../lib/errors";
import { D } from "../lib/money";
import { type FakeCompany, type FakeVariant, fakeShopify } from "../test/fake-shopify";
import { staff, testShop } from "../test/factories";
import { decide, saveApprovalRules, submitQuote } from "./approval.server";
import { DEFAULT_RULES } from "./approval";
import { redactShop } from "./privacy.server";
import { type AttentionItem, attentionItems } from "./attention";
import { cancelQuote, createQuote, getQuote, transition } from "./quote.server";
import { type DraftLineInput, diffVersions, duplicateQuote, reviseQuote, reviseWithQuantities, saveDraftLines } from "./version.server";

const VARIANT = "gid://shopify/ProductVariant/1";
const variants: Record<string, FakeVariant> = { [VARIANT]: { price: "100.00" } };
const others: Record<string, FakeCompany> = {};
const shopify = fakeShopify({ variants, others });

// M10.2: costs fall back to the shop's offline token when the staff member's is refused.
vi.mock("../shopify.server", async (original) => ({
  ...(await original<typeof import("../shopify.server")>()),
  unauthenticated: { admin: async () => ({ admin: shopify.admin }) },
}));

let SHOP: string;
const rep = () => staff(SHOP, shopify.admin, "REP", 1n);
const manager = () => staff(SHOP, shopify.admin, "MANAGER", 2n);
const owner = () => staff(SHOP, shopify.admin, "OWNER", 3n);

beforeAll(async () => {
  SHOP = (await testShop()).id;
  // USD quotes up to 10 000 and 15 % discount pass without approval.
  await saveApprovalRules(owner(), { ...DEFAULT_RULES, maxTotalByCurrency: { USD: 10000 } });
});

afterAll(async () => {
  await redactShop(SHOP);
  await db.$disconnect();
});

beforeEach(() => {
  variants[VARIANT] = { price: "100.00" };
});

// A DRAFT quote with 2 × 100.00 and the given line discount.
const draftQuote = async (discountPct: string | null = null) => {
  const quote = await createQuote(rep(), { locationId: "gid://shopify/CompanyLocation/1" });
  await saveDraftLines(
    rep(),
    quote.id,
    0,
    [{ variantId: VARIANT, quantity: 2, discountPct: discountPct ? D(discountPct) : null }],
    null,
  );
  return quote.id;
};

const history = async (quoteId: string) =>
  (await db.auditEvent.findMany({ where: { shop: SHOP, quoteId }, orderBy: { createdAt: "asc" } })).map(
    (event) => event.action,
  );

test("within the rules a quote is approved straight away", async () => {
  const id = await draftQuote();

  expect(await submitQuote(rep(), id)).toEqual({ needsApproval: false, reasons: [] });

  const quote = await getQuote(SHOP, id);
  expect(quote.status).toBe("APPROVED");
  expect(quote.currentVersion!.lockedAt).not.toBeNull();
  expect(await db.approval.count({ where: { versionId: quote.currentVersionId! } })).toBe(0);
});

test("submitting a quote without a rep makes the submitter its rep; an assigned quote keeps its rep", async () => {
  const unassigned = await draftQuote();
  await db.quote.update({ where: { id: unassigned }, data: { assignedToUserId: null } }); // like a buyer's request
  await submitQuote(manager(), unassigned);
  expect((await getQuote(SHOP, unassigned)).assignedToUserId).toBe(2n);
  expect(await history(unassigned)).toContain("quote.assigned");

  const assigned = await draftQuote(); // created by the rep (1n)
  await submitQuote(manager(), assigned);
  expect((await getQuote(SHOP, assigned)).assignedToUserId).toBe(1n);
});

test("scenario 2: a discount changed after approval needs approval again", async () => {
  // v1: 10 % is within the 15 % limit → approved without a manager.
  const id = await draftQuote("10");
  await submitQuote(rep(), id);
  const v1 = (await getQuote(SHOP, id)).currentVersion!;

  // Revise → v2 as a DRAFT copy; raise the discount to 30 % → needs a manager.
  const v2 = await reviseQuote(rep(), id);
  expect(v2.versionNumber).toBe(2);
  let quote = await getQuote(SHOP, id);
  expect(quote.status).toBe("DRAFT");
  expect(quote.currentVersion!.lines.map((l) => l.lineTotal.toFixed(2))).toEqual(["180.00"]);
  await saveDraftLines(rep(), id, quote.lockVersion, [{ variantId: VARIANT, quantity: 2, discountPct: D(30) }], null);

  const result = await submitQuote(rep(), id);
  expect(result.reasons).toEqual([{ code: "DISCOUNT_OVER", detail: "30.0% > 15%" }]);
  quote = await getQuote(SHOP, id);
  expect(quote.status).toBe("PENDING_APPROVAL");

  await decide(manager(), id, "APPROVED", "ok for this customer");
  expect((await getQuote(SHOP, id)).status).toBe("APPROVED");

  // v1 is untouched: still locked, still its own lines and totals.
  const v1After = await db.quoteVersion.findUniqueOrThrow({ where: { id: v1.id }, include: { lines: true } });
  expect(v1After.lockedAt).toEqual(v1.lockedAt);
  expect(v1After.total.toFixed(2)).toBe("180.00");
  const v2Approval = await db.approval.findFirstOrThrow({ where: { versionId: v2.id } });
  expect(v2Approval).toMatchObject({ decision: "APPROVED", requestedBy: 1n, decidedBy: 2n });
  expect(await history(id)).toEqual([
    "quote.created",
    "quote.lines_saved",
    "quote.approved", // v1, automatic
    "quote.revised",
    "quote.lines_saved",
    "quote.submitted", // v2
    "quote.approved", // v2, by the manager
  ]);
});

test("a locked version can't be edited", async () => {
  const id = await draftQuote();
  await submitQuote(rep(), id);
  const { lockVersion } = await getQuote(SHOP, id);

  await expect(
    saveDraftLines(rep(), id, lockVersion, [{ variantId: VARIANT, quantity: 1 }], null),
  ).rejects.toMatchObject({ key: "quote.errors.versionLocked" });
});

test("a cancelled draft can't be edited (its version was never locked)", async () => {
  const id = await draftQuote();
  await cancelQuote(rep(), id);
  const { lockVersion } = await getQuote(SHOP, id);

  await expect(
    saveDraftLines(rep(), id, lockVersion, [{ variantId: VARIANT, quantity: 1 }], null),
  ).rejects.toMatchObject({ key: "quote.errors.versionLocked" });
});

test("the requester can't approve their own quote", async () => {
  const id = await draftQuote("30");
  await submitQuote(manager(), id);

  await expect(decide(manager(), id, "APPROVED")).rejects.toMatchObject({
    key: "approval.errors.selfApproval",
  });
  await expect(decide(manager(), id, "APPROVED")).rejects.toBeInstanceOf(ForbiddenError);
});

test("a rep can't approve", async () => {
  const id = await draftQuote("30");
  await submitQuote(rep(), id);

  await expect(decide(rep(), id, "APPROVED")).rejects.toBeInstanceOf(ForbiddenError);
});

test("rejecting needs a comment, then unlocks the same version", async () => {
  const id = await draftQuote("30");
  await submitQuote(rep(), id);

  await expect(decide(manager(), id, "REJECTED", "  ")).rejects.toMatchObject({
    key: "approval.errors.commentRequired",
  });
  await decide(manager(), id, "REJECTED", "too much discount");

  const quote = await getQuote(SHOP, id);
  expect(quote.status).toBe("DRAFT");
  expect(quote.currentVersion!.versionNumber).toBe(1);
  expect(quote.currentVersion!.lockedAt).toBeNull();
  await saveDraftLines(rep(), id, quote.lockVersion, [{ variantId: VARIANT, quantity: 2 }], null);
  const approval = await db.approval.findFirstOrThrow({ where: { versionId: quote.currentVersionId! } });
  expect(approval).toMatchObject({ decision: "REJECTED", comment: "too much discount" });
});

// M11.1: owner sign-off above 25 % (the shop's manager limit is 15 %).
describe("approval chains", () => {
  const owner2 = () => staff(SHOP, shopify.admin, "OWNER", 4n);
  const RULES = { ...DEFAULT_RULES, maxTotalByCurrency: { USD: 10000 }, ownerMaxDiscountPct: 25 };
  beforeAll(() => saveApprovalRules(owner(), RULES));
  afterAll(() => saveApprovalRules(owner(), { ...DEFAULT_RULES, maxTotalByCurrency: { USD: 10000 } }));

  const pending = async (id: string) => {
    const quote = await getQuote(SHOP, id);
    return db.approval.findFirst({ where: { versionId: quote.currentVersionId!, decision: null } });
  };

  test("manager, then a different owner", async () => {
    const id = await draftQuote("30");
    await submitQuote(rep(), id);
    expect(await pending(id)).toMatchObject({ level: 1 });

    await decide(manager(), id, "APPROVED", "fine by me");
    expect((await getQuote(SHOP, id)).status).toBe("PENDING_APPROVAL");
    expect(await pending(id)).toMatchObject({
      level: 2,
      requestedBy: 1n,
      previousApprover: 2n,
      reasons: [{ code: "OWNER_DISCOUNT_OVER", detail: "30.0% > 25%" }],
    });
    await expect(decide(manager(), id, "APPROVED")).rejects.toMatchObject({ key: "approval.errors.ownerLevel" });

    await decide(owner(), id, "APPROVED");
    expect((await getQuote(SHOP, id)).status).toBe("APPROVED");
    expect(await history(id)).toEqual([
      "quote.created",
      "quote.lines_saved",
      "quote.submitted",
      "quote.escalated",
      "quote.approved",
    ]);
  });

  test("a quote cancelled while pending can't be approved (no owner step opens)", async () => {
    const id = await draftQuote("30");
    await submitQuote(rep(), id);
    await cancelQuote(manager(), id);
    await expect(decide(manager(), id, "APPROVED")).rejects.toMatchObject({ key: "approval.errors.nothingPending" });
    expect(await db.approval.count({ where: { versionId: (await getQuote(SHOP, id)).currentVersionId!, level: 2 } })).toBe(0);
  });

  test("the owner who approved level 1 can't also sign off", async () => {
    const id = await draftQuote("30");
    await submitQuote(rep(), id);
    await decide(owner(), id, "APPROVED");
    await expect(decide(owner(), id, "APPROVED")).rejects.toMatchObject({ key: "approval.errors.secondApprover" });
    await decide(owner2(), id, "APPROVED");
    expect((await getQuote(SHOP, id)).status).toBe("APPROVED");
  });

  test("two level-1 approvals at once open one owner approval", async () => {
    const id = await draftQuote("30");
    await submitQuote(rep(), id);
    const { id: approvalId } = (await pending(id))!;
    // Holds the approval row until both decisions wait for it, so they really overlap. Without this the
    // manager's could finish first, and then the owner's is rightly the owner step.
    let decisions: Promise<PromiseSettledResult<void>[]> = Promise.resolve([]);
    await db.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT 1 FROM "Approval" WHERE id = ${approvalId} FOR UPDATE`;
        decisions = Promise.allSettled([decide(manager(), id, "APPROVED"), decide(owner(), id, "APPROVED")]);
        await vi.waitFor(
          async () => {
            const [{ waiting }] = await db.$queryRaw<{ waiting: number }[]>`
              SELECT count(*)::int AS waiting FROM pg_stat_activity
              WHERE datname = current_database() AND wait_event_type = 'Lock'`;
            expect(waiting).toBe(2);
          },
          { timeout: 8_000 },
        );
      },
      { timeout: 10_000 },
    );
    expect((await decisions).map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    const quote = await getQuote(SHOP, id);
    expect(await db.approval.count({ where: { versionId: quote.currentVersionId!, level: 2 } })).toBe(1);
  });

  test("an owner rejecting sends it back to draft", async () => {
    const id = await draftQuote("30");
    await submitQuote(rep(), id);
    await decide(manager(), id, "APPROVED");
    await decide(owner(), id, "REJECTED", "too much");
    const quote = await getQuote(SHOP, id);
    expect(quote.status).toBe("DRAFT");
    expect(quote.currentVersion!.lockedAt).toBeNull();
    expect(await pending(id)).toBeNull();
  });

  test("a rep's own limit skips the manager; only owner rules left → straight to level 2", async () => {
    const member = await db.staffMember.create({
      data: { shop: SHOP, shopifyUserId: 1n, displayName: "Rep", maxDiscountPct: 40 },
    });
    try {
      const within = await draftQuote("20");
      expect((await submitQuote(rep(), within)).needsApproval).toBe(false);

      const over = await draftQuote("30");
      expect((await submitQuote(rep(), over)).reasons.map((r) => r.code)).toEqual(["OWNER_DISCOUNT_OVER"]);
      expect(await pending(over)).toMatchObject({ level: 2, previousApprover: null });
      await decide(owner(), over, "APPROVED");
      expect((await getQuote(SHOP, over)).status).toBe("APPROVED");
    } finally {
      await db.staffMember.delete({ where: { id: member.id } });
    }
  });
});

test("nothing to approve on a draft", async () => {
  const id = await draftQuote();
  await expect(decide(manager(), id, "APPROVED")).rejects.toBeInstanceOf(ConflictError);
});

test("a line with a blocking problem can't be submitted", async () => {
  variants[VARIANT] = { price: "100.00", status: "ARCHIVED" };
  const id = await draftQuote();

  await expect(submitQuote(rep(), id)).rejects.toMatchObject({ key: "quote.errors.blockingProblems" });
  expect((await getQuote(SHOP, id)).status).toBe("DRAFT");
});

test("a product archived after saving is caught at submit", async () => {
  const id = await draftQuote();
  variants[VARIANT] = { price: "100.00", status: "ARCHIVED" };

  await expect(submitQuote(rep(), id)).rejects.toMatchObject({ key: "quote.errors.blockingProblems" });
});

test("catalog price changed since editing: lines re-priced, user must review", async () => {
  const id = await draftQuote();
  variants[VARIANT] = { price: "110.00" };

  await expect(submitQuote(rep(), id)).rejects.toMatchObject({ key: "quote.errors.pricesChanged" });
  let quote = await getQuote(SHOP, id);
  expect(quote.status).toBe("DRAFT");
  expect(quote.currentVersion!.total.toFixed(2)).toBe("220.00");

  await submitQuote(rep(), id); // second try: prices match now
  quote = await getQuote(SHOP, id);
  expect(quote.status).toBe("APPROVED");
});

test("an empty quote can't be submitted", async () => {
  const quote = await createQuote(rep(), { locationId: "gid://shopify/CompanyLocation/1" });
  await expect(submitQuote(rep(), quote.id)).rejects.toMatchObject({ key: "quote.errors.noLines" });
});

test("10 submits at once: one wins, one approval row", async () => {
  const id = await draftQuote("30");

  const results = await Promise.allSettled(Array.from({ length: 10 }, () => submitQuote(rep(), id)));

  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  const quote = await getQuote(SHOP, id);
  expect(quote.status).toBe("PENDING_APPROVAL");
  expect(await db.approval.count({ where: { versionId: quote.currentVersionId! } })).toBe(1);
});

test("a save sent from a page opened before submit is rejected, the locked version is unchanged", async () => {
  const id = await draftQuote();
  const { lockVersion } = await getQuote(SHOP, id); // the rep's open page

  await submitQuote(manager(), id);

  await expect(
    saveDraftLines(rep(), id, lockVersion, [{ variantId: VARIANT, quantity: 9 }], null),
  ).rejects.toMatchObject({ key: "quote.errors.versionLocked" });
  expect((await getQuote(SHOP, id)).currentVersion!.lines.map((l) => l.quantity)).toEqual([2]);
});

test("save and submit at once: the submitted version holds the lines it was approved with", async () => {
  const id = await draftQuote();
  const { lockVersion } = await getQuote(SHOP, id);

  const [saved, submitted] = await Promise.allSettled([
    saveDraftLines(rep(), id, lockVersion, [{ variantId: VARIANT, quantity: 3 }], null),
    submitQuote(manager(), id),
  ]);

  expect(submitted.status).toBe("fulfilled");
  const quote = await getQuote(SHOP, id);
  expect(quote.status).toBe("APPROVED");
  // Either the save got in first (3 × 100) or it was rejected (2 × 100); totals always match the lines.
  const quantity = saved.status === "fulfilled" ? 3 : 2;
  expect(quote.currentVersion!.lines.map((l) => l.quantity)).toEqual([quantity]);
  expect(quote.currentVersion!.total.toFixed(2)).toBe((quantity * 100).toFixed(2));
});

test("approve and revise at the same moment: one consistent state", async () => {
  const id = await draftQuote("30");
  await submitQuote(rep(), id);

  const [approved] = await Promise.allSettled([decide(manager(), id, "APPROVED"), reviseQuote(rep(), id)]);
  expect(approved.status).toBe("fulfilled"); // the approval never loses: revise can't run on a pending quote

  // revise only works from APPROVED: either it ran after the approval (DRAFT, v2 unlocked)
  // or it failed and the quote stays APPROVED with v1 locked. Never both.
  const quote = await getQuote(SHOP, id);
  const version = quote.currentVersion!;
  if (quote.status === "DRAFT") {
    expect(version).toMatchObject({ versionNumber: 2, lockedAt: null });
  } else {
    expect(quote.status).toBe("APPROVED");
    expect(version.versionNumber).toBe(1);
    expect(version.lockedAt).not.toBeNull();
  }
});

test("only owners change approval rules", async () => {
  await expect(saveApprovalRules(manager(), DEFAULT_RULES)).rejects.toBeInstanceOf(ForbiddenError);
});

test("duplicate: a new DRAFT at today's prices, deleted products left out, history on both", async () => {
  const GONE = "gid://shopify/ProductVariant/2";
  variants[GONE] = { price: "5.00" };
  const sourceId = await draftQuote("10");
  const source = await getQuote(SHOP, sourceId);
  await saveDraftLines(
    rep(),
    sourceId,
    source.lockVersion,
    [
      { variantId: VARIANT, quantity: 2, discountPct: D(10) },
      { variantId: GONE, quantity: 1 },
    ],
    null,
  );
  // M10.4: the copy keeps the source's terms, not the location's (the fake location has none).
  await db.quote.update({
    where: { id: sourceId },
    data: { paymentTermsTemplateId: "gid://shopify/PaymentTermsTemplate/4", paymentTermsName: "Net 30", depositPct: 20 },
  });
  await submitQuote(rep(), sourceId);
  variants[VARIANT] = { price: "120.00" };
  delete variants[GONE];

  const { id, dropped } = await duplicateQuote(rep(), sourceId);

  expect(dropped).toBe(1);
  const copy = await getQuote(SHOP, id);
  expect(copy.status).toBe("DRAFT");
  expect(copy.number).not.toBe(source.number);
  expect(copy.companyLocationId).toBe(source.companyLocationId);
  expect(copy).toMatchObject({ paymentTermsName: "Net 30", depositPct: 20 });
  expect(copy.currentVersion!.versionNumber).toBe(1);
  // 2 × 120.00 − 10 % = 216.00
  expect(copy.currentVersion!.lines.map((l) => [l.variantId, l.lineTotal.toFixed(2)])).toEqual([[VARIANT, "216.00"]]);
  expect(copy.currentVersion!.total.toFixed(2)).toBe("216.00");
  expect((await getQuote(SHOP, sourceId)).status).toBe("APPROVED");
  expect(await history(id)).toEqual(["quote.created"]);
  expect((await history(sourceId)).at(-1)).toBe("quote.duplicated");
});

test("custom lines: saved without a product, priced as entered, kept by revise and duplicate", async () => {
  const quote = await createQuote(rep(), { locationId: "gid://shopify/CompanyLocation/1" });
  await saveDraftLines(
    rep(),
    quote.id,
    0,
    [
      { variantId: VARIANT, quantity: 2 },
      { custom: { title: "Freight", price: D("45.50") }, quantity: 1, discountPct: D(10) },
    ],
    null,
  );

  const saved = (await getQuote(SHOP, quote.id)).currentVersion!;
  const freight = saved.lines[1];
  expect([freight.variantId, freight.productId, freight.titleSnapshot]).toEqual([null, null, "Freight"]);
  // 45.50 − 10 % = 40.95; list total counts the entered price: 200 + 45.50
  expect(freight.lineTotal.toFixed(2)).toBe("40.95");
  expect(saved.listTotal.toFixed(2)).toBe("245.50");
  expect(saved.total.toFixed(2)).toBe("240.95");

  // Submit re-checks catalog prices; the custom line has none and stays as it is.
  await submitQuote(rep(), quote.id);
  const v2 = await reviseQuote(rep(), quote.id);
  const revised = await db.quoteLine.findMany({ where: { versionId: v2.id }, orderBy: { position: "asc" } });
  expect(revised.map((line) => [line.variantId, line.titleSnapshot, line.catalogPrice.toFixed(2)])).toEqual([
    [VARIANT, expect.any(String), "100.00"],
    [null, "Freight", "45.50"],
  ]);

  const { id, dropped } = await duplicateQuote(rep(), quote.id);
  expect(dropped).toBe(0);
  expect((await getQuote(SHOP, id)).currentVersion!.total.toFixed(2)).toBe("240.95");
});

describe("M13.4: duplicate for another company", () => {
  const HOME = "gid://shopify/CompanyLocation/1";
  const GLOBEX = "gid://shopify/CompanyLocation/2";
  const SECOND = "gid://shopify/ProductVariant/34";

  const globex = (currencyCode: string, prices: Record<string, string>) => ({
    location: {
      id: GLOBEX,
      name: "HQ",
      currency: currencyCode,
      shippingAddress: { countryCode: "DE" },
      company: {
        id: "gid://shopify/Company/2",
        name: "Globex",
        mainContact: { id: "gid://shopify/CompanyContact/2", customer: { id: "gid://shopify/Customer/2" } },
      },
      buyerExperienceConfiguration: {
        paymentTermsTemplate: { id: "gid://shopify/PaymentTermsTemplate/7", name: "Net 60" },
        deposit: { percentage: 25 },
      },
    },
    variants: Object.fromEntries(Object.entries(prices).map(([id, price]) => [id, { price, currencyCode }])),
  });

  // 3 × 90 (catalog 100) − 5 %, an optional 10 × 8 from an own price break, freight; 2 % off the quote.
  const sourceQuote = async () => {
    variants[SECOND] = { price: "10.00" };
    const quote = await createQuote(rep(), { locationId: HOME });
    await saveDraftLines(
      rep(),
      quote.id,
      0,
      [
        { variantId: VARIANT, quantity: 3, overridePrice: D(90), discountPct: D(5) },
        { variantId: SECOND, quantity: 10, priceBreaks: [{ minimumQuantity: 10, price: D(8) }], choice: "OPTIONAL" },
        { custom: { title: "Freight", price: D("45.50"), cost: D(30) }, quantity: 1 },
      ],
      D(2),
    );
    await db.quote.update({
      where: { id: quote.id },
      data: {
        paymentTermsTemplateId: "gid://shopify/PaymentTermsTemplate/4",
        paymentTermsName: "Net 30",
        depositPct: 20,
        poNumber: "PO-7",
        attention: [{ code: "CHANGES_REQUESTED", message: "Cheaper, please", at: new Date().toISOString() }],
        currentVersion: { update: { note: "For Fake Co only", internalNote: "Written by the buyer" } },
      },
    });
    return quote.id;
  };

  const linesOf = async (id: string) =>
    (await getQuote(SHOP, id)).currentVersion!.lines.map((line) => [
      line.titleSnapshot,
      line.quantity,
      line.catalogPrice.toFixed(2),
      line.overridePrice?.toFixed(2) ?? null,
      line.discountPct?.toString() ?? null,
      line.ownPriceBreaks,
      line.choice,
      line.lineTotal.toFixed(2),
    ]);

  test("that company's contact, prices and terms with the quote's lines and special prices; nothing of the first buyer", async () => {
    others[GLOBEX] = globex("USD", { [VARIANT]: "95.00", [SECOND]: "9.00" });
    const sourceId = await sourceQuote();
    const before = await getQuote(SHOP, sourceId);

    const { id, ...leftOut } = await duplicateQuote(rep(), sourceId, GLOBEX);

    expect(leftOut).toEqual({ dropped: 0, pricesLost: false });
    const copy = await getQuote(SHOP, id);
    expect(copy).toMatchObject({
      status: "DRAFT",
      companyId: "gid://shopify/Company/2",
      companyLocationId: GLOBEX,
      companyContactId: "gid://shopify/CompanyContact/2",
      contactCustomerId: "gid://shopify/Customer/2",
      currencyCode: "USD",
      paymentTermsTemplateId: "gid://shopify/PaymentTermsTemplate/7",
      paymentTermsName: "Net 60",
      depositPct: 25,
      assignedToUserId: 1n,
      poNumber: null,
      attention: null,
      currentVersion: { versionNumber: 1, note: null, internalNote: null },
    });
    expect(await linesOf(id)).toEqual([
      ["Product 1", 3, "95.00", "90.00", "5", false, null, "256.50"],
      ["Product 34", 10, "9.00", null, null, true, "OPTIONAL", "80.00"],
      ["Freight", 1, "45.50", null, null, false, null, "45.50"],
    ]);
    // 256.50 + 45.50 − 2 %; the optional line isn't in the total.
    expect(copy.currentVersion!.total.toFixed(2)).toBe("295.96");
    expect(await getQuote(SHOP, sourceId)).toEqual(before);
    expect((await history(sourceId)).at(-1)).toBe("quote.duplicated");
  });

  test("another currency: special prices, own breaks and custom items are left out and reported; deleted products count apart", async () => {
    others[GLOBEX] = globex("EUR", { [VARIANT]: "80.00", [SECOND]: "8.50" });
    const sourceId = await sourceQuote();

    const { id, ...leftOut } = await duplicateQuote(rep(), sourceId, GLOBEX);

    expect(leftOut).toEqual({ dropped: 0, pricesLost: true });
    expect((await getQuote(SHOP, id)).currencyCode).toBe("EUR");
    expect(await linesOf(id)).toEqual([
      ["Product 1", 3, "80.00", null, "5", false, null, "228.00"],
      ["Product 34", 10, "8.50", null, null, false, "OPTIONAL", "85.00"],
    ]);

    delete others[GLOBEX].variants[SECOND];
    expect(await duplicateQuote(rep(), sourceId, GLOBEX)).toMatchObject({ dropped: 1, pricesLost: true });
    // Only catalog lines and a percentage: nothing was lost.
    expect(await duplicateQuote(rep(), await draftQuote("10"), GLOBEX)).toMatchObject({ dropped: 0, pricesLost: false });
  });

  test("the quote's own location, picked from the list, keeps the quote's payment terms", async () => {
    const { id } = await duplicateQuote(rep(), await sourceQuote(), HOME);
    expect(await getQuote(SHOP, id)).toMatchObject({ companyLocationId: HOME, paymentTermsName: "Net 30", depositPct: 20, poNumber: null });
  });

  test("approval compares with the new company's prices: 10 % off here can be 31 % off there", async () => {
    others[GLOBEX] = globex("USD", { [VARIANT]: "130.00" });
    const quote = await createQuote(rep(), { locationId: HOME });
    await saveDraftLines(rep(), quote.id, 0, [{ variantId: VARIANT, quantity: 1, overridePrice: D(90) }], null);
    const { id } = await duplicateQuote(rep(), quote.id, GLOBEX);

    await submitQuote(rep(), quote.id);
    await submitQuote(rep(), id);

    expect((await getQuote(SHOP, quote.id)).status).toBe("APPROVED");
    expect((await getQuote(SHOP, id)).status).toBe("PENDING_APPROVAL");
  });

  test("no main contact, or a location that doesn't exist: an error and no new quote", async () => {
    const sourceId = await sourceQuote();
    const quotes = () => db.quote.count({ where: { shop: SHOP } });
    const before = await quotes();
    const { location, variants: prices } = globex("USD", { [VARIANT]: "95.00" });

    others[GLOBEX] = { location: { ...location, company: { ...location.company, mainContact: null } }, variants: prices };
    await expect(duplicateQuote(rep(), sourceId, GLOBEX)).rejects.toMatchObject({ key: "quote.errors.noMainContact" });
    others[GLOBEX] = { location: null, variants: prices };
    await expect(duplicateQuote(rep(), sourceId, GLOBEX)).rejects.toMatchObject({ key: "quote.errors.locationNotFound" });

    expect(await quotes()).toBe(before);
  });
});

// diffVersions compares lines as shown; these tests show money as the plain number.
const plain = (value: { toString: () => string }) => value.toString();
const shown = (quantity: number, unitPrice: string, lineTotal: string, more: Record<string, unknown> = {}) => ({
  quantity,
  unitPrice,
  discountPct: null,
  choice: null,
  priceBreaks: "",
  lineTotal,
  ...more,
});
const diffLine = (variantId: string | null, quantity: number, more: Record<string, unknown> = {}) => ({
  variantId,
  titleSnapshot: `Title ${variantId}`,
  quantity,
  catalogPrice: D(10),
  overridePrice: null,
  discountPct: null,
  lineTotal: D(10 * quantity),
  ...more,
});

test("diffVersions: a custom line is matched by its title", () => {
  const custom = (title: string, quantity: number) => diffLine(null, quantity, { titleSnapshot: title });
  expect(
    diffVersions(
      { lines: [custom("Freight", 1), custom("Setup", 1)] },
      { lines: [custom("Freight", 2), custom("Setup", 1)] },
      plain,
    ),
  ).toEqual([{ title: "Freight", change: "changed", before: shown(1, "10", "10"), after: shown(2, "10", "20") }]);
});

test("diffVersions: added, removed and changed lines; unchanged lines left out", () => {
  const v1 = { lines: [diffLine("A", 1), diffLine("B", 2), diffLine("C", 3)] };
  const v2 = { lines: [diffLine("A", 1), diffLine("B", 5, { discountPct: D("10") }), diffLine("D", 1)] };

  expect(diffVersions(v1, v2, plain)).toEqual([
    { title: "Title C", change: "removed", before: shown(3, "10", "30") },
    { title: "Title B", change: "changed", before: shown(2, "10", "20"), after: shown(5, "10", "50", { discountPct: "10" }) },
    { title: "Title D", change: "added", after: shown(1, "10", "10") },
  ]);
});

test("M13.2: diffVersions with one variant on two lines: the unchanged one stays out, the other is compared", () => {
  const ten = diffLine("A", 10, { choice: "A" });
  const fifty = diffLine("A", 50, { choice: "A" });
  // The first alternative changes, the second doesn't.
  expect(diffVersions({ lines: [ten, fifty] }, { lines: [diffLine("A", 20, { choice: "A" }), fifty] }, plain)).toEqual([
    {
      title: "Title A",
      change: "changed",
      before: shown(10, "10", "100", { choice: "A" }),
      after: shown(20, "10", "200", { choice: "A" }),
    },
  ]);
  // One of the two is removed.
  expect(diffVersions({ lines: [ten, fifty] }, { lines: [fifty] }, plain)).toEqual([
    { title: "Title A", change: "removed", before: shown(10, "10", "100", { choice: "A" }) },
  ]);
});

test("M13.2: diffVersions sees line type and price breaks, not differences nobody can see", () => {
  const breaks = [{ minimumQuantity: 10, price: "9" }];
  const v1 = { lines: [diffLine("A", 1), diffLine("B", 1), diffLine("C", 1), diffLine("D", 1, { overridePrice: D("10.001") })] };
  const v2 = {
    lines: [
      diffLine("A", 1, { choice: "OPTIONAL" }),
      diffLine("B", 1, { priceBreaks: breaks }),
      diffLine("C", 1, { discountPct: D(0) }), // 0 % is no discount
      diffLine("D", 1, { overridePrice: D("10.002") }), // both show as 10.00
    ],
  };
  const cents = (value: { toFixed: (digits: number) => string }) => value.toFixed(2);

  expect(diffVersions(v1, v2, cents)).toEqual([
    {
      title: "Title A",
      change: "changed",
      before: shown(1, "10.00", "10.00"),
      after: shown(1, "10.00", "10.00", { choice: "OPTIONAL" }),
    },
    {
      title: "Title B",
      change: "changed",
      before: shown(1, "10.00", "10.00"),
      after: shown(1, "10.00", "10.00", { priceBreaks: "10+ 9.00" }),
    },
  ]);
});

// M10.2 margin
const savedLines = async (quoteId: string) =>
  (await getQuote(SHOP, quoteId)).currentVersion!.lines.map((line) => ({
    variantId: line.variantId,
    unitCost: line.unitCost?.toString() ?? null,
  }));

test("costs: stored at save, kept by revise; another cost currency is unknown", async () => {
  variants[VARIANT] = { price: "100.00", cost: "60.00" };
  const id = await draftQuote();
  expect(await savedLines(id)).toEqual([{ variantId: VARIANT, unitCost: "60" }]);

  await submitQuote(rep(), id);
  await reviseQuote(rep(), id);
  expect(await savedLines(id)).toEqual([{ variantId: VARIANT, unitCost: "60" }]);

  variants[VARIANT] = { price: "100.00", cost: "60.00", costCurrency: "EUR" };
  const other = await draftQuote();
  expect(await savedLines(other)).toEqual([{ variantId: VARIANT, unitCost: null }]);
});

test("costs: a staff member Shopify won't show costs to still saves them (offline token)", async () => {
  variants[VARIANT] = { price: "100.00", cost: "60.00" };
  const before = shopify.callsOf("VendoraUnitCosts");
  shopify.failNext("VendoraUnitCosts", "accessDenied");
  const id = await draftQuote();
  expect(shopify.callsOf("VendoraUnitCosts") - before).toBe(2); // refused, then the offline token
  expect(await savedLines(id)).toEqual([{ variantId: VARIANT, unitCost: "60" }]);
});

test("custom line cost: saved as entered; a save without it keeps the saved one", async () => {
  const quote = await createQuote(rep(), { locationId: "gid://shopify/CompanyLocation/1" });
  const freight = (cost?: string | null) => ({
    custom: { title: "Freight", price: D("50"), ...(cost === undefined ? {} : { cost: cost === null ? null : D(cost) }) },
    quantity: 1,
  });
  await saveDraftLines(rep(), quote.id, 0, [freight("30")], null);
  expect(await savedLines(quote.id)).toEqual([{ variantId: null, unitCost: "30" }]);

  let lock = (await getQuote(SHOP, quote.id)).lockVersion;
  await saveDraftLines(rep(), quote.id, lock, [freight()], null); // left out: kept
  expect(await savedLines(quote.id)).toEqual([{ variantId: null, unitCost: "30" }]);

  lock = (await getQuote(SHOP, quote.id)).lockVersion;
  await saveDraftLines(rep(), quote.id, lock, [freight(null)], null); // cleared
  expect(await savedLines(quote.id)).toEqual([{ variantId: null, unitCost: null }]);
});

test("margin rule: a quote below the minimum margin waits for a manager", async () => {
  await saveApprovalRules(owner(), { ...DEFAULT_RULES, maxTotalByCurrency: { USD: 10000 }, minMarginPct: 30 });
  try {
    variants[VARIANT] = { price: "100.00", cost: "80.00" }; // 20 % margin
    const low = await draftQuote();
    expect(await submitQuote(rep(), low)).toEqual({
      needsApproval: true,
      reasons: [{ code: "MARGIN_UNDER", detail: "30%" }],
    });

    variants[VARIANT] = { price: "100.00", cost: "50.00" }; // 50 %
    expect((await submitQuote(rep(), await draftQuote())).needsApproval).toBe(false);

    variants[VARIANT] = { price: "100.00" }; // no cost: the rule doesn't apply
    expect((await submitQuote(rep(), await draftQuote())).needsApproval).toBe(false);
  } finally {
    await saveApprovalRules(owner(), { ...DEFAULT_RULES, maxTotalByCurrency: { USD: 10000 } });
  }
});

test("Shopify's quantity breaks changed since editing: re-priced, user must review", async () => {
  variants[VARIANT] = { price: "100.00", priceBreaks: [{ minimumQuantity: 2, price: "90.00" }] };
  const id = await draftQuote();
  variants[VARIANT] = { price: "100.00", priceBreaks: [{ minimumQuantity: 2, price: "95.00" }] };

  await expect(submitQuote(rep(), id)).rejects.toMatchObject({ key: "quote.errors.pricesChanged" });
  expect((await getQuote(SHOP, id)).currentVersion!.total.toFixed(2)).toBe("190.00");

  await submitQuote(rep(), id); // unchanged since: goes through
  expect((await getQuote(SHOP, id)).status).toBe("APPROVED");
});

describe("M13.3: revise with the quantities the buyer asked for", () => {
  const SECOND = "gid://shopify/ProductVariant/33";

  beforeEach(() => {
    variants[SECOND] = { price: "50.00" };
  });
  afterAll(() => {
    delete variants[SECOND];
  });

  // The item requestQuantities saves, for quantities in line order.
  const requestItem = async (id: string, quantities: number[]): Promise<AttentionItem> => {
    const version = (await getQuote(SHOP, id)).currentVersion!;
    const lines = version.lines.flatMap((line, index) =>
      line.quantity === quantities[index] ? [] : [{ id: line.id, quantity: quantities[index] }],
    );
    return { code: "QUANTITIES_REQUESTED", message: "numbers", data: { versionId: version.id, lines }, at: new Date().toISOString() };
  };
  // A SENT quote with these lines, whose buyer asked for `quantities`.
  const requestedQuote = async (input: DraftLineInput[], quantities: number[], quoteDiscountPct: string | null = null) => {
    const { id } = await createQuote(rep(), { locationId: "gid://shopify/CompanyLocation/1" });
    await saveDraftLines(rep(), id, 0, input, quoteDiscountPct ? D(quoteDiscountPct) : null);
    const { currentVersionId } = await getQuote(SHOP, id);
    await db.quoteVersion.update({ where: { id: currentVersionId! }, data: { lockedAt: new Date() } });
    return db.quote.update({ where: { id }, data: { status: "SENT", attention: [await requestItem(id, quantities)] } });
  };
  const codes = (attention: unknown) => attentionItems(attention).map((item) => item.code);
  // Refused or failed: the quote is still SENT on the version it had, and the request is still there.
  const expectUntouched = async (before: { id: string; currentVersionId: string | null }) => {
    const quote = await getQuote(SHOP, before.id);
    expect(quote).toMatchObject({ status: "SENT", currentVersionId: before.currentVersionId });
    expect(codes(quote.attention)).toEqual(["QUANTITIES_REQUESTED"]);
    return quote;
  };

  test("a rep gets a new draft: today's price breaks for the new quantity, their own prices, discounts and line types kept", async () => {
    const sent = await requestedQuote(
      [
        { variantId: VARIANT, quantity: 10 },
        { variantId: SECOND, quantity: 10, overridePrice: D(40), discountPct: D(10) },
        { variantId: SECOND, quantity: 1, choice: "OPTIONAL" },
        { custom: { title: "Training", price: D(75), cost: D(30) }, quantity: 2 },
      ],
      [20, 5, 1, 3],
      "5",
    );
    variants[VARIANT] = { price: "100.00", priceBreaks: [{ minimumQuantity: 20, price: "90.00" }] };

    await reviseWithQuantities(rep(), sent.id, sent.lockVersion);

    const quote = await getQuote(SHOP, sent.id);
    expect(quote.status).toBe("DRAFT");
    expect(quote.attention).toBeNull();
    const version = quote.currentVersion!;
    expect(version).toMatchObject({ versionNumber: 2, lockedAt: null });
    expect(version.quoteDiscountPct?.toString()).toBe("5");
    expect(
      version.lines.map((line) => [line.quantity, line.lineTotal.toFixed(2), line.overridePrice?.toString() ?? null, line.discountPct?.toString() ?? null, line.choice]),
    ).toEqual([
      [20, "1800.00", null, null, null], // 20 × 90.00
      [5, "180.00", "40", "10", null], // 5 × 40.00 − 10 %
      [1, "50.00", null, null, "OPTIONAL"],
      [3, "225.00", null, null, null],
    ]);
    expect(version.lines[3].unitCost?.toString()).toBe("30");
    expect(version.subtotal.toFixed(2)).toBe("2205.00"); // without the optional line
    expect(version.total.toFixed(2)).toBe("2094.75");
    // The version the buyer has is unchanged.
    const old = await db.quoteLine.findMany({ where: { versionId: sent.currentVersionId! }, orderBy: { position: "asc" } });
    expect(old.map((line) => line.quantity)).toEqual([10, 10, 1, 2]);
    expect(await history(sent.id)).toContain("quote.revised");
  });

  test("a quantity below the minimum becomes the usual line problem on the draft", async () => {
    const sent = await requestedQuote([{ variantId: VARIANT, quantity: 10 }], [3]);
    variants[VARIANT] = { price: "100.00", quantityRule: { minimum: 5, maximum: null, increment: 5 } };
    await reviseWithQuantities(rep(), sent.id, sent.lockVersion);
    expect((await getQuote(SHOP, sent.id)).currentVersion!.lines[0].problems).toEqual(["QTY_BELOW_MIN"]);
  });

  test("Shopify fails or a product was deleted: still SENT, the request is still there", async () => {
    const sent = await requestedQuote([{ variantId: VARIANT, quantity: 2 }, { variantId: SECOND, quantity: 2 }], [5, 2]);

    shopify.failNext("VendoraVariantPrices", "accessDenied");
    await expect(reviseWithQuantities(rep(), sent.id, sent.lockVersion)).rejects.toThrow();
    await expectUntouched(sent);

    delete variants[SECOND];
    await expect(reviseWithQuantities(rep(), sent.id, sent.lockVersion)).rejects.toMatchObject({ key: "quote.errors.variantNotFound" });
    expect((await expectUntouched(sent)).versions).toHaveLength(1);
  });

  test("two clicks at once: one new version", async () => {
    const sent = await requestedQuote([{ variantId: VARIANT, quantity: 2 }], [5]);
    const results = await Promise.allSettled([1, 2].map(() => reviseWithQuantities(rep(), sent.id, sent.lockVersion)));
    expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(results.find((result) => result.status === "rejected")?.reason).toBeInstanceOf(ConflictError);
    const quote = await getQuote(SHOP, sent.id);
    expect(quote.versions).toHaveLength(2);
    expect(quote.currentVersion!.lines.map((line) => line.quantity)).toEqual([5]);
  });

  test("revised and sent again while Shopify was answering: refused, nothing overwritten", async () => {
    const sent = await requestedQuote([{ variantId: VARIANT, quantity: 2 }], [5]);
    const original = shopify.admin.graphql;
    const spy = vi.spyOn(shopify.admin, "graphql").mockImplementationOnce(async (...args) => {
      await reviseQuote(manager(), sent.id);
      await db.quote.update({ where: { id: sent.id }, data: { status: "SENT" } });
      return original(...args);
    });
    try {
      await expect(reviseWithQuantities(rep(), sent.id, sent.lockVersion)).rejects.toMatchObject({ key: "quote.errors.changedByOther" });
    } finally {
      spy.mockRestore();
    }
    const quote = await getQuote(SHOP, sent.id);
    expect(quote.status).toBe("SENT");
    expect(quote.versions).toHaveLength(2);
    expect(quote.currentVersion!.lines.map((line) => line.quantity)).toEqual([2]);
  });

  test("the buyer asked again after the page loaded: refused, then the new numbers are used", async () => {
    const sent = await requestedQuote([{ variantId: VARIANT, quantity: 2 }], [5]);
    const again = await db.quote.update({
      where: { id: sent.id },
      data: { attention: [await requestItem(sent.id, [8])], lockVersion: { increment: 1 } },
    });
    await expect(reviseWithQuantities(rep(), sent.id, sent.lockVersion)).rejects.toMatchObject({ key: "quote.errors.changedByOther" });
    await expectUntouched(sent);

    await reviseWithQuantities(rep(), sent.id, again.lockVersion);
    expect((await getQuote(SHOP, sent.id)).currentVersion!.lines.map((line) => line.quantity)).toEqual([8]);
  });

  test("no request on the quote (or already answered): a conflict, no new version", async () => {
    const sent = await requestedQuote([{ variantId: VARIANT, quantity: 2 }], [5]);
    await reviseQuote(rep(), sent.id); // the normal "Revise (new version)" answers it too
    expect((await getQuote(SHOP, sent.id)).attention).toBeNull();
    await expect(reviseWithQuantities(rep(), sent.id, sent.lockVersion)).rejects.toMatchObject({ key: "attention.errors.gone" });
    expect((await getQuote(SHOP, sent.id)).versions).toHaveLength(2);
  });

  test.each([
    ["order", "ORDERED"],
    ["decline", "DECLINED"],
    ["expire", "EXPIRED"],
    ["cancel", "CANCELLED"],
  ] as const)("%s closes the quote and clears the request", async (action, status) => {
    const sent = await requestedQuote([{ variantId: VARIANT, quantity: 2 }], [5]);
    await db.$transaction((tx) => transition(tx, SHOP, sent.id, action, status));
    expect(await getQuote(SHOP, sent.id)).toMatchObject({ status, attention: null });
  });
});
