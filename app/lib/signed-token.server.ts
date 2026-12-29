import { createHmac, timingSafeEqual } from "node:crypto";

// Signed customer links (M3.2): <store handle>.<quote id>.<version>.<exp in base 36>.<signature>. Short, because
// Shopify's invoice email shows the whole link. The signature is HMAC-SHA256 cut to 128 bits.
// Links sent before 2026-12-30 are <base64url JSON payload>.<full signature> and still open.
// APP_SIGNING_SECRET_OLD keeps old links working while the secret is rotated.
type QuoteTokenPayload = { shop: string; quoteId: string; version: number; exp: number };

const DAY_MS = 86_400_000;
const SHOP_SUFFIX = ".myshopify.com";
const SHORT_SIGNATURE_BYTES = 16;

const hmac = (secret: string, body: string) => createHmac("sha256", secret).update(body).digest();

const signQuoteToken = (payload: QuoteTokenPayload): string => {
  const secret = process.env.APP_SIGNING_SECRET;
  if (!secret) throw new Error("APP_SIGNING_SECRET is not set");
  const { shop, quoteId, version, exp } = payload;
  const body = [shop.replace(/\.myshopify\.com$/, ""), quoteId, version, exp.toString(36)].join(".");
  return `${body}.${hmac(secret, body).subarray(0, SHORT_SIGNATURE_BYTES).toString("base64url")}`;
};

// Signed with the current or the old secret? `bytes`: how much of the signature the link carries.
const isSigned = (body: string, sig: string, bytes: number): boolean => {
  const given = Buffer.from(sig, "base64url");
  return [process.env.APP_SIGNING_SECRET, process.env.APP_SIGNING_SECRET_OLD].some((secret) => {
    if (!secret || given.length !== bytes) return false;
    return timingSafeEqual(given, hmac(secret, body).subarray(0, bytes));
  });
};

// The payload, or null for anything wrong (format, signature). Never throws. Whether it is still open: isLinkOpen.
const verifyQuoteToken = (token: string): QuoteTokenPayload | null => {
  const parts = token.split(".");
  if (parts.length === 5) {
    const [handle, quoteId, version, exp, shortSig] = parts;
    if (!isSigned(parts.slice(0, 4).join("."), shortSig, SHORT_SIGNATURE_BYTES)) return null;
    return { shop: `${handle}${SHOP_SUFFIX}`, quoteId, version: Number(version), exp: parseInt(exp, 36) };
  }
  const [body, sig] = parts;
  if (parts.length !== 2 || !isSigned(body, sig, 32)) return null;
  try {
    const payload: unknown = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    if (typeof payload !== "object" || payload === null) return null;
    const { shop, quoteId, version, exp } = payload as Record<string, unknown>;
    if (typeof shop !== "string" || typeof quoteId !== "string") return null;
    if (typeof version !== "number" || typeof exp !== "number") return null;
    return { shop, quoteId, version, exp };
  } catch {
    return null;
  }
};

// A quote's link still opens for 7 days after the quote expires. Checked against the quote's date now,
// not the date when the link was sent: extending the quote keeps the buyer's link working (M13.1).
// Only a quote without an expiry date uses the date signed into the link (`exp`).
const isLinkOpen = (expiresAt: Date | null, exp: number, now = Date.now()) =>
  expiresAt ? expiresAt.getTime() + 7 * DAY_MS > now : exp > now;

// Link for a sent version. The 120 days count only for a quote without an expiry date (isLinkOpen).
const quoteLink = (
  appUrl: string,
  quote: { shop: string; quoteId: string; version: number },
  now = Date.now(),
) => {
  const token = signQuoteToken({ ...quote, exp: now + 120 * DAY_MS });
  return `${appUrl.replace(/\/$/, "")}/q/${token}`;
};

export { isLinkOpen, quoteLink, signQuoteToken, verifyQuoteToken };
export type { QuoteTokenPayload };
