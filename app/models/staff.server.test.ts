import { randomUUID } from "node:crypto";
import { type AdminApiContext, Session } from "@shopify/shopify-app-react-router/server";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import db from "../db.server";
import { ForbiddenError, NotFoundError } from "../lib/errors";
import { staff } from "../test/factories";
import type { Role } from "./actor";
import { redactShop } from "./privacy.server";
import {
  deleteView,
  getNotificationPrefs,
  getSavedViews,
  notificationPrefsFromForm,
  saveNotificationPrefs,
  saveView,
  setDiscountLimit,
  setRole,
  upsertStaffFromSession,
} from "./staff.server";

const SHOP = `vitest-${randomUUID()}.myshopify.com`;

afterAll(async () => {
  await redactShop(SHOP);
  await db.$disconnect();
});

type UserOverrides = Partial<NonNullable<Session["onlineAccessInfo"]>["associated_user"]>;

let nextUserId = 1000;
const onlineSession = (user: UserOverrides = {}) => {
  const id = user.id ?? nextUserId++;
  return new Session({
    id: `${SHOP}_${id}`,
    shop: SHOP,
    state: "",
    isOnline: true,
    onlineAccessInfo: {
      expires_in: 86400,
      associated_user_scope: "",
      associated_user: {
        id,
        first_name: "Ana",
        last_name: "Lopez",
        email: "ana@example.com",
        email_verified: true,
        account_owner: false,
        locale: "en",
        collaborator: false,
        ...user,
      },
    },
  });
};

test("store owner's first visit makes them OWNER", async () => {
  const staff = await upsertStaffFromSession(onlineSession({ account_owner: true }));
  expect(staff?.role).toBe("OWNER");
  expect(staff?.displayName).toBe("Ana Lopez");
  expect(staff?.email).toBe("ana@example.com");
});

test("normal staff first visit is REP", async () => {
  expect((await upsertStaffFromSession(onlineSession()))?.role).toBe("REP");
});

test("collaborator first visit is VIEWER", async () => {
  expect((await upsertStaffFromSession(onlineSession({ collaborator: true })))?.role).toBe("VIEWER");
});

test("a role changed in the app is kept on the next visit", async () => {
  const session = onlineSession();
  const staff = await upsertStaffFromSession(session);
  await db.staffMember.update({ where: { id: staff!.id }, data: { role: "MANAGER" } });

  expect((await upsertStaffFromSession(session))?.role).toBe("MANAGER");
});

test("name and language changes in Shopify are picked up", async () => {
  const id = nextUserId++;
  await upsertStaffFromSession(onlineSession({ id }));
  const staff = await upsertStaffFromSession(
    onlineSession({ id, first_name: "Anna", last_name: "Berg", locale: "de" }),
  );
  expect(staff?.displayName).toBe("Anna Berg");
  expect(staff?.locale).toBe("de");
  expect(await db.staffMember.count({ where: { shop: SHOP, shopifyUserId: BigInt(id) } })).toBe(1);
});

test("unverified email is not stored", async () => {
  const staff = await upsertStaffFromSession(onlineSession({ email_verified: false }));
  expect(staff?.email).toBeNull();
});

test("no name falls back to the email", async () => {
  const staff = await upsertStaffFromSession(onlineSession({ first_name: "", last_name: "" }));
  expect(staff?.displayName).toBe("ana@example.com");
});

test("offline session returns null", async () => {
  const session = new Session({ id: `offline_${SHOP}`, shop: SHOP, state: "", isOnline: false });
  expect(await upsertStaffFromSession(session)).toBeNull();
});

test("two requests at once on a first visit create one row", async () => {
  const session = onlineSession();
  await Promise.all([upsertStaffFromSession(session), upsertStaffFromSession(session)]);
  const userId = BigInt(session.onlineAccessInfo!.associated_user.id);
  expect(await db.staffMember.count({ where: { shop: SHOP, shopifyUserId: userId } })).toBe(1);
});

