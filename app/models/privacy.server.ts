import { logger } from "../lib/logger.server";
import db from "../db.server";

const customerGid = (id: number) => `gid://shopify/Customer/${id}`;

// Every table that has a `shop` column must be listed here.
// privacy.server.test.ts fails if a new shop-scoped model is added and forgotten.
const redactShop = async (shop: string) => {
  await db.$transaction([
    db.auditEvent.deleteMany({ where: { shop } }),
    db.import.deleteMany({ where: { shop } }),
    db.privacyRequest.deleteMany({ where: { shop } }),
    db.quoteMessage.deleteMany({ where: { shop } }),
    db.quote.deleteMany({ where: { shop } }), // versions and lines cascade
    db.session.deleteMany({ where: { shop } }),
    db.shop.deleteMany({ where: { id: shop } }),
    db.staffMember.deleteMany({ where: { shop } }),
    db.webhookEvent.deleteMany({ where: { shop } }),
  ]);
};

const redactCustomer = async (shop: string, customerId: number) => {
  const gid = customerGid(customerId);
  // In order: the attention update finds the quotes by this customer's history, before it is anonymised.
  await db.$transaction([
    db.quote.updateMany({
      where: { shop, contactCustomerId: gid },
      data: { contactCustomerId: "redacted", companyContactId: "redacted" },
    }),
    // What they wrote when asking for changes, kept on the quote's attention item until a new version.
    db.$executeRaw`
      UPDATE "Quote" SET attention = (
        SELECT jsonb_agg(CASE WHEN item->>'code' = 'CHANGES_REQUESTED' THEN item - 'message' ELSE item END)
        FROM jsonb_array_elements(attention) AS item
      )
      WHERE shop = ${shop} AND jsonb_typeof(attention) = 'array' AND id IN (
        SELECT "quoteId" FROM "AuditEvent"
        WHERE shop = ${shop} AND "actorType" = 'CUSTOMER' AND "actorId" = ${gid} AND action = 'quote.changes_requested'
      )`,
    // History entries keep what happened, not the text they wrote (decline and change requests).
    db.$executeRaw`
      UPDATE "AuditEvent" SET "actorId" = 'redacted', data = data - 'message'
      WHERE shop = ${shop} AND "actorType" = 'CUSTOMER' AND "actorId" = ${gid}`,
    db.quoteMessage.deleteMany({ where: { shop, customerId: gid } }), // M12.5: what they wrote
  ]);
};

// Stores the customer's data for the merchant to hand over (download UI: M2.8).
const collectCustomerData = async (shop: string, customerId: number) => {
  const gid = customerGid(customerId);
  const [messages, written] = await Promise.all([
    db.quoteMessage.findMany({ where: { shop, customerId: gid }, orderBy: { createdAt: "asc" } }), // M12.5
    // A decline's message is only in the history (a change request's is also a QuoteMessage).
    db.auditEvent.findMany({
      where: { shop, actorType: "CUSTOMER", actorId: gid, action: "quote.declined" },
      orderBy: { createdAt: "asc" },
    }),
  ]);
  const declines = written.flatMap((event) => {
    const message = (event.data as { message?: unknown } | null)?.message;
    return typeof message === "string" && message ? [{ quoteId: event.quoteId, body: message, createdAt: event.createdAt }] : [];
  });
  const quotes = await db.quote.findMany({
    // M12.5: also quotes where they wrote but aren't the contact (a colleague's company quote).
    where: {
      shop,
      OR: [
        { contactCustomerId: gid },
        { messages: { some: { customerId: gid } } },
        { id: { in: declines.flatMap((decline) => (decline.quoteId ? [decline.quoteId] : [])) } },
      ],
    },
    include: { versions: { include: { lines: true }, orderBy: { versionNumber: "asc" } } },
  });
  await db.privacyRequest.create({
    data: {
      shop,
      topic: "customers/data_request",
      customerGid: gid,
      result: quotes.map((quote) => ({
        id: quote.id,
        number: quote.number,
        status: quote.status,
        companyId: quote.companyId,
        companyLocationId: quote.companyLocationId,
        companyContactId: quote.companyContactId,
        currencyCode: quote.currencyCode,
        versions: quote.versions.map((version) => ({
          versionNumber: version.versionNumber,
          total: version.total.toString(),
          lines: version.lines.map((line) => ({
            variantId: line.variantId,
            title: line.titleSnapshot,
            quantity: line.quantity,
            lineTotal: line.lineTotal.toString(),
          })),
        })),
        draftOrderId: quote.draftOrderId,
        createdAt: quote.createdAt.toISOString(),
        messages: [...messages, ...declines]
          .filter((message) => message.quoteId === quote.id)
          .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
          .map((message) => ({ body: message.body, createdAt: message.createdAt.toISOString() })),
      })),
    },
  });
};

// Shopify sends the customer id as a number; anything else means there's nothing to match.
const payloadCustomerId = (payload: Record<string, unknown>) => {
  const customer = payload.customer as { id?: unknown } | undefined;
  const id = Number(customer?.id);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
};

const handlePrivacyWebhook = async (
  topic: string,
  payload: Record<string, unknown>,
  shop: string,
) => {
  if (topic === "SHOP_REDACT") {
    // Sent ~48 h after an uninstall. If the shop installed the app again since then, its data is in use: keep it.
    // ponytail: trusts uninstalledAt (set by app/uninstalled, which Shopify retries); ask Shopify if that ever proves wrong.
    const installed = await db.shop.count({ where: { id: shop, uninstalledAt: null } });
    if (installed) {
      logger.warn({ shop }, "shop/redact ignored: the app is installed again");
      return;
    }
    return redactShop(shop);
  }

  const customerId = payloadCustomerId(payload);
  if (customerId === null) {
    logger.warn({ topic, shop }, "privacy webhook without customer id");
    return;
  }
  if (topic === "CUSTOMERS_REDACT") return redactCustomer(shop, customerId);
  if (topic === "CUSTOMERS_DATA_REQUEST") return collectCustomerData(shop, customerId);
  throw new Error(`Unhandled privacy topic ${topic}`);
};

export { collectCustomerData, handlePrivacyWebhook, redactCustomer, redactShop };
