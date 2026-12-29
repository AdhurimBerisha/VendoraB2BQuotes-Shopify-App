import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useCallback, useEffect, useState } from "react";
import { useFetcher, useLoaderData, useNavigate } from "react-router";
import { useTranslation } from "react-i18next";
import { useAppBridge } from "@shopify/app-bridge-react";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { z } from "zod";
import ErrorBanner from "../components/ErrorBanner";
import StatusBadge from "../components/StatusBadge";
import useOpenQuote from "../components/useOpenQuote";
import usePollWhile from "../components/usePollWhile";
import db from "../db.server";
import { runAction, withUserErrors } from "../lib/action.server";
import { formatDateTime, localDateString } from "../lib/dates";
import { downloadFrom } from "../lib/download";
import { D, type Money, formatMoney } from "../lib/money";
import { gid, parseForm } from "../lib/validation";
import { getActor } from "../models/actor.server";
import { mayDecide, parseRules } from "../models/approval";
import { decide, submitQuote } from "../models/approval.server";
import { ATTENTION_ACTIONS, type AttentionAction, type AttentionCode, attentionItems } from "../models/attention";
import { resolveAttention } from "../models/attention-actions.server";
import { quoteHistory } from "../models/audit.server";
import { can, requirePermission } from "../models/permissions";
import { BLOCKING, CHOICES, type LineProblem, breaksLabel, marginOf, storedBreaks } from "../models/pricing";
import { cancelQuote, getQuote, quoteLabel, savePaymentTerms, setExpiry, setPoNumber } from "../models/quote.server";
import { getShop } from "../models/shop.server";
import { listMessages, postStaffMessage, unansweredMessage } from "../models/messages.server";
import { listStaff } from "../models/staff.server";
import { requestSync, sendQuote } from "../models/sync.server";
import { logger } from "../lib/logger.server";
import { changeText } from "../models/quote";
import { diffVersions, duplicateQuote, reviseQuote, reviseWithQuantities, saveDraftLines } from "../models/version.server";
import { getCompanyLocation, getContact } from "../shopify/companies.server";
import { canViewCosts } from "../shopify/products.server";
import { getDraftOrderSummary, getPaymentTermsTemplates } from "../shopify/draft-orders.server";

// Shopify data shown on the page; if Shopify fails, the quote still shows.
const orNull = async <T,>(what: string, fn: () => Promise<T>): Promise<T | null> => {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof Response) throw error;
    logger.warn({ what, message: error instanceof Error ? error.message : String(error) }, "quote page: Shopify data unavailable");
    return null;
  }
};

const problemsOf = (json: unknown): LineProblem[] => (Array.isArray(json) ? (json as LineProblem[]) : []);
const percentText = (value: Money | null) => (value === null ? "" : value.toString());

export const loader = withUserErrors(async ({ request, params }: LoaderFunctionArgs) => {
  const actor = await getActor(request);
  requirePermission(actor, "quote.view");
  const [quote, shop] = await Promise.all([getQuote(actor.shop, params.id ?? ""), getShop(actor.shop)]);
  const version = quote.currentVersion;
  const prefix = shop?.quotePrefix ?? "Q-";
  const timezone = shop?.timezone ?? "UTC";
  const money = (value: Money) => formatMoney(value, quote.currencyCode, actor.locale);
  const when = (date: Date) => formatDateTime(date, actor.locale, timezone);

  const [versions, events, staff, pendingApproval, location, contact, draft, seesCosts, messages] = await Promise.all([
    db.quoteVersion.findMany({
      where: { quoteId: quote.id },
      include: { lines: { orderBy: { position: "asc" } } },
      orderBy: { versionNumber: "asc" },
    }),
    quoteHistory(actor.shop, quote.id),
    listStaff(actor.shop),
    version
      ? db.approval.findFirst({ where: { versionId: version.id, decision: null }, orderBy: { createdAt: "desc" } })
      : Promise.resolve(null),
    orNull("location", () => getCompanyLocation(actor.admin, quote.companyLocationId)),
    orNull("contact", () => getContact(actor.admin, quote.companyContactId)), // shown, never stored (D-10)
    quote.draftOrderId ? orNull("draft order", () => getDraftOrderSummary(actor.admin, quote.draftOrderId!)) : null,
    // M10.2: Shopify's "View product costs" decides who sees costs and margins.
    actor.userId === null ? false : orNull("cost access", () => canViewCosts(actor.admin, actor.shop, actor.userId!.toString())),
    listMessages(actor.shop, quote.id), // M12.5
  ]);
  // Costs are in the shop's currency, so only quotes in that currency have a margin (M10.2).
  const shopCurrency = shop?.currencyCode ?? quote.currencyCode;
  const showCosts = seesCosts === true && quote.currencyCode === shopCurrency;
  // M12.4: the quote's margin is over the chosen lines, like its totals.
  const margin =
    version && showCosts ? marginOf(version.lines.filter((line) => line.selected), version.subtotal, version.total) : null;
  const staffName = (userId: bigint | string | null) =>
    userId === null ? null : (staff.find((member) => member.shopifyUserId.toString() === userId.toString())?.displayName ?? null);
  const address = location?.shippingAddress;
  const isOwn = actor.userId !== null && quote.assignedToUserId === actor.userId;
  // M10.4: terms can change while the quote is a draft; the choices come from Shopify (cached).
  const termsEditable = quote.status === "DRAFT" && can(actor, "quote.edit");
  const termsTemplates = termsEditable ? await orNull("payment terms", () => getPaymentTermsTemplates(actor.admin)) : null;
  // M10.3: buyer views (public page, PDF, customer account), from the history already loaded.
  const views = events.filter((event) => event.action === "quote.viewed");
  const lastSent = events.filter((event) => event.action === "quote.sent").at(-1);
  const lastView = views.at(-1);

  return {
    quote: {
      id: quote.id,
      label: quoteLabel(prefix, quote.number),
      status: quote.status,
      syncStatus: quote.syncStatus,
      syncError: quote.syncError,
      lockVersion: quote.lockVersion,
      currency: quote.currencyCode,
      rep: staffName(quote.assignedToUserId),
      expires: quote.expiresAt ? when(quote.expiresAt) : null,
      expiresOn: quote.expiresAt ? localDateString(quote.expiresAt, timezone) : "",
      poNumber: quote.poNumber ?? "",
      paymentTerms: { templateId: quote.paymentTermsTemplateId ?? "", name: quote.paymentTermsName, depositPct: quote.depositPct },
      views: lastView ? { count: views.length, at: when(lastView.createdAt) } : null,
      notViewed: quote.status === "SENT" && !!lastSent && (!lastView || lastView.createdAt < lastSent.createdAt),
      today: localDateString(new Date(), timezone),
      draftOrderNumericId: quote.draftOrderId?.split("/").pop() ?? null,
      orderNumericId: quote.orderId?.split("/").pop() ?? null,
      attention: attentionItems(quote.attention).map((item) => ({ code: item.code, message: item.message ?? "" })),
    },
    version: version && {
      number: version.versionNumber,
      // A cancelled or expired draft keeps an unlocked version, but it's closed (saveDraftLines).
      locked: !!version.lockedAt || quote.status !== "DRAFT",
      quoteDiscountPct: percentText(version.quoteDiscountPct),
      listTotal: money(version.listTotal),
      discountTotal: money(version.discountTotal),
      total: money(version.total),
      lines: version.lines.map((line) => ({
        key: line.id,
        variantId: line.variantId,
        custom: line.variantId === null,
        title: line.titleSnapshot,
        sku: line.sku ?? "",
        quantity: line.quantity,
        catalogPrice: line.variantId === null ? "" : money(line.catalogPrice),
        // A custom line's price is edited in the "Your price" column (stored as its catalog price).
        overridePrice: percentText(line.variantId === null ? line.catalogPrice : line.overridePrice),
        discountPct: percentText(line.discountPct),
        lineTotal: money(line.lineTotal),
        problems: problemsOf(line.problems),
        // M12.3: staff's own breaks are edited; the label also shows Shopify's.
        priceBreaks: line.ownPriceBreaks
          ? storedBreaks(line.priceBreaks).map((priceBreak) => ({
              minimumQuantity: String(priceBreak.minimumQuantity),
              price: priceBreak.price.toString(),
            }))
          : [],
        breaksLabel: breaksLabel(line.priceBreaks, money),
        choice: line.choice ?? "", // M12.4: "" = required
        selected: line.selected,
        // M10.2, empty unless this staff member may see costs (never sent to the browser otherwise).
        unitCost: showCosts ? percentText(line.unitCost) : "",
        cost: showCosts && line.unitCost ? money(line.unitCost) : "",
        marginPct: (showCosts && marginOf([line], version.subtotal, version.total).marginPct?.toString()) || "",
      })),
      margin: margin && {
        pct: margin.marginPct?.toString() ?? null,
        profit: money(margin.revenue.minus(margin.cost)),
        linesWithCost: margin.linesWithCost,
        lines: margin.lines,
      },
    },
    costs: {
      show: showCosts,
      // For staff who see costs, on a quote in another currency than the costs.
      otherCurrency: seesCosts === true && !showCosts ? { costs: shopCurrency, quote: quote.currencyCode } : null,
    },
    customer: {
      company: location?.company.name ?? null,
      location: location?.name ?? null,
      contactName: contact?.customer?.displayName ?? null,
      contactEmail: contact?.customer?.defaultEmailAddress?.emailAddress ?? null,
      buyerMessage: version?.internalNote ?? null, // set by the storefront quote button (M3.5)
      address: address
        ? [address.recipient, address.address1, address.address2, [address.zip, address.city].filter(Boolean).join(" "), address.countryCode]
            .filter(Boolean)
            .join(", ")
        : null,
    },
    approval: pendingApproval && {
      // M11.1: "self" = this viewer requested it or approved level 1 while the shop wants another person.
      decide: mayDecide(pendingApproval, {
        userId: actor.userId,
        canApprove: can(actor, "quote.approve"),
        canApproveOwner: can(actor, "quote.approve.owner"),
        requireDifferentApprover: parseRules(shop?.approvalRules).requireDifferentApprover,
      }),
      selfRequested: actor.userId !== null && pendingApproval.requestedBy === actor.userId,
      reasons: (pendingApproval.reasons as { code: string; detail?: string }[]).map((reason) => ({
        code: reason.code,
        detail: reason.detail ?? "",
      })),
      requestedBy: staffName(pendingApproval.requestedBy),
      level: pendingApproval.level, // M11.1: 2 = owner sign-off
      firstApprover: staffName(pendingApproval.previousApprover),
    },
    shopify: draft && {
      status: draft.status,
      invoiceSentAt: draft.invoiceSentAt ? when(new Date(draft.invoiceSentAt)) : null,
      subtotal: money(D(draft.subtotalPriceSet.presentmentMoney.amount)),
      tax: money(D(draft.totalTaxSet.presentmentMoney.amount)),
      total: money(D(draft.totalPriceSet.presentmentMoney.amount)),
      orderName: draft.order?.name ?? null,
    },
    versions: versions.map((item, index) => ({
      number: item.versionNumber,
      created: when(item.createdAt),
      author: staffName(item.createdByUserId),
      total: money(item.total),
      locked: !!item.lockedAt,
      changes: index === 0 ? [] : diffVersions(versions[index - 1], item, money),
    })),
    history: events.map((event) => ({
      id: event.id,
      at: when(event.createdAt),
      action: event.action,
      actorType: event.actorType,
      actor: event.actorType === "STAFF" ? staffName(event.actorId) : null,
    })),
    // M12.5: the thread with the buyer, oldest first. null author = the buyer.
    messages: messages.map((message) => ({
      id: message.id,
      at: when(message.createdAt),
      author: message.author === "STAFF" ? (staffName(message.staffUserId) ?? "") : null,
      body: message.body,
    })),
    unanswered: ["DRAFT", "PENDING_APPROVAL", "APPROVED", "SENT"].includes(quote.status) ? unansweredMessage(messages) : null,
    perms: {
      create: can(actor, "quote.create"),
      edit: can(actor, "quote.edit"),
      submit: can(actor, "quote.submit"),
      send: can(actor, "quote.send"),
      cancel: can(actor, "quote.cancel.any") || (isOwn && can(actor, "quote.cancel.own")),
      import: can(actor, "import.run"),
      retry: can(actor, "attention.resolve"),
      setExpiry: can(actor, "quote.edit") && ["DRAFT", "PENDING_APPROVAL", "APPROVED", "SENT"].includes(quote.status),
      setPoNumber: can(actor, "quote.edit") && ["DRAFT", "PENDING_APPROVAL", "APPROVED", "SENT"].includes(quote.status),
      message: can(actor, "quote.send") && quote.status === "SENT" && !!quote.draftOrderId, // M12.5
    },
    termsTemplates: termsTemplates?.map((template) => ({ id: template.id, name: template.name })) ?? null,
  };
});

