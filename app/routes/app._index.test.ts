import { afterAll, beforeAll, expect, test, vi } from "vitest";
import db from "../db.server";
import { redactShop } from "../models/privacy.server";
import { fakeShopify } from "../test/fake-shopify";
import { staff, testQuote, testShop } from "../test/factories";
import { loader } from "./app._index";

let SHOP: string;
const shopify = fakeShopify();
vi.mock("../models/actor.server", () => ({ getActor: vi.fn(async () => staff(SHOP, shopify.admin, "MANAGER", 1n)) }));

beforeAll(async () => {
  SHOP = (await testShop()).id;
});

afterAll(async () => {
  await redactShop(SHOP);
  await db.$disconnect();
});

const metrics = async () =>
  (
    await loader({ request: new Request("https://vendora.test/app"), params: {}, context: {} } as unknown as Parameters<typeof loader>[0])
  ).metrics;

test("ordered this month counts orders made this month, not old orders edited this month", async () => {
  const lastMonth = new Date(Date.now() - 40 * 86_400_000);
  const old = await testQuote(SHOP, { overrides: { status: "ORDERED" } }); // updatedAt = now
  await db.auditEvent.create({ data: { shop: SHOP, quoteId: old.id, actorType: "WEBHOOK", action: "quote.ordered", createdAt: lastMonth } });
  const fresh = await testQuote(SHOP, { overrides: { status: "ORDERED" } });
  await db.auditEvent.create({ data: { shop: SHOP, quoteId: fresh.id, actorType: "WEBHOOK", action: "quote.ordered" } });

  expect((await metrics()).ordered).toBe(1);
});
