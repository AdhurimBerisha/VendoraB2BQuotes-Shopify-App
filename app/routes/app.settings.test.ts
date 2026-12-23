import { afterAll, beforeAll, expect, test, vi } from "vitest";
import db from "../db.server";
import { redactShop } from "../models/privacy.server";
import { fakeShopify } from "../test/fake-shopify";
import { staff, testQuote, testShop } from "../test/factories";
import { action } from "./app.settings";

let SHOP: string;
const shopify = fakeShopify();
vi.mock("../models/actor.server", () => ({ getActor: vi.fn(async () => staff(SHOP, shopify.admin, "OWNER", 1n)) }));

beforeAll(async () => {
  SHOP = (await testShop({ nextQuoteNumber: 1001 })).id;
});

afterAll(async () => {
  await redactShop(SHOP);
  await db.$disconnect();
});

const post = (fields: Record<string, string>) => {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  return action({
    request: new Request("https://vendora.test/app/settings", { method: "POST", body: form }),
    params: {},
    context: {},
  } as unknown as Parameters<typeof action>[0]);
};

const general = (fields: Record<string, string>) =>
  post({ intent: "saveGeneral", quotePrefix: "Q-", defaultExpiryDays: "30", notifyEmails: "", ...fields });

test("Team: a refused discount limit leaves the role unchanged too", async () => {
  const member = await db.staffMember.create({ data: { shop: SHOP, shopifyUserId: 50n, displayName: "Rep", role: "REP" } });

  const result = await post({ intent: "saveMember", staffId: member.id, role: "MANAGER", maxDiscountPct: "150" });

  expect(result).toMatchObject({ ok: false });
  expect(await db.staffMember.findUniqueOrThrow({ where: { id: member.id } })).toMatchObject({ role: "REP", maxDiscountPct: null });
});

test("General: an untouched next number doesn't fail after quotes were made since the page loaded", async () => {
  // The page showed 1001; two quotes were created meanwhile (the counter is now 1003).
  await testQuote(SHOP);
  await testQuote(SHOP);

  const result = await general({ quotePrefix: "INV-", nextQuoteNumber: "1001", loadedNextQuoteNumber: "1001" });

  expect(result).toMatchObject({ ok: true });
  expect(await db.shop.findUniqueOrThrow({ where: { id: SHOP } })).toMatchObject({ quotePrefix: "INV-", nextQuoteNumber: 1003 });
});

test("General: a number typed lower than the counter is still refused", async () => {
  const result = await general({ nextQuoteNumber: "1002", loadedNextQuoteNumber: "1001" });

  expect(result).toMatchObject({ ok: false, error: { key: "settings.errors.numberTooLow" } });
});

test("General: the buyer reminder is saved; empty turns it off; over 30 days is refused", async () => {
  const saved = async () => (await db.shop.findUniqueOrThrow({ where: { id: SHOP } })).buyerReminderDays;
  const number = { nextQuoteNumber: "1", loadedNextQuoteNumber: "1" };

  await general({ ...number, buyerReminderDays: "3" });
  expect(await saved()).toBe(3);
  expect(await general({ ...number, buyerReminderDays: "31" })).toMatchObject({ ok: false });
  expect(await saved()).toBe(3);
  await general({ ...number, buyerReminderDays: "" });
  expect(await saved()).toBeNull();
});