// "" → null; otherwise a non-negative decimal.
const optionalDecimal = (max?: number) =>
  z
    .string()
    .trim()
    .transform((value) => value.replace(",", "."))
    .refine((value) => value === "" || (/^\d{1,10}(\.\d{1,4})?$/.test(value) && (max === undefined || Number(value) <= max)))
    .transform((value) => (value === "" ? null : D(value)));

const requiredDecimal = optionalDecimal().transform((value, ctx) => {
  if (value !== null) return value;
  ctx.addIssue({ code: "custom", message: "price required" });
  return z.NEVER;
});

const quantitySchema = z.coerce.number().int().min(1).max(100_000);
// M12.3: staff's own price breaks; none = Shopify's breaks apply.
const priceBreaksSchema = z
  .array(z.object({ minimumQuantity: z.coerce.number().int().min(2).max(100_000), price: requiredDecimal }))
  .max(5)
  .default([])
  .refine((breaks) => new Set(breaks.map((priceBreak) => priceBreak.minimumQuantity)).size === breaks.length);
// M12.4: null = required.
const choiceSchema = z.enum(CHOICES).nullable().default(null);
const lineSchema = z.union([
  z.object({
    variantId: gid("ProductVariant"),
    quantity: quantitySchema,
    overridePrice: optionalDecimal(),
    discountPct: optionalDecimal(100),
    priceBreaks: priceBreaksSchema,
    choice: choiceSchema,
  }),
  // M9.2: freight, fees, services: a name and a price, no product.
  z.object({
    custom: z.object({
      title: z.string().trim().min(1).max(255),
      price: requiredDecimal,
      // M10.2: left out by staff who can't see costs, so the saved cost is kept.
      cost: optionalDecimal().optional(),
    }),
    quantity: quantitySchema,
    discountPct: optionalDecimal(100),
    priceBreaks: priceBreaksSchema,
    choice: choiceSchema,
  }),
]);

const intentSchema = z.discriminatedUnion("intent", [
  z.object({
    intent: z.literal("saveLines"),
    lockVersion: z.coerce.number().int(),
    lines: z.string().transform((text, ctx) => {
      try {
        return z.array(lineSchema).max(500).parse(JSON.parse(text));
      } catch {
        ctx.addIssue({ code: "custom", message: "invalid lines" });
        return z.NEVER;
      }
    }),
    quoteDiscountPct: optionalDecimal(100),
  }),
  z.object({ intent: z.literal("submit") }),
  z.object({ intent: z.literal("approve"), comment: z.string().max(2000).optional() }),
  z.object({ intent: z.literal("reject"), comment: z.string().max(2000).optional() }),
  z.object({ intent: z.literal("revise") }),
  z.object({ intent: z.literal("reviseWithQuantities"), lockVersion: z.coerce.number().int() }), // M13.3
  z.object({ intent: z.literal("duplicate") }),
  z.object({ intent: z.literal("send"), message: z.string().max(5000).default("") }),
  z.object({ intent: z.literal("retrySync") }),
  z.object({
    intent: z.literal("resolve"),
    code: z.enum(Object.keys(ATTENTION_ACTIONS) as [AttentionCode, ...AttentionCode[]]),
    action: z.string().max(40),
  }),
  z.object({ intent: z.literal("cancel"), reason: z.string().max(500).optional() }),
  // Only the fields that were changed on the page.
  z.object({
    intent: z.literal("saveDetails"),
    expiresOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    poNumber: z.string().max(100).optional(),
    templateId: z.string().max(100).optional(),
    depositPct: z.string().max(3).default(""),
  }),
  z.object({ intent: z.literal("message"), body: z.string().max(1000) }), // M12.5
]);

