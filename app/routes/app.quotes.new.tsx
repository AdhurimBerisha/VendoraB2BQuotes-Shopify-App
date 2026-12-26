import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useEffect, useRef } from "react";
import { useFetcher, useLoaderData, useNavigate, useSearchParams } from "react-router";
import { useTranslation } from "react-i18next";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { z } from "zod";
import ErrorBanner from "../components/ErrorBanner";
import useOpenQuote from "../components/useOpenQuote";
import { runAction, withUserErrors } from "../lib/action.server";
import { UserError } from "../lib/errors";
import { gid, parseForm } from "../lib/validation";
import { getActor } from "../models/actor.server";
import { requirePermission } from "../models/permissions";
import { createQuote, getQuote, quoteLabel } from "../models/quote.server";
import { getShop, orB2bLost } from "../models/shop.server";
import { duplicateQuote } from "../models/version.server";
import { searchCompanies } from "../shopify/companies.server";

// Choose a company location (B-3: nothing pre-selected; B-4: search instead of a capped list).
// M13.4: with ?from=<quote id> the new quote is a copy of that one ("Duplicate" → "For another company").
export const loader = withUserErrors(async ({ request }: LoaderFunctionArgs) => {
  const actor = await getActor(request);
  requirePermission(actor, "quote.create");
  const params = new URL(request.url).searchParams;
  const q = params.get("q")?.trim().slice(0, 100) ?? "";
  const from = params.get("from");
  const [source, shop] = from ? await Promise.all([getQuote(actor.shop, from), getShop(actor.shop)]) : [null, null];
  // M5.3: a store that lost B2B has no companies to choose from (the banner in app.tsx says why).
  const companies = await orB2bLost(actor.shop, { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } }, () =>
    searchCompanies(actor.admin, q || undefined),
  );
  return {
    source: source && {
      id: source.id,
      label: quoteLabel(shop?.quotePrefix ?? "Q-", source.number),
      currency: source.currencyCode,
    },
    companies: companies.nodes.map((company) => ({
      id: company.id,
      name: company.name,
      hasContact: !!company.mainContact,
      locations: company.locations.nodes.map((location) => ({
        id: location.id,
        name: location.name,
        currency: location.currency,
      })),
    })),
    hasMore: companies.pageInfo.hasNextPage,
  };
});

const createSchema = z.object({ locationId: gid("CompanyLocation"), from: z.string().max(40).optional() });

export const action = async ({ request }: ActionFunctionArgs) => {
  const actor = await getActor(request);
  const form = await request.formData();
  return runAction(async () => {
    // The one field a user can leave empty here: say so in words, not "locationId".
    if (!form.get("locationId")) throw new UserError("newQuote.locationRequired");
    const { locationId, from } = parseForm(form, createSchema);
    if (from) return duplicateQuote(actor, from, locationId);
    const quote = await createQuote(actor, { locationId });
    return { id: quote.id, dropped: 0, pricesLost: false };
  });
};

export default function NewQuote() {
  const { source, companies, hasMore } = useLoaderData<typeof loader>();
  const { t } = useTranslation();
  const fetcher = useFetcher<typeof action>();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const searchTimer = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => () => clearTimeout(searchTimer.current), []);

  useOpenQuote(fetcher.state === "idle" && fetcher.data?.ok ? fetcher.data.data : null);

  const search = (value: string) => {
    const next = new URLSearchParams(source ? { from: source.id } : {});
    if (value) next.set("q", value);
    navigate(`?${next}`);
  };

  return (
    <s-page heading={source ? t("newQuote.copyTitle", { label: source.label }) : t("newQuote.title")}>
      <s-link slot="breadcrumb-actions" href={source ? `/app/quotes/${source.id}` : "/app/quotes"}>
        {source ? source.label : t("nav.quotes")}
      </s-link>
      <ErrorBanner result={fetcher.data} />
      <s-section heading={t("newQuote.chooseLocation")}>
        <fetcher.Form method="post">
          {source && <input type="hidden" name="from" value={source.id} />}
          <s-stack direction="block" gap="base">
            {source && <s-paragraph>{t("newQuote.copyHelp", { currency: source.currency })}</s-paragraph>}
            <s-search-field
              label={t("newQuote.searchCompanies")}
              placeholder={t("newQuote.searchPlaceholder")}
              value={params.get("q") ?? ""}
              onInput={(event) => {
                const value = event.currentTarget.value;
                clearTimeout(searchTimer.current);
                searchTimer.current = setTimeout(() => search(value), 300);
              }}
            ></s-search-field>
            {companies.length === 0 ? (
              <s-paragraph>{t("newQuote.noCompanies")}</s-paragraph>
            ) : (
              <s-choice-list label={t("newQuote.location")} name="locationId">
                {companies.flatMap((company) =>
                  company.locations.map((location) => (
                    <s-choice key={location.id} value={location.id} disabled={!company.hasContact}>
                      {company.name} · {location.name}
                      <s-text slot="details">{company.hasContact ? location.currency : t("newQuote.noMainContact")}</s-text>
                    </s-choice>
                  )),
                )}
              </s-choice-list>
            )}
            {hasMore && <s-text color="subdued">{t("newQuote.refineSearch")}</s-text>}
            <s-button type="submit" variant="primary" {...(fetcher.state !== "idle" ? { loading: true } : {})}>
              {t(source ? "quote.actions.duplicate" : "newQuote.create")}
            </s-button>
          </s-stack>
        </fetcher.Form>
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
