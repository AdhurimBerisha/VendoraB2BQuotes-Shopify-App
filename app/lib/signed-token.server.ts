import { createHmac, timingSafeEqual } from "node:crypto";

// Signed customer links (M3.2): <base64url payload>.<base64url HMAC-SHA256>.
// APP_SIGNING_SECRET_OLD keeps old links working while the secret is rotated.
type QuoteTokenPayload = { shop: string; quoteId: string; version: number; exp: number };

const DAY_MS = 86_400_000;

const hmac = (secret: string, body: string) => createHmac("sha256", secret).update(body).digest();

const signQuoteToken = (payload: QuoteTokenPayload): string => {
  const secret = process.env.APP_SIGNING_SECRET;
  if (!secret) throw new Error("APP_SIGNING_SECRET is not set");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${body}.${hmac(secret, body).toString("base64url")}`;
};

// The payload, or null for anything wrong (format, signature). Never throws. Whether it is still open: isLinkOpen.
const verifyQuoteToken = (token: string): QuoteTokenPayload | null => {
  const [body, sig, extra] = token.split(".");
  if (!body || !sig || extra !== undefined) return null;
  const given = Buffer.from(sig, "base64url");
  const secrets = [process.env.APP_SIGNING_SECRET, process.env.APP_SIGNING_SECRET_OLD].filter(
    (secret): secret is string => !!secret,
  );
  const signed = secrets.some((secret) => {
    const expected = hmac(secret, body);
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
  if (!signed) return null;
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
