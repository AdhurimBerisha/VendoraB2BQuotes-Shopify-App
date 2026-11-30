import { logger } from "../lib/logger.server";
import type { ActionFunctionArgs } from "react-router";
import { UserError } from "../lib/errors";
import { createI18n } from "../lib/i18n";
import db from "../db.server";
import { quoteAdminUrl } from "../models/flow.server";
import { createQuoteFromFlow } from "../models/quote-request.server";
import { quoteLabel } from "../models/quote.server";
import { authenticate } from "../shopify.server";

const HANDLE = "vendora-create-quote";

// M10.10: POST from Shopify Flow when a workflow runs the "Create quote" action
// (extensions/vendora-create-quote). The library checks Flow's HMAC. A 4XX fails the step and Flow shows
// `message` to the merchant; a 5XX makes Flow retry (up to 36 hours), so only unexpected errors get one.
export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin, payload } = await authenticate.flow(request);
  const shop: string = payload.shopify_domain;
  const runId: string = payload.action_run_id;
  if (payload.handle !== HANDLE) return Response.json({ message: "Unknown action." }, { status: 400 });

  try {
    const quote = await createQuoteFromFlow(admin, shop, runId, payload.properties ?? {});
    const shopRow = await db.shop.findUnique({ where: { id: shop }, select: { quotePrefix: true } });
    // Keep in step with extensions/vendora-create-quote/schema.graphql.
    return Response.json({
      return_value: { number: quoteLabel(shopRow?.quotePrefix ?? "Q-", quote.number), url: quoteAdminUrl(shop, quote.id) },
    });
  } catch (error) {
    if (error instanceof UserError) {
      const message = createI18n("en").t(error.key, error.params);
      logger.warn({ shop, runId, key: error.key }, "flow create quote refused");
      return Response.json({ message }, { status: 400 });
    }
    logger.error({ shop, runId, error }, "flow create quote failed");
    return Response.json({ message: "Vendora couldn't create the quote. Flow will try again." }, { status: 500 });
  }
};
