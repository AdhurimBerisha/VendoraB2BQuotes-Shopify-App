import { afterAll, beforeAll, expect, test, vi } from "vitest";
import db from "../db.server";
import { redactShop } from "../models/privacy.server";
import { fakeShopify } from "../test/fake-shopify";
import { staff, testQuote, testShop } from "../test/factories";
import { action, loader } from "./app.quotes.new";

// The company picker, for an empty quote or a copy (M13.4), with getActor replaced by a test staff member.
const GLOBEX = "gid://shopify/CompanyLocation/2";
const VARIANTS = { "gid://shopify/ProductVariant/1": { price: "12.00" } };
let SHOP: string;
let OTHER_SHOP: string;
vi.mock("../models/actor.server", () => ({
  getActor: vi.fn(async () => {
    const company = { id: "gid://shopify/Company/2", name: "Globex", mainContact: { id: "gid://shopify/CompanyContact/2", customer: null } };
    const location = { id: GLOBEX, name: "HQ", currency: "USD", shippingAddress: { countryCode: "US" }, company };
    return staff(SHOP, fakeShopify({ others: { [GLOBEX]: { location, variants: VARIANTS } } }).admin);
  }),
}));

beforeAll(async () => {
  SHOP = (await testShop()).id;
  OTHER_SHOP = (await testShop()).id;
});

afterAll(async () => {
  await redactShop(SHOP);
  await redactShop(OTHER_SHOP);
  await db.$disconnect();
});

const args = (init: RequestInit, query = "") =>
  ({ request: new Request(`https://vendora.test/app/quotes/new${query}`, init), params: {}, context: {} }) as unknown;
const load = (query: string) => loader(args({}, query) as Parameters<typeof loader>[0]);
const post = (fields: Record<string, string>) =>
  action(args({ method: "POST", body: new URLSearchParams(fields) }) as Parameters<typeof action>[0]);

test("the page knows which quote it copies; another shop's quote is a 404", async () => {
  const quote = await testQuote(SHOP);
  const foreign = await testQuote(OTHER_SHOP);

  expect((await load("")).source).toBeNull();
  expect((await load(`?from=${quote.id}&q=glo`)).source).toEqual({ id: quote.id, label: `Q-${quote.number}`, currency: "USD" });
  await expect(load(`?from=${foreign.id}`)).rejects.toMatchObject({ init: { status: 404 } });
});

test("with a quote to copy its lines go to the chosen company, without one the quote is empty", async () => {
  const source = await testQuote(SHOP);
  const created = { ok: true, data: { id: expect.any(String), dropped: 0, pricesLost: false } };

  expect(await post({ from: source.id, locationId: GLOBEX })).toEqual(created);
  expect(await post({ locationId: GLOBEX })).toEqual(created);

  const quotes = await db.quote.findMany({
    where: { shop: SHOP, companyLocationId: GLOBEX },
    include: { currentVersion: { include: { lines: true } } },
    orderBy: { number: "asc" },
  });
  expect(quotes.map((quote) => quote.currentVersion!.lines.map((line) => [line.quantity, line.catalogPrice.toFixed(2)]))).toEqual([
    [[2, "12.00"]],
    [],
  ]);
});

test("no company chosen, or another shop's quote: an error and nothing is created", async () => {
  const source = await testQuote(SHOP);
  const foreign = await testQuote(OTHER_SHOP);
  const before = await db.quote.count({ where: { shop: SHOP } });

  expect(await post({ from: source.id })).toMatchObject({ ok: false, error: { key: "newQuote.locationRequired" } });
  expect(await post({ from: foreign.id, locationId: GLOBEX })).toMatchObject({ ok: false, error: { key: "errors.notFound" } });

  expect(await db.quote.count({ where: { shop: SHOP } })).toBe(before);
});
