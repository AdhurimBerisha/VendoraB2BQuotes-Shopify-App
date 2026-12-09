import type { LoaderFunctionArgs } from "react-router";
import { z } from "zod";
import { authenticateCustomer, listCustomerQuotes } from "../models/customer-quotes.server";

const pageSchema = z.object({ view: z.enum(["open", "past"]), cursor: z.string().max(40).optional() });

// GET: the logged-in buyer's quotes for the customer account "Quotes" page (M3.4).
// M10.8: ?view=open|past&cursor= → { quotes, nextCursor }. Without view: the old array of the last
// 50, for extension versions still live while a backend deploy lands before `shopify app deploy`.
export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { actor, companyIds, cors } = await authenticateCustomer(request);
  const params = new URL(request.url).searchParams;
  if (!params.has("view")) return cors(Response.json((await listCustomerQuotes(actor.shop, companyIds)).quotes));
  const page = pageSchema.safeParse(Object.fromEntries(params));
  if (!page.success) return cors(Response.json({ error: "errors.invalidInput" }, { status: 400 }));
  return cors(Response.json(await listCustomerQuotes(actor.shop, companyIds, page.data)));
};

// The CORS preflight (OPTIONS) is routed to the action; authenticateCustomer answers it.
export const action = loader;