export const action = async ({ request, params }: ActionFunctionArgs) => {
  const actor = await getActor(request);
  const form = await request.formData();
  const id = params.id ?? "";
  return runAction(async () => {
    const input = parseForm(form, intentSchema);
    let duplicated: Awaited<ReturnType<typeof duplicateQuote>> | null = null;
    let emailError: "emailNoAddress" | "emailFailed" | null = null;
    switch (input.intent) {
      case "saveLines":
        await saveDraftLines(actor, id, input.lockVersion, input.lines, input.quoteDiscountPct);
        break;
      case "submit":
        await submitQuote(actor, id);
        break;
      case "approve":
        await decide(actor, id, "APPROVED", input.comment);
        break;
      case "reject":
        await decide(actor, id, "REJECTED", input.comment);
        break;
      case "revise":
        await reviseQuote(actor, id);
        break;
      case "reviseWithQuantities":
        await reviseWithQuantities(actor, id, input.lockVersion);
        break;
      case "duplicate":
        duplicated = await duplicateQuote(actor, id);
        break;
      case "send":
        await sendQuote(actor, id, input.message);
        break;
      case "retrySync":
        requirePermission(actor, "attention.resolve");
        await requestSync(actor, id);
        break;
      case "resolve":
        // resolveAttention checks that the action belongs to the code.
        await resolveAttention(actor, id, input.code, input.action as AttentionAction);
        break;
      case "cancel":
        await cancelQuote(actor, id, input.reason);
        break;
      case "saveDetails":
        // One after the other: if one is refused, the ones before it stay saved and the page shows them.
        if (input.templateId !== undefined) {
          await savePaymentTerms(actor, id, {
            templateId: input.templateId === NO_TERMS ? null : input.templateId,
            depositPct: input.depositPct.trim() === "" ? null : Number(input.depositPct),
          });
        }
        if (input.poNumber !== undefined) await setPoNumber(actor, id, input.poNumber);
        if (input.expiresOn !== undefined) await setExpiry(actor, id, input.expiresOn);
        break;
      case "message":
        ({ emailError } = await postStaffMessage(actor, id, input.body));
        break;
    }
    return { intent: input.intent, duplicated, emailError };
  });
};

type LoaderData = ReturnType<typeof useLoaderData<typeof loader>>;

export default function QuoteDetail() {
  const data = useLoaderData<typeof loader>();
  const { quote, version, perms } = data;
  const { t } = useTranslation();
  const fetcher = useFetcher<typeof action>();
  const busy = fetcher.state !== "idle" ? { loading: true } : {};
  const submit = (intent: string, fields: Record<string, string> = {}) =>
    fetcher.submit({ intent, ...fields }, { method: "post" });
  // Submit and Send use what is saved, not what is on the screen: with unsaved edits, ask to save first.
  const [linesDirty, setLinesDirty] = useState(false);
  const [detailsDirty, setDetailsDirty] = useState(false);
  const [unsavedResult, setUnsavedResult] = useState<{ ok: false; error: { key: string; params: Record<string, string> } } | null>(null);
  const unsaved = linesDirty || detailsDirty;
  useEffect(() => {
    if (!unsaved) setUnsavedResult(null); // saved: the next edit starts without the old warning
  }, [unsaved]);
  const submitSaved = (intent: string, fields: Record<string, string> = {}) => {
    if (unsaved) return setUnsavedResult({ ok: false, error: { key: "quote.errors.unsavedChanges", params: {} } });
    submit(intent, fields);
  };
  const syncing = quote.syncStatus === "QUEUED" || quote.syncStatus === "SYNCING";
  // After a successful Send, the invoice job runs after the sync: keep polling until SENT or a problem shows.
  const sendAccepted = fetcher.state === "idle" && fetcher.data?.ok === true && fetcher.data.data.intent === "send";
  const sending =
    sendAccepted && quote.status === "APPROVED" && quote.attention.length === 0 && !["FAILED", "NEEDS_ATTENTION"].includes(quote.syncStatus);
  usePollWhile(syncing || sending);

  const navigate = useNavigate();
  useOpenQuote(fetcher.state === "idle" && fetcher.data?.ok ? fetcher.data.data.duplicated : null);

  const [pdfState, setPdfState] = useState<"idle" | "loading" | "failed">("idle");
  const downloadPdf = useCallback(
    async (versionNumber?: number) => {
      setPdfState("loading");
      try {
        const query = versionNumber ? `?v=${versionNumber}` : "";
        const number = versionNumber ?? version?.number ?? 1;
        await downloadFrom(`/app/quotes/${quote.id}/pdf${query}`, `${quote.label}-v${number}.pdf`);
        setPdfState("idle");
      } catch (error) {
        console.error("quote pdf download failed", error);
        setPdfState("failed");
      }
    },
    [quote.id, quote.label, version?.number],
  );

  const editable = !!version && !version.locked && perms.edit;
  const canRevise = perms.edit && ["APPROVED", "SENT", "DECLINED", "EXPIRED"].includes(quote.status);
  const canCancel = perms.cancel && !["ORDERED", "CANCELLED"].includes(quote.status);

  return (
    <s-page heading={version ? t("quote.heading", { label: quote.label, version: version.number }) : quote.label}>
      <s-link slot="breadcrumb-actions" href="/app/quotes">
        {t("nav.quotes")}
      </s-link>
      {quote.status === "DRAFT" && perms.submit && (
        <s-button slot="primary-action" variant="primary" onClick={() => submitSaved("submit")} {...busy}>
          {t("quote.actions.submit")}
        </s-button>
      )}
      {canRevise && (
        <s-button slot="secondary-actions" onClick={() => submit("revise")} {...busy}>
          {t("quote.actions.revise")}
        </s-button>
      )}
      {version && perms.create && (
        <>
          <s-button slot="secondary-actions" commandFor="duplicate-menu" {...busy}>
            {t("quote.actions.duplicate")}
          </s-button>
          <s-menu id="duplicate-menu" accessibilityLabel={t("quote.actions.duplicate")}>
            <s-button onClick={() => submit("duplicate")}>{t("quote.actions.duplicateSame")}</s-button>
            <s-button onClick={() => navigate(`/app/quotes/new?from=${quote.id}`)}>{t("quote.actions.duplicateOther")}</s-button>
          </s-menu>
        </>
      )}
      {editable && perms.import && (
        <s-button slot="secondary-actions" href={`/app/quotes/${quote.id}/import`}>
          {t("quote.actions.import")}
        </s-button>
      )}
      {version && (
        <s-button slot="secondary-actions" onClick={() => downloadPdf()} {...(pdfState === "loading" ? { loading: true } : {})}>
          {t("quote.actions.pdf")}
        </s-button>
      )}
      {canCancel && (
        <s-button slot="secondary-actions" tone="critical" commandFor="cancel-modal" command="--show">
          {t("quote.actions.cancel")}
        </s-button>
      )}

      <s-stack direction="block" gap="base">
        <s-stack direction="inline" gap="small-200" alignItems="center">
          <StatusBadge status={quote.status} />
          {quote.rep && <s-text color="subdued">{t("quote.rep", { name: quote.rep })}</s-text>}
          {quote.expires && <s-text color="subdued">{t("quote.expires", { date: quote.expires })}</s-text>}
          {quote.notViewed ? (
            <s-text color="subdued">{t("quote.notViewed")}</s-text>
          ) : (
            quote.views && <s-text color="subdued">{t("quote.views", { count: quote.views.count, at: quote.views.at })}</s-text>
          )}
        </s-stack>
        {quote.status === "DRAFT" && perms.submit && <s-paragraph>{t("quote.nextStep.DRAFT")}</s-paragraph>}
        {quote.status === "PENDING_APPROVAL" && (
          <s-paragraph>{t(data.approval?.decide === "ok" ? "quote.nextStep.yourApproval" : "quote.nextStep.PENDING_APPROVAL")}</s-paragraph>
        )}
        {quote.status === "SENT" && quote.attention.length === 0 && <s-paragraph>{t("quote.nextStep.SENT")}</s-paragraph>}
        <ErrorBanner result={unsavedResult} />
        <ErrorBanner result={fetcher.data} />
        {pdfState === "failed" && <s-banner tone="critical">{t("quote.pdfFailed")}</s-banner>}
        <ProblemsBanner
          data={data}
          onResolve={(code, action) => submit("resolve", { code, action })}
          onReviseWithQuantities={() => submit("reviseWithQuantities", { lockVersion: String(quote.lockVersion) })}
          busy={fetcher.state !== "idle"}
        />
      </s-stack>

      {/* First on an approved quote: sending is the next step. */}
      {quote.status === "APPROVED" && perms.send && (
        <SendSection
          onSend={(message) => submitSaved("send", { message })}
          busy={fetcher.state !== "idle" || sending}
          sending={sending}
          syncing={syncing}
          unanswered={data.unanswered}
        />
      )}
      <CustomerSection customer={data.customer} />
      {version && (
        <LinesSection
          key={`${quote.id}-${version.number}`}
          quoteId={quote.id}
          lockVersion={quote.lockVersion}
          version={version}
          editable={editable}
          currency={quote.currency}
          status={quote.status}
          costs={data.costs}
          onDirty={setLinesDirty}
        />
      )}
      {quote.status === "PENDING_APPROVAL" && data.approval && data.approval.decide !== "forbidden" && (
        <ApprovalSection approval={data.approval} onDecide={submit} busy={fetcher.state !== "idle"} />
      )}
      <DetailsSection data={data} onDirty={setDetailsDirty} />
      {(data.messages.length > 0 || perms.message) && (
        <MessagesSection messages={data.messages} canWrite={perms.message} unanswered={data.unanswered !== null} isSent={quote.status === "SENT"} />
      )}
      <ShopifySection data={data} onRetry={() => submit("retrySync")} busy={fetcher.state !== "idle"} />
      <VersionsSection versions={data.versions} onPdf={downloadPdf} />
      <HistorySection history={data.history} />

      <s-modal id="cancel-modal" heading={t("quote.cancelModal.heading")}>
        <fetcher.Form method="post">
          <input type="hidden" name="intent" value="cancel" />
          <s-stack direction="block" gap="base">
            <s-paragraph>{t("quote.cancelModal.body")}</s-paragraph>
            <s-text-field label={t("quote.cancelModal.reason")} name="reason" maxLength={500}></s-text-field>
            <s-button type="submit" tone="critical" variant="primary" commandFor="cancel-modal" command="--hide">
              {t("quote.cancelModal.confirm")}
            </s-button>
          </s-stack>
        </fetcher.Form>
      </s-modal>
    </s-page>
  );
}

