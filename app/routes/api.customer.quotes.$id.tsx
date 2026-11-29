import type { ActionFunctionArgs } from "react-router";
import { z } from "zod";
import { UserError } from "../lib/errors";
import { rateLimit } from "../lib/rate-limit.server";
import { authenticateCustomer, customerAction, customerSetPoNumber } from "../models/customer-quotes.server";
import { requestQuoteAgain } from "../models/quote-request.server";

const bodySchema = z.union([
  z.object({ action: z.enum(["decline", "changes"]), message: z.string().trim().min(1).max(1000) }),
  z.object({ action: z.literal("po"), poNumber: z.string().max(100) }), // M9.3, "" clears it
  z.object({ action: z.literal("again"), message: z.string().trim().max(1000).default("") }), // M10.8
]);

// POST { action: "decline" | "changes", message } (M3.4), { action: "po", poNumber } (M9.3) or
// { action: "again", message? } (M10.8) → { ok, quoteLabel }. Preflight (OPTIONS) is answered
// inside authenticateCustomer.
export const action = async ({ request, params }: ActionFunctionArgs) => {
  const { actor, admin, companyIds, cors } = await authenticateCustomer(request);
  const body = bodySchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return cors(Response.json({ error: "errors.invalidInput" }, { status: 400 }));
  try {
    const id = params.id ?? "";
    if (body.data.action === "again") {
      // Each one emails the managers: a few an hour per buyer is plenty.
      if (!rateLimit(`again:${actor.shop}:${actor.customerId}`, 5, 3_600_000)) {
        return cors(Response.json({ error: "rateLimited" }, { status: 429 }));
      }
      const quoteLabel = await requestQuoteAgain(admin, actor, companyIds, id, body.data.message);
      return cors(Response.json({ ok: true, quoteLabel }));
    }
    if (body.data.action === "po") await customerSetPoNumber(actor, companyIds, id, body.data.poNumber);
    else await customerAction(actor, companyIds, id, body.data.action, body.data.message);
    return cors(Response.json({ ok: true }));
  } catch (error) {
    // NotFoundError (another company's quote) → 404, ConflictError (not SENT) → 409.
    if (error instanceof UserError) return cors(Response.json({ error: error.key }, { status: error.status }));
    throw error;
  }
};