describe("setRole", () => {
  const admin = {} as AdminApiContext;
  const ROLE_SHOP = `vitest-${randomUUID()}.myshopify.com`;
  let userId = 1n;
  const member = (role: Role, shop = ROLE_SHOP) =>
    db.staffMember.create({
      data: { shop, shopifyUserId: userId++, displayName: `${role} ${userId}`, role },
    });
  const actorFor = (target: { shopifyUserId: bigint; role: string }) =>
    staff(ROLE_SHOP, admin, target.role as Role, target.shopifyUserId);

  beforeAll(async () => {
    await db.shop.create({ data: { id: ROLE_SHOP } });
  });
  afterAll(async () => {
    await redactShop(ROLE_SHOP);
  });

  test("an owner promotes a rep, and it's in the history", async () => {
    const owner = await member("OWNER");
    const rep = await member("REP");

    await setRole(actorFor(owner), rep.id, "MANAGER");

    expect((await db.staffMember.findUniqueOrThrow({ where: { id: rep.id } })).role).toBe("MANAGER");
    const event = await db.auditEvent.findFirstOrThrow({
      where: { shop: ROLE_SHOP, action: "team.role_changed" },
    });
    expect(event).toMatchObject({
      actorId: owner.shopifyUserId.toString(),
      data: { staffId: rep.id, from: "REP", to: "MANAGER" },
    });
  });

  test("the last owner can't be demoted", async () => {
    const shop = `vitest-${randomUUID()}.myshopify.com`;
    const owner = await member("OWNER", shop);
    await expect(
      setRole(staff(shop, admin, "OWNER", owner.shopifyUserId), owner.id, "MANAGER"),
    ).rejects.toMatchObject({ key: "team.errors.lastOwner" });
    await redactShop(shop);
  });

  test("a manager can't change roles", async () => {
    const manager = await member("MANAGER");
    const rep = await member("REP");
    await expect(setRole(actorFor(manager), rep.id, "MANAGER")).rejects.toBeInstanceOf(ForbiddenError);
  });

  test("staff from another shop can't be changed", async () => {
    const owner = await member("OWNER");
    const stranger = await member("REP", `vitest-${randomUUID()}.myshopify.com`);
    await expect(setRole(actorFor(owner), stranger.id, "OWNER")).rejects.toBeInstanceOf(NotFoundError);
    await redactShop(stranger.shop);
  });

  // M11.1
  test("an owner sets and clears a member's discount limit; other shops' staff and bad values are refused", async () => {
    const owner = await member("OWNER");
    const rep = await member("REP");
    await setDiscountLimit(actorFor(owner), rep.id, 22.5);
    expect((await db.staffMember.findUniqueOrThrow({ where: { id: rep.id } })).maxDiscountPct?.toNumber()).toBe(22.5);
    await setDiscountLimit(actorFor(owner), rep.id, null);
    expect((await db.staffMember.findUniqueOrThrow({ where: { id: rep.id } })).maxDiscountPct).toBeNull();
    expect(await db.auditEvent.count({ where: { shop: ROLE_SHOP, action: "team.discount_limit_changed" } })).toBe(2);

    await expect(setDiscountLimit(actorFor(owner), rep.id, 101)).rejects.toMatchObject({ key: "team.errors.discountLimit" });
    await expect(setDiscountLimit(actorFor(rep), rep.id, 50)).rejects.toBeInstanceOf(ForbiddenError);
    const stranger = await member("REP", `vitest-${randomUUID()}.myshopify.com`);
    await expect(setDiscountLimit(actorFor(owner), stranger.id, 10)).rejects.toBeInstanceOf(NotFoundError);
    await redactShop(stranger.shop);
  });

  test("two owners demoting each other at once leave one owner", async () => {
    const shop = `vitest-${randomUUID()}.myshopify.com`;
    await db.shop.create({ data: { id: shop } });
    const first = await member("OWNER", shop);
    const second = await member("OWNER", shop);

    const results = await Promise.allSettled([
      setRole(staff(shop, admin, "OWNER", first.shopifyUserId), second.id, "REP"),
      setRole(staff(shop, admin, "OWNER", second.shopifyUserId), first.id, "REP"),
    ]);

    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(await db.staffMember.count({ where: { shop, role: "OWNER" } })).toBe(1);
    await redactShop(shop);
  });
});

// M10.6: saved quote list views, per staff member.
describe("saved views", () => {
  const admin = {} as AdminApiContext;
  beforeAll(async () => {
    await db.staffMember.createMany({
      data: [
        { shop: SHOP, shopifyUserId: 501n, displayName: "Views A" },
        { shop: SHOP, shopifyUserId: 502n, displayName: "Views B" },
      ],
    });
  });

  test("save, replace by name, delete; each member sees only their own", async () => {
    const a = staff(SHOP, admin, "REP", 501n);
    const b = staff(SHOP, admin, "REP", 502n);
    await saveView(a, " Acme sent ", "q=acme&status=SENT");
    await saveView(a, "acme SENT", "q=acme");
    await saveView(a, "Mine", "assigned=me");
    expect(await getSavedViews(a)).toEqual([
      { name: "acme SENT", query: "q=acme" },
      { name: "Mine", query: "assigned=me" },
    ]);
    expect(await getSavedViews(b)).toEqual([]);
    await deleteView(b, "Mine"); // not b's: nothing happens
    await deleteView(a, "Mine");
    expect(await getSavedViews(a)).toEqual([{ name: "acme SENT", query: "q=acme" }]);
  });

  test("bad names, no filters and too many views are refused", async () => {
    const a = staff(SHOP, admin, "REP", 501n);
    await expect(saveView(a, "  ", "q=x")).rejects.toMatchObject({ key: "quotes.views.errors.name" });
    await expect(saveView(a, "x".repeat(41), "q=x")).rejects.toMatchObject({ key: "quotes.views.errors.name" });
    await expect(saveView(a, "Empty", "")).rejects.toMatchObject({ key: "quotes.views.errors.noFilters" });
    for (let i = 0; i < 19; i++) await saveView(a, `View ${i}`, `q=${i}`);
    await expect(saveView(a, "One too many", "q=z")).rejects.toMatchObject({ key: "quotes.views.errors.tooMany" });
    await saveView(a, "View 3", "q=replaced"); // replacing at the limit is fine
    expect((await getSavedViews(a)).find((view) => view.name === "View 3")?.query).toBe("q=replaced");
  });
});

test("notifications: a rep sees no manager-only switches, and saving keeps the manager choices", async () => {
  const admin = {} as AdminApiContext;
  await db.staffMember.create({ data: { shop: SHOP, shopifyUserId: 601n, displayName: "Prefs", notificationPrefs: { needsAttention: false } } });
  const rep = staff(SHOP, admin, "REP", 601n);

  const { types } = await getNotificationPrefs(rep);
  expect(types).toContain("quoteViewed");
  expect(types).not.toContain("needsAttention");
  expect(types).not.toContain("approvalNeeded");

  const form = new FormData(); // every switch off
  await saveNotificationPrefs(rep, notificationPrefsFromForm(form, "REP"));
  const manager = await getNotificationPrefs(staff(SHOP, admin, "MANAGER", 601n));
  expect(manager.types).toContain("needsAttention");
  expect(manager.prefs).toMatchObject({ quoteViewed: false, needsAttention: false, quoteRequested: true });
});