// The "no terms" option. Not "": an s-option with an empty value submits its label instead.
const NO_TERMS = "none";

// Expiry date (end of that day in the shop's time zone), payment terms (M10.4, while a draft) and the buyer's
// PO number (M9.3), with one Save. Only what was changed here is sent, so a value a colleague changed meanwhile stays.
type Details = { expiresOn: string; poNumber: string; templateId: string; depositPct: string };
function DetailsSection({ data, onDirty }: { data: LoaderData; onDirty: (dirty: boolean) => void }) {
  const { t } = useTranslation();
  const { quote, perms, termsTemplates } = data;
  const terms = quote.paymentTerms;
  const fetcher = useFetcher<typeof action>();
  const [edits, setEdits] = useState<Partial<Details>>({});
  const saved: Details = {
    expiresOn: quote.expiresOn,
    poNumber: quote.poNumber,
    templateId: terms.templateId || NO_TERMS,
    depositPct: terms.depositPct === null ? "" : String(terms.depositPct),
  };
  const values = { ...saved, ...edits };
  const changed = (field: keyof Details) => values[field].trim() !== saved[field];
  const termsChanged = changed("templateId") || changed("depositPct");
  const dirty = changed("expiresOn") || changed("poNumber") || termsChanged;
  const set = (field: keyof Details, value: string) => setEdits((current) => ({ ...current, [field]: value }));
  useEffect(() => {
    if (fetcher.state === "idle" && fetcher.data?.ok) setEdits({}); // keep edits after an error
  }, [fetcher.state, fetcher.data]);
  useEffect(() => {
    onDirty(dirty);
    return () => onDirty(false);
  }, [dirty, onDirty]);
  const save = () => {
    if (!dirty) return;
    fetcher.submit(
      {
        intent: "saveDetails",
        ...(changed("expiresOn") ? { expiresOn: values.expiresOn } : {}),
        ...(changed("poNumber") ? { poNumber: values.poNumber } : {}),
        ...(termsChanged ? { templateId: values.templateId, depositPct: values.depositPct } : {}), // saved together
      },
      { method: "post" },
    );
  };

  const editable = perms.setExpiry || perms.setPoNumber || !!termsTemplates;
  if (!editable && !quote.poNumber && !terms.name) return null; // closed, nothing to show
  return (
    <s-section heading={t("quote.details.title")}>
      <s-stack direction="block" gap="base">
        <ErrorBanner result={fetcher.data} />
        <s-grid gridTemplateColumns="1fr 1fr" gap="base">
          {perms.setExpiry && (
            <s-date-field
              label={t("quote.expiry.label")}
              details={t("quote.expiry.help")}
              value={values.expiresOn}
              defaultView={(quote.expiresOn || quote.today).slice(0, 7)} // opens on the saved date's month, not this month
              allow={`${quote.today}--`}
              required
              onChange={(event) => set("expiresOn", event.currentTarget.value)}
            ></s-date-field>
          )}
          {perms.setPoNumber ? (
            <s-text-field
              label={t("quote.poNumber.label")}
              details={t("quote.poNumber.help")}
              value={values.poNumber}
              maxLength={100}
              autocomplete="off"
              onInput={(event) => set("poNumber", event.currentTarget.value)}
            ></s-text-field>
          ) : (
            quote.poNumber && <s-text>{t("quote.poNumber.value", { po: quote.poNumber })}</s-text>
          )}
          {termsTemplates ? (
            <>
              <s-select
                label={t("quote.paymentTerms.label")}
                details={t("quote.paymentTerms.help")}
                value={values.templateId}
                onChange={(event) => set("templateId", event.currentTarget.value)}
              >
                <s-option value={NO_TERMS}>{t("quote.paymentTerms.none")}</s-option>
                {termsTemplates.map((template) => (
                  <s-option key={template.id} value={template.id}>
                    {template.name}
                  </s-option>
                ))}
              </s-select>
              <s-number-field
                label={t("quote.paymentTerms.deposit")}
                details={t("quote.paymentTerms.depositHelp")}
                value={values.depositPct}
                min={1}
                max={99}
                step={1}
                onInput={(event) => set("depositPct", event.currentTarget.value)}
              ></s-number-field>
            </>
          ) : (
            terms.name && (
              <s-text>
                {terms.depositPct
                  ? t("quote.paymentTerms.valueDeposit", { terms: terms.name, pct: terms.depositPct })
                  : t("quote.paymentTerms.value", { terms: terms.name })}
              </s-text>
            )
          )}
        </s-grid>
        {editable && (
          <s-box>
            <s-button onClick={save} {...(fetcher.state !== "idle" ? { loading: true } : {})}>
              {t("quote.details.save")}
            </s-button>
          </s-box>
        )}
      </s-stack>
    </s-section>
  );
}

// B-18: one place for everything wrong with the quote (line problems, attention items, sync error).
// M4.2: each attention item has its own action buttons (ATTENTION_ACTIONS).
function ProblemsBanner({
  data,
  onResolve,
  onReviseWithQuantities,
  busy,
}: {
  data: LoaderData;
  onResolve: (code: AttentionCode, action: AttentionAction) => void;
  onReviseWithQuantities: () => void;
  busy: boolean;
}) {
  const { t } = useTranslation();
  const blocking = (data.version?.lines ?? []).filter((line) => line.problems.some((problem) => BLOCKING.includes(problem)));
  const hasSyncItem = data.quote.attention.some((item) => item.code === "SYNC_FAILED" || item.code === "RETRIES_EXHAUSTED");
  const other = [
    ...(data.quote.syncError && !hasSyncItem ? [t("attention.SYNC_FAILED", { message: data.quote.syncError })] : []),
    ...(blocking.length ? [t("quote.problems.blockingLines", { count: blocking.length })] : []),
  ];
  // M13.3: "Revise with these quantities", the suggested action. Reps may use it: they can't resolve the other items.
  const offersQuantities = (code: AttentionCode) => code === "QUANTITIES_REQUESTED" && data.perms.edit;
  if (data.quote.attention.length === 0 && other.length === 0) return null;
  return (
    <s-banner tone="warning" heading={t("quote.problems.heading")}>
      <s-unordered-list>
        {data.quote.attention.map((item) => (
          <s-list-item key={item.code}>
            <s-stack direction="block" gap="small-200">
              <s-text>{t(`attention.${item.code}`, { message: item.message })}</s-text>
              {(data.perms.retry || offersQuantities(item.code)) && (
                <s-stack direction="inline" gap="small-200">
                  {offersQuantities(item.code) && (
                    <s-button variant="primary" onClick={onReviseWithQuantities} {...(busy ? { loading: true } : {})}>
                      {t("attention.reviseWithQuantities")}
                    </s-button>
                  )}
                  {(data.perms.retry ? (ATTENTION_ACTIONS[item.code] as readonly AttentionAction[]) : []).map((action, index) => (
                    <s-button
                      key={action}
                      variant={index === 0 && !offersQuantities(item.code) ? "primary" : "secondary"}
                      tone={action === "cancel" ? "critical" : "auto"}
                      onClick={() => onResolve(item.code, action)}
                      {...(busy ? { loading: true } : {})}
                    >
                      {t(`attention.actions.${action}`)}
                    </s-button>
                  ))}
                </s-stack>
              )}
            </s-stack>
          </s-list-item>
        ))}
        {other.map((message) => (
          <s-list-item key={message}>{message}</s-list-item>
        ))}
      </s-unordered-list>
      <s-link href="/help#troubleshooting" target="_blank">
        {t("help.links.troubleshooting")}
      </s-link>
    </s-banner>
  );
}

