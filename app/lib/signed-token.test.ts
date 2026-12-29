import { createHmac } from "node:crypto";
import { afterEach, expect, test, vi } from "vitest";
import { isLinkOpen, quoteLink, signQuoteToken, verifyQuoteToken } from "./signed-token.server";

const payload = { shop: "a.myshopify.com", quoteId: "q1", version: 2, exp: Date.now() + 60_000 };

afterEach(() => {
  vi.unstubAllEnvs();
});

test("sign → verify returns the same payload", () => {
  expect(verifyQuoteToken(signQuoteToken(payload))).toEqual(payload);
});

// The format of links sent before 2026-12-30.
const oldToken = (value: unknown) => {
  const body = Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${body}.${createHmac("sha256", process.env.APP_SIGNING_SECRET ?? "").update(body).digest("base64url")}`;
};

test("links sent in the old, long format still open", () => {
  expect(verifyQuoteToken(oldToken(payload))).toEqual(payload);
});

test("the link is short, and a short signature doesn't open the old format", () => {
  expect(signQuoteToken({ ...payload, shop: "abstore-hixo2jwg.myshopify.com", quoteId: "cmy9amqom00064q18sk7wf4n2" }).length).toBeLessThan(80);
  const [body, sig] = oldToken(payload).split(".");
  const cut = Buffer.from(sig, "base64url").subarray(0, 16).toString("base64url");
  expect(verifyQuoteToken(`${body}.${cut}`)).toBeNull();
});

test("a changed signature character is rejected", () => {
  const token = signQuoteToken(payload);
  const last = token.at(-2) === "A" ? "B" : "A"; // not the final char: its low bits may be ignored
  const tampered = `${token.slice(0, -2)}${last}${token.slice(-1)}`;
  expect(verifyQuoteToken(tampered)).toBeNull();
});

test("a changed payload with the old signature is rejected", () => {
  const parts = signQuoteToken(payload).split(".");
  for (const [index, value] of ["b", "q2", "3", "zzzzzzzz"].entries()) {
    expect(verifyQuoteToken(parts.map((part, at) => (at === index ? value : part)).join("."))).toBeNull();
  }
});

test("the old secret works during rotation, and stops after", () => {
  vi.stubEnv("APP_SIGNING_SECRET", "old-secret");
  const token = signQuoteToken(payload);
  vi.stubEnv("APP_SIGNING_SECRET", "new-secret");
  vi.stubEnv("APP_SIGNING_SECRET_OLD", "old-secret");
  expect(verifyQuoteToken(token)).toEqual(payload);
  vi.stubEnv("APP_SIGNING_SECRET_OLD", "");
  expect(verifyQuoteToken(token)).toBeNull();
});

test("garbage never throws", () => {
  for (const token of ["", ".", "a.b.c", "a.b", "%%%.***", "eyJ4IjoxfQ.", `${"x".repeat(5000)}.y`]) {
    expect(verifyQuoteToken(token)).toBeNull();
  }
});

test("a signed non-object payload is rejected", () => {
  expect(verifyQuoteToken(oldToken(42))).toBeNull();
});

test("link: open until the quote's expiry + 7 days, also past 120 days; 120 days without an expiry", () => {
  const now = Date.UTC(2026, 0, 1);
  const day = 86_400_000;
  const expOf = (link: string) => verifyQuoteToken(link.split("/q/")[1])?.exp;
  const base = { shop: "a.myshopify.com", quoteId: "q1", version: 1 };

  expect(expOf(quoteLink("https://app.test/", base, now))).toBe(now + 120 * day);
  const signedOut = now - 1; // the 120 days are over
  expect(isLinkOpen(new Date(now - 7 * day + 1), signedOut, now)).toBe(true);
  expect(isLinkOpen(new Date(now - 7 * day), now + day, now)).toBe(false);
  expect(isLinkOpen(null, now + 1, now)).toBe(true);
  expect(isLinkOpen(null, signedOut, now)).toBe(false);
  expect(quoteLink("https://app.test/", base, now)).toMatch(/^https:\/\/app\.test\/q\/[^/]+$/);
});