function CustomerSection({ customer }: { customer: LoaderData["customer"] }) {
  const { t } = useTranslation();
  const unknown = t("quote.customer.unavailable");
  return (
    <s-section heading={t("quote.customer.title")}>
      <s-grid gridTemplateColumns="1fr 1fr" gap="base">
        <s-stack direction="block" gap="small-200">
          <s-text type="strong">{customer.company ?? unknown}</s-text>
          <s-text>{customer.location ?? ""}</s-text>
          <s-text color="subdued">{customer.address ?? t("quote.customer.noAddress")}</s-text>
        </s-stack>
        <s-stack direction="block" gap="small-200">
          <s-text type="strong">{customer.contactName ?? unknown}</s-text>
          <s-text>{customer.contactEmail ?? t("quote.customer.noEmail")}</s-text>
        </s-stack>
      </s-grid>
      {customer.buyerMessage && (
        <s-box paddingBlockStart="base">
          <s-stack direction="block" gap="small-200">
            <s-text type="strong">{t("quote.customer.buyerMessage")}</s-text>
            <s-paragraph>{customer.buyerMessage}</s-paragraph>
          </s-stack>
        </s-box>
      )}
    </s-section>
  );
}

type EditLine = {
  key: string; // line id, variant id, or a new id for an unsaved custom line
  variantId: string | null;
  custom: boolean; // M9.2: title and price ("Your price") typed by staff
  title: string;
  sku: string;
  quantity: string;
  overridePrice: string;
  discountPct: string;
  catalogPrice: string; // formatted; "" for lines not saved yet
  lineTotal: string;
  problems: LineProblem[];
  unitCost: string; // M10.2: a custom line's cost as typed; "" = none
  cost: string; // formatted, saved lines only
  marginPct: string; // saved lines only
  priceBreaks: EditBreak[]; // M12.3: staff's own; [] = Shopify's apply
  breaksLabel: string; // the breaks in effect, as saved
  choice: string; // M12.4: "" = required, OPTIONAL or a group letter
  selected: boolean; // in the draft order (as saved)
};
type EditBreak = { minimumQuantity: string; price: string };
const REQUIRED = "REQUIRED"; // M12.4: the line type select's value for "" (required)

const quantityError = (value: string) => !/^\d+$/.test(value) || +value < 1 || +value > 100_000;
const decimalError = (value: string, max?: number) => {
  const normalised = value.trim().replace(",", ".");
  if (normalised === "") return false;
  return !/^\d{1,10}(\.\d{1,4})?$/.test(normalised) || (max !== undefined && Number(normalised) > max);
};

// Lines of the current version. Totals come from the server after Save (prices and breaks are Shopify's).
function LinesSection({
  quoteId,
  lockVersion,
  version,
  editable,
  currency,
  status,
  costs,
  onDirty,
}: {
  quoteId: string;
  lockVersion: number;
  version: NonNullable<LoaderData["version"]>;
  editable: boolean;
  currency: string;
  status: string;
  costs: LoaderData["costs"];
  onDirty: (dirty: boolean) => void;
}) {
  const { t, i18n } = useTranslation();
  const shopify = useAppBridge();
  const fetcher = useFetcher<typeof action>();
  const serverLines = () => version.lines.map((line) => ({ ...line, quantity: String(line.quantity) }));
  const [lines, setLines] = useState<EditLine[]>(serverLines);
  // M12.4: "Not chosen" only once the buyer has seen the version; the help only until they've chosen (ordered).
  const sentToBuyer = ["SENT", "ORDERED", "DECLINED", "EXPIRED"].includes(status);
  const [quoteDiscount, setQuoteDiscount] = useState(version.quoteDiscountPct);
  const [dirty, setDirty] = useState(false);
  useEffect(() => {
    onDirty(dirty);
    return () => onDirty(false); // a new version starts clean
  }, [dirty, onDirty]);
  // The lockVersion the lines on screen are based on; saves send it back (optimistic lock).
  const [baseLock, setBaseLock] = useState(lockVersion);
  const [handledConflict, setHandledConflict] = useState<unknown>(null);
  useEffect(() => {
    if (fetcher.state !== "idle" || !fetcher.data) return;
    setDirty(!fetcher.data.ok); // keep edits after an error
  }, [fetcher.state, fetcher.data]);

  const isConflict = !!fetcher.data && !fetcher.data.ok && fetcher.data.error.key === "quote.errors.changedByOther";
  const conflict = isConflict && fetcher.data !== handledConflict;
  const loadLatest = () => {
    setLines(serverLines());
    setQuoteDiscount(version.quoteDiscountPct);
    setDirty(false);
    setBaseLock(lockVersion);
    setHandledConflict(fetcher.data);
  };
  // The quote changed on the server (our own save, or someone else's while we had no edits): show it.
  // With unsaved edits we keep them, so the next save fails with changedByOther instead of losing them.
  if (lockVersion !== baseLock && !dirty && !conflict) loadLatest();

  const update = (
    index: number,
    field: "title" | "quantity" | "overridePrice" | "discountPct" | "unitCost" | "choice",
    value: string,
  ) => {
    setLines((current) => current.map((line, i) => (i === index ? { ...line, [field]: value } : line)));
    setDirty(true);
  };
  const remove = (index: number) => {
    setLines((current) => current.filter((_, i) => i !== index));
    setDirty(true);
  };
  // M12.3: one modal edits the price breaks of the line at breaksIndex.
  const [breaksIndex, setBreaksIndex] = useState<number | null>(null);
  const [draftBreaks, setDraftBreaks] = useState<EditBreak[]>([]);
  const openBreaks = (index: number) => {
    setBreaksIndex(index);
    const own = lines[index].priceBreaks;
    setDraftBreaks(own.length ? own : [{ minimumQuantity: "", price: "" }]);
  };
  const filledBreaks = draftBreaks.filter((row) => row.minimumQuantity.trim() !== "" || row.price.trim() !== "");
  const breakQuantityError = (row: EditBreak) =>
    !/^\d+$/.test(row.minimumQuantity) ||
    +row.minimumQuantity < 2 ||
    +row.minimumQuantity > 100_000 ||
    filledBreaks.filter((other) => other.minimumQuantity === row.minimumQuantity).length > 1;
  const breakPriceError = (row: EditBreak) => row.price.trim() === "" || decimalError(row.price);
  const breaksInvalid = filledBreaks.some((row) => breakQuantityError(row) || breakPriceError(row));
  const applyBreaks = () => {
    if (breaksIndex === null) return;
    const rows = [...filledBreaks].sort((a, b) => +a.minimumQuantity - +b.minimumQuantity);
    const label = breaksLabel(
      rows.map((row) => ({ minimumQuantity: +row.minimumQuantity, price: row.price })),
      (value) => formatMoney(value, currency, i18n.language),
    );
    setLines((current) => current.map((line, i) => (i === breaksIndex ? { ...line, priceBreaks: rows, breaksLabel: label } : line)));
    setDirty(true);
  };
  const addProducts = async () => {
    // B-9: active, published products only, no gift cards (the server checks again).
    // A product picker, not a variant one: the variant picker shows only variant titles, so
    // single-variant products ("Default Title") appeared as blank rows.
    const products = await shopify.resourcePicker({
      type: "product",
      multiple: true,
      filter: { archived: false, draft: false, variants: true, query: "gift_card:false" },
    });
    const picked = (products ?? []).flatMap((product) =>
      product.variants.flatMap((variant) => {
        if (!variant.id) return [];
        // Not displayName: it is "Product - Default Title" for single-variant products.
        const title = variant.title && variant.title !== "Default Title" ? `${product.title} - ${variant.title}` : product.title;
        return [{ id: variant.id, title, sku: variant.sku ?? "" }];
      }),
    );
    if (!picked.length) return;
    setLines((current) => [
      ...current,
      ...picked
        .filter((variant) => !current.some((line) => line.variantId === variant.id))
        .map((variant) => ({
          key: variant.id,
          variantId: variant.id,
          custom: false,
          title: variant.title,
          sku: variant.sku ?? "",
          quantity: "1",
          overridePrice: "",
          discountPct: "",
          catalogPrice: "",
          lineTotal: "",
          problems: [],
          unitCost: "",
          cost: "",
          marginPct: "",
          priceBreaks: [],
          breaksLabel: "",
          choice: "",
          selected: true,
        })),
    ]);
    setDirty(true);
  };
  const addCustom = () => {
    setLines((current) => [
      ...current,
      {
        key: crypto.randomUUID(),
        variantId: null,
        custom: true,
        title: "",
        sku: "",
        quantity: "1",
        overridePrice: "",
        discountPct: "",
        catalogPrice: "",
        lineTotal: "",
        problems: [],
        unitCost: "",
        cost: "",
        marginPct: "",
        priceBreaks: [],
        breaksLabel: "",
        choice: "",
        selected: true,
      },
    ]);
    setDirty(true);
  };
  const customError = (line: EditLine) => line.custom && (line.title.trim() === "" || line.overridePrice.trim() === "");
  const invalid =
    lines.some(
      (line) =>
        quantityError(line.quantity) ||
        decimalError(line.overridePrice) ||
        decimalError(line.discountPct, 100) ||
        decimalError(line.unitCost) ||
        customError(line),
    ) || decimalError(quoteDiscount, 100);
  const save = (basedOn: number) =>
    fetcher.submit(
      {
        intent: "saveLines",
        lockVersion: String(basedOn),
        quoteDiscountPct: quoteDiscount,
        lines: JSON.stringify(
          lines.map((line) =>
            line.variantId === null
              ? {
                  // Without cost access the cost is left out, so the saved one is kept (M10.2).
                  custom: { title: line.title, price: line.overridePrice, ...(costs.show ? { cost: line.unitCost } : {}) },
                  quantity: line.quantity,
                  discountPct: line.discountPct,
                  priceBreaks: line.priceBreaks,
                  choice: line.choice || null,
                }
              : {
                  variantId: line.variantId,
                  quantity: line.quantity,
                  overridePrice: line.overridePrice,
                  discountPct: line.discountPct,
                  priceBreaks: line.priceBreaks,
                  choice: line.choice || null,
                },
          ),
        ),
      },
      { method: "post", action: `/app/quotes/${quoteId}` },
    );

  return (
    <s-section heading={t("quote.lines.title")}>
      <s-stack direction="block" gap="base">
        <ErrorBanner result={isConflict ? null : fetcher.data} />
        {conflict && (
          <s-banner tone="warning" heading={t("quote.lines.conflict.heading")}>
            <s-paragraph>{t("quote.lines.conflict.body")}</s-paragraph>
            <s-button slot="secondary-actions" onClick={loadLatest}>
              {t("quote.lines.conflict.reload")}
            </s-button>
            {editable && (
              <s-button slot="secondary-actions" onClick={() => save(lockVersion)}>
                {t("quote.lines.conflict.overwrite")}
              </s-button>
            )}
          </s-banner>
        )}
        {version.locked && !["ORDERED", "CANCELLED"].includes(status) && (
          <s-text color="subdued">{t(status === "PENDING_APPROVAL" ? "quote.lines.lockedPending" : "quote.lines.locked")}</s-text>
        )}
        {lines.length === 0 ? (
          <s-paragraph>{t("quote.lines.empty")}</s-paragraph>
        ) : (
          <s-table>
            <s-table-header-row>
              <s-table-header listSlot="primary">{t("quote.lines.product")}</s-table-header>
              <s-table-header listSlot="labeled">{t("quote.lines.quantity")}</s-table-header>
              <s-table-header listSlot="labeled" format="currency">
                {t("quote.lines.catalogPrice")}
              </s-table-header>
              <s-table-header listSlot="labeled">{t("quote.lines.overridePrice")}</s-table-header>
              <s-table-header listSlot="labeled">{t("quote.lines.discount")}</s-table-header>
              <s-table-header listSlot="labeled" format="currency">
                {t("quote.lines.lineTotal")}
              </s-table-header>
              {costs.show && (
                <s-table-header listSlot="labeled" format="currency">
                  {t("quote.lines.cost")}
                </s-table-header>
              )}
              {costs.show && <s-table-header listSlot="labeled">{t("quote.lines.margin")}</s-table-header>}
              {editable && <s-table-header listSlot="inline">{t("quote.lines.actions")}</s-table-header>}
            </s-table-header-row>
            <s-table-body>
              {lines.map((line, index) => (
                <s-table-row key={line.key}>
                  <s-table-cell>
                    <s-stack direction="block" gap="small-100">
                      {line.custom && editable ? (
                        <s-text-field
                          label={t("quote.lines.customTitle")}
                          labelAccessibilityVisibility="exclusive"
                          placeholder={t("quote.lines.customPlaceholder")}
                          value={line.title}
                          maxLength={255}
                          error={line.title.trim() === "" ? t("quote.lines.customTitleError") : undefined}
                          onInput={(event) => update(index, "title", event.currentTarget.value)}
                        ></s-text-field>
                      ) : (
                        <s-text>{line.title}</s-text>
                      )}
                      {line.custom && <s-text color="subdued">{t("quote.lines.customItem")}</s-text>}
                      {line.sku && <s-text color="subdued">{line.sku}</s-text>}
                      {line.breaksLabel && (
                        <s-text color="subdued">{t("quote.lines.priceBreaksValue", { breaks: line.breaksLabel })}</s-text>
                      )}
                      {editable ? (
                        <s-select
                          label={t("quote.lines.lineTypeFor", { product: line.title || t("quote.lines.customItem") })}
                          labelAccessibilityVisibility="exclusive"
                          value={line.choice || REQUIRED}
                          onChange={(event) => update(index, "choice", event.currentTarget.value === REQUIRED ? "" : event.currentTarget.value)}
                        >
                          {/* Not value="": an empty option value submits its label (M10.4). */}
                          <s-option value={REQUIRED} defaultSelected={!line.choice}>
                            {t("quote.lines.required")}
                          </s-option>
                          {CHOICES.map((choice) => (
                            <s-option key={choice} value={choice} defaultSelected={line.choice === choice}>
                              {choice === "OPTIONAL" ? t("quote.lines.optional") : t("quote.lines.alternative", { group: choice })}
                            </s-option>
                          ))}
                        </s-select>
                      ) : (
                        line.choice && (
                          <s-stack direction="inline" gap="small-200">
                            <s-badge>
                              {line.choice === "OPTIONAL" ? t("quote.lines.optional") : t("quote.lines.alternative", { group: line.choice })}
                            </s-badge>
                            {sentToBuyer && !line.selected && <s-badge tone="neutral">{t("quote.lines.notChosen")}</s-badge>}
                          </s-stack>
                        )
                      )}
                      {line.problems.map((problem) => (
                        <s-text key={problem} tone={BLOCKING.includes(problem) ? "critical" : "caution"}>
                          {t(`problems.${problem}`)}
                        </s-text>
                      ))}
                    </s-stack>
                  </s-table-cell>
                  <s-table-cell>
                    {editable ? (
                      <s-number-field
                        label={t("quote.lines.quantityFor", { product: line.title || t("quote.lines.customItem") })}
                        labelAccessibilityVisibility="exclusive"
                        value={line.quantity}
                        min={1}
                        max={100000}
                        step={1}
                        error={quantityError(line.quantity) ? t("quote.lines.quantityError") : undefined}
                        onInput={(event) => update(index, "quantity", event.currentTarget.value)}
                      ></s-number-field>
                    ) : (
                      line.quantity
                    )}
                  </s-table-cell>
                  <s-table-cell>{line.custom ? "—" : line.catalogPrice || t("quote.lines.afterSave")}</s-table-cell>
                  <s-table-cell>
                    {editable ? (
                      <s-number-field
                        label={t("quote.lines.overrideFor", { product: line.title || t("quote.lines.customItem") })}
                        labelAccessibilityVisibility="exclusive"
                        value={line.overridePrice}
                        min={0}
                        step={0.01}
                        prefix={currency}
                        required={line.custom}
                        error={
                          decimalError(line.overridePrice) || (line.custom && line.overridePrice.trim() === "")
                            ? t("quote.lines.priceError")
                            : undefined
                        }
                        onInput={(event) => update(index, "overridePrice", event.currentTarget.value)}
                      ></s-number-field>
                    ) : (
                      line.overridePrice || "—"
                    )}
                  </s-table-cell>
                  <s-table-cell>
                    {editable ? (
                      <s-number-field
                        label={t("quote.lines.discountFor", { product: line.title || t("quote.lines.customItem") })}
                        labelAccessibilityVisibility="exclusive"
                        value={line.discountPct}
                        min={0}
                        max={100}
                        step={0.1}
                        suffix="%"
                        error={decimalError(line.discountPct, 100) ? t("quote.lines.discountError") : undefined}
                        onInput={(event) => update(index, "discountPct", event.currentTarget.value)}
                      ></s-number-field>
                    ) : line.discountPct ? (
                      `${line.discountPct} %`
                    ) : (
                      "—"
                    )}
                  </s-table-cell>
                  <s-table-cell>{dirty ? t("quote.lines.afterSave") : line.lineTotal}</s-table-cell>
                  {costs.show && (
                    <s-table-cell>
                      {line.custom && editable ? (
                        <s-number-field
                          label={t("quote.lines.costFor", { product: line.title || t("quote.lines.customItem") })}
                          labelAccessibilityVisibility="exclusive"
                          value={line.unitCost}
                          min={0}
                          step={0.01}
                          prefix={currency}
                          error={decimalError(line.unitCost) ? t("quote.lines.priceError") : undefined}
                          onInput={(event) => update(index, "unitCost", event.currentTarget.value)}
                        ></s-number-field>
                      ) : !line.custom && !line.catalogPrice ? (
                        t("quote.lines.afterSave")
                      ) : (
                        line.cost || t("quote.lines.noCost")
                      )}
                    </s-table-cell>
                  )}
                  {costs.show && (
                    <s-table-cell>{dirty ? t("quote.lines.afterSave") : line.marginPct ? `${line.marginPct} %` : "—"}</s-table-cell>
                  )}
                  {editable && (
                    <s-table-cell>
                      <s-button
                        variant="tertiary"
                        icon="price-list"
                        accessibilityLabel={t("quote.lines.priceBreaksFor", { product: line.title || t("quote.lines.customItem") })}
                        commandFor="price-breaks-modal"
                        command="--show"
                        onClick={() => openBreaks(index)}
                      ></s-button>
                      <s-button
                        variant="tertiary"
                        icon="delete"
                        accessibilityLabel={t("quote.lines.removeFor", { product: line.title || t("quote.lines.customItem") })}
                        onClick={() => remove(index)}
                      ></s-button>
                    </s-table-cell>
                  )}
                </s-table-row>
              ))}
            </s-table-body>
          </s-table>
        )}
        {status !== "ORDERED" && lines.some((line) => line.choice) && <s-text color="subdued">{t("quote.lines.choicesHelp")}</s-text>}
        {editable && (
          <s-modal
            id="price-breaks-modal"
            heading={t("quote.breaks.heading", { product: (breaksIndex !== null && lines[breaksIndex]?.title) || t("quote.lines.customItem") })}
          >
            <s-stack direction="block" gap="base">
              <s-paragraph>{t("quote.breaks.help")}</s-paragraph>
              {draftBreaks.map((row, rowIndex) => {
                const filled = row.minimumQuantity.trim() !== "" || row.price.trim() !== "";
                const setRow = (field: keyof EditBreak, value: string) =>
                  setDraftBreaks((current) => current.map((item, i) => (i === rowIndex ? { ...item, [field]: value } : item)));
                return (
                  <s-grid key={rowIndex} gridTemplateColumns="1fr 1fr auto" gap="small-200" alignItems="end">
                    <s-number-field
                      label={t("quote.breaks.fromQuantity")}
                      value={row.minimumQuantity}
                      min={2}
                      max={100000}
                      step={1}
                      error={filled && breakQuantityError(row) ? t("quote.breaks.quantityError") : undefined}
                      onInput={(event) => setRow("minimumQuantity", event.currentTarget.value)}
                    ></s-number-field>
                    <s-number-field
                      label={t("quote.breaks.unitPrice")}
                      value={row.price}
                      min={0}
                      step={0.01}
                      prefix={currency}
                      error={filled && breakPriceError(row) ? t("quote.lines.priceError") : undefined}
                      onInput={(event) => setRow("price", event.currentTarget.value)}
                    ></s-number-field>
                    <s-button
                      variant="tertiary"
                      icon="delete"
                      accessibilityLabel={t("quote.breaks.remove")}
                      onClick={() => setDraftBreaks((current) => current.filter((_, i) => i !== rowIndex))}
                    ></s-button>
                  </s-grid>
                );
              })}
              {draftBreaks.length < 5 && (
                <s-button onClick={() => setDraftBreaks((current) => [...current, { minimumQuantity: "", price: "" }])}>
                  {t("quote.breaks.add")}
                </s-button>
              )}
            </s-stack>
            <s-button
              slot="primary-action"
              variant="primary"
              disabled={breaksInvalid}
              commandFor="price-breaks-modal"
              command="--hide"
              onClick={applyBreaks}
            >
              {t("quote.breaks.done")}
            </s-button>
            <s-button slot="secondary-actions" commandFor="price-breaks-modal" command="--hide">
              {t("quote.breaks.cancel")}
            </s-button>
          </s-modal>
        )}

        <s-grid gridTemplateColumns="1fr 1fr" gap="base">
          <s-box>
            {editable ? (
              <s-number-field
                label={t("quote.lines.quoteDiscount")}
                value={quoteDiscount}
                min={0}
                max={100}
                step={0.1}
                suffix="%"
                error={decimalError(quoteDiscount, 100) ? t("quote.lines.discountError") : undefined}
                onInput={(event) => {
                  setQuoteDiscount(event.currentTarget.value);
                  setDirty(true);
                }}
              ></s-number-field>
            ) : (
              quoteDiscount && <s-text>{t("quote.lines.quoteDiscountValue", { value: quoteDiscount })}</s-text>
            )}
          </s-box>
          <s-stack direction="block" gap="small-200">
            <s-text>{t("quote.totals.list", { amount: version.listTotal })}</s-text>
            <s-text>{t("quote.totals.discounts", { amount: version.discountTotal })}</s-text>
            <s-text type="strong">{t("quote.totals.total", { amount: version.total })}</s-text>
            {version.margin && !dirty && (
              <s-text>
                {version.margin.pct === null
                  ? t("quote.totals.marginNone")
                  : t("quote.totals.margin", { pct: version.margin.pct, profit: version.margin.profit })}
                {version.margin.pct !== null && version.margin.linesWithCost < version.margin.lines
                  ? ` ${t("quote.totals.marginPartial", { count: version.margin.linesWithCost, lines: version.margin.lines })}`
                  : ""}
              </s-text>
            )}
            {costs.otherCurrency && (
              <s-text color="subdued">{t("quote.totals.marginOtherCurrency", costs.otherCurrency)}</s-text>
            )}
            {dirty && <s-text color="subdued">{t("quote.totals.unsaved")}</s-text>}
          </s-stack>
        </s-grid>

        {editable && (
          <s-stack direction="inline" gap="base">
            <s-button onClick={addProducts}>{t("quote.lines.add")}</s-button>
            <s-button onClick={addCustom}>{t("quote.lines.addCustom")}</s-button>
            <s-button
              variant="primary"
              onClick={() => save(baseLock)}
              disabled={!dirty || invalid}
              {...(fetcher.state !== "idle" ? { loading: true } : {})}
            >
              {t("quote.lines.save")}
            </s-button>
          </s-stack>
        )}
      </s-stack>
    </s-section>
  );
}

function ApprovalSection({
  approval,
  onDecide,
  busy,
}: {
  approval: NonNullable<LoaderData["approval"]>;
  onDecide: (intent: string, fields: Record<string, string>) => void;
  busy: boolean;
}) {
  const { t } = useTranslation();
  const [comment, setComment] = useState("");
  return (
    <s-section heading={t(approval.level === 2 ? "quote.approval.ownerTitle" : "quote.approval.title")}>
      <s-stack direction="block" gap="base">
        {approval.requestedBy && <s-text>{t("quote.approval.requestedBy", { name: approval.requestedBy })}</s-text>}
        {approval.firstApprover && <s-text>{t("quote.approval.firstApprover", { name: approval.firstApprover })}</s-text>}
        <s-unordered-list>
          {approval.reasons.map((reason) => (
            <s-list-item key={reason.code}>{t(`approval.reasons.${reason.code}`, { detail: reason.detail })}</s-list-item>
          ))}
        </s-unordered-list>
        {approval.decide === "self" ? (
          <s-text>{t(approval.selfRequested ? "approval.errors.selfApproval" : "approval.errors.secondApprover")}</s-text>
        ) : (
          <>
            <s-text-area
              label={t("quote.approval.comment")}
              details={t("quote.approval.commentHelp")}
              value={comment}
              maxLength={2000}
              onInput={(event) => setComment(event.currentTarget.value)}
            ></s-text-area>
            <s-stack direction="inline" gap="base">
              <s-button variant="primary" onClick={() => onDecide("approve", { comment })} {...(busy ? { loading: true } : {})}>
                {t("quote.approval.approve")}
              </s-button>
              <s-button tone="critical" onClick={() => onDecide("reject", { comment })} {...(busy ? { loading: true } : {})}>
                {t("quote.approval.reject")}
              </s-button>
            </s-stack>
          </>
        )}
      </s-stack>
    </s-section>
  );
}

function SendSection({
  onSend,
  busy,
  sending,
  syncing,
  unanswered,
}: {
  onSend: (message: string) => void;
  busy: boolean;
  sending: boolean;
  syncing: boolean;
  unanswered: string | null;
}) {
  const { t } = useTranslation();
  const [message, setMessage] = useState("");
  // Approve is further down the page: show this next step, at the top, when it appears.
  useEffect(() => {
    window.scrollTo({ top: 0, behavior: "smooth" });
  }, []);
  return (
    <s-section heading={t("quote.send.title")}>
      <s-stack direction="block" gap="base">
        <s-paragraph>{t("quote.send.help")}</s-paragraph>
        {unanswered && (
          <s-banner tone="info" heading={t("quote.send.unanswered")}>
            {unanswered.split("\n").map((line, index) => (
              <s-paragraph key={index}>{line}</s-paragraph>
            ))}
          </s-banner>
        )}
        <s-text-area
          label={t("quote.send.message")}
          value={message}
          maxLength={5000}
          rows={4}
          onInput={(event) => setMessage(event.currentTarget.value)}
        ></s-text-area>
        <s-button variant="primary" onClick={() => onSend(message)} disabled={syncing} {...(busy ? { loading: true } : {})}>
          {t("quote.send.button")}
        </s-button>
        {sending && <s-paragraph>{t("quote.send.sending")}</s-paragraph>}
      </s-stack>
    </s-section>
  );
}

function ShopifySection({ data, onRetry, busy }: { data: LoaderData; onRetry: () => void; busy: boolean }) {
  const { t } = useTranslation();
  const { quote, shopify, perms } = data;
  const retryable =
    perms.retry && ["FAILED", "NEEDS_ATTENTION"].includes(quote.syncStatus) && ["APPROVED", "SENT"].includes(quote.status);
  return (
    <s-section heading={t("quote.shopify.title")}>
      <s-stack direction="block" gap="small-200">
        <s-stack direction="inline" gap="base" alignItems="center">
          <s-badge tone={quote.syncStatus === "SYNCED" ? "success" : quote.syncStatus === "NONE" ? "neutral" : "warning"}>
            {t(`sync.status.${quote.syncStatus}`)}
          </s-badge>
          {quote.draftOrderNumericId && (
            <s-link href={`shopify://admin/draft_orders/${quote.draftOrderNumericId}`} target="_top">
              {t("quote.shopify.openDraft")}
            </s-link>
          )}
          {quote.orderNumericId && (
            <s-link href={`shopify://admin/orders/${quote.orderNumericId}`} target="_top">
              {shopify?.orderName ? t("quote.shopify.openOrderNamed", { name: shopify.orderName }) : t("quote.shopify.openOrder")}
            </s-link>
          )}
        </s-stack>
        {shopify?.invoiceSentAt && <s-text>{t("quote.shopify.invoiceSent", { date: shopify.invoiceSentAt })}</s-text>}
        {shopify && (
          <s-text>{t("quote.shopify.final", { subtotal: shopify.subtotal, tax: shopify.tax, total: shopify.total })}</s-text>
        )}
        {retryable && (
          <s-box>
            <s-button onClick={onRetry} {...(busy ? { loading: true } : {})}>
              {t("quote.shopify.retry")}
            </s-button>
          </s-box>
        )}
      </s-stack>
    </s-section>
  );
}

function VersionsSection({
  versions,
  onPdf,
}: {
  versions: LoaderData["versions"];
  onPdf: (versionNumber: number) => void;
}) {
  const { t } = useTranslation();
  return (
    <s-section heading={t("quote.versions.title")}>
      <s-stack direction="block" gap="base">
        {[...versions].reverse().map((item) => (
          <s-stack key={item.number} direction="block" gap="small-200">
            <s-stack direction="inline" gap="base" alignItems="center">
              <s-text type="strong">
                {t("quote.versions.row", { number: item.number, date: item.created, total: item.total })}
                {item.author ? ` · ${item.author}` : ""}
              </s-text>
              <s-button
                variant="tertiary"
                accessibilityLabel={t("quote.versions.pdfFor", { number: item.number })}
                onClick={() => onPdf(item.number)}
              >
                {t("quote.versions.pdf")}
              </s-button>
            </s-stack>
            {item.number > 1 &&
              (item.changes.length === 0 ? (
                <s-text color="subdued">{t("quote.versions.noChanges")}</s-text>
              ) : (
                <s-unordered-list>
                  {item.changes.map((change, index) => (
                    <s-list-item key={index}>{changeText(change, t, "quote.lines.alternative")}</s-list-item>
                  ))}
                </s-unordered-list>
              ))}
          </s-stack>
        ))}
      </s-stack>
    </s-section>
  );
}

// M12.5: the thread with the buyer. Staff write while the quote is SENT; Shopify's invoice email tells the buyer.
function MessagesSection({
  messages,
  canWrite,
  unanswered,
  isSent,
}: {
  messages: LoaderData["messages"];
  canWrite: boolean;
  unanswered: boolean;
  isSent: boolean;
}) {
  const { t } = useTranslation();
  const fetcher = useFetcher<typeof action>();
  const [body, setBody] = useState("");
  const result = fetcher.state === "idle" ? fetcher.data : undefined;
  const sent = result?.ok === true && result.data.intent === "message";
  useEffect(() => {
    if (sent) setBody("");
  }, [sent]);
  return (
    <s-section heading={t("quote.messages.title")}>
      <s-stack direction="block" gap="base">
        {messages.length === 0 ? (
          <s-paragraph color="subdued">{t("quote.messages.empty")}</s-paragraph>
        ) : (
          messages.map((message) => (
            <s-box key={message.id} padding="small-200" borderWidth="base" borderRadius="base">
              <s-stack direction="block" gap="small-300">
                <s-text color="subdued">
                  {t("quote.messages.meta", { who: message.author ?? t("quote.messages.buyer"), at: message.at })}
                </s-text>
                {/* One paragraph per line: the web component collapses line breaks. */}
                {message.body.split("\n").map((line, index) => (
                  <s-paragraph key={index}>{line}</s-paragraph>
                ))}
              </s-stack>
            </s-box>
          ))
        )}
        {unanswered && <s-banner tone="info">{t(isSent ? "quote.messages.unanswered" : "quote.messages.unansweredLater")}</s-banner>}
        {canWrite && (
          <fetcher.Form method="post">
            <input type="hidden" name="intent" value="message" />
            <s-stack direction="block" gap="base">
              <s-text-area
                label={t("quote.messages.label")}
                details={t("quote.messages.help")}
                name="body"
                value={body}
                maxLength={1000}
                rows={3}
                onInput={(event) => setBody(event.currentTarget.value)}
              ></s-text-area>
              <ErrorBanner result={result} />
              {sent && result.data.emailError && (
                <s-banner tone="warning">{t(`quote.messages.${result.data.emailError}`)}</s-banner>
              )}
              <s-button type="submit" variant="primary" disabled={!body.trim()} {...(fetcher.state !== "idle" ? { loading: true } : {})}>
                {t("quote.messages.send")}
              </s-button>
            </s-stack>
          </fetcher.Form>
        )}
      </s-stack>
    </s-section>
  );
}

function HistorySection({ history }: { history: LoaderData["history"] }) {
  const { t } = useTranslation();
  return (
    <s-section heading={t("quote.history.title")}>
      <s-unordered-list>
        {[...history].reverse().map((event) => (
          <s-list-item key={event.id}>
            {t("quote.history.row", {
              at: event.at,
              who: event.actor ?? t(`quote.history.actors.${event.actorType}`),
              what: t(`history.${event.action}`, { defaultValue: event.action }),
            })}
          </s-list-item>
        ))}
      </s-unordered-list>
    </s-section>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
