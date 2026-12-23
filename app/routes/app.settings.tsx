import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useFetcher, useLoaderData } from "react-router";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { z } from "zod";
import ErrorBanner from "../components/ErrorBanner";
import { runAction } from "../lib/action.server";
import { downloadFrom } from "../lib/download";
import { parseForm } from "../lib/validation";
import { getActor } from "../models/actor.server";
import { type ApprovalRules, parseRules, rulesFromForm } from "../models/approval";
import { saveApprovalRules } from "../models/approval.server";
import { ROLES, can } from "../models/permissions";
import { brandingFromForm, generalSettingsFromForm, getShop, saveBranding, saveGeneralSettings } from "../models/shop.server";
import {
  getNotificationPrefs,
  listStaff,
  notificationPrefsFromForm,
  saveNotificationPrefs,
  setDiscountLimit,
  setRole,
} from "../models/staff.server";

// Settings: every staff member sets their own Notifications; General, Branding, Team and
// Approval rules need settings.manage (each save checks it again).

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const actor = await getActor(request);
  if (!can(actor, "settings.manage")) return { notifications: await getNotificationPrefs(actor), manage: null };
  const [notifications, staff, shop] = await Promise.all([
    getNotificationPrefs(actor),
    listStaff(actor.shop),
    getShop(actor.shop),
  ]);
  return {
    notifications,
    manage: manageData(shop, staff),
  };
};

const manageData = (
  shop: Awaited<ReturnType<typeof getShop>>,
  staff: Awaited<ReturnType<typeof listStaff>>,
) => {
  return {
    general: {
      quotePrefix: shop?.quotePrefix ?? "Q-",
      nextQuoteNumber: shop?.nextQuoteNumber ?? 1001,
      defaultExpiryDays: shop?.defaultExpiryDays ?? 30,
      followUpNotViewedDays: shop?.followUpNotViewedDays ?? null,
      followUpNotOrderedDays: shop?.followUpNotOrderedDays ?? null,
      buyerReminderDays: shop?.buyerReminderDays ?? null,
      reserveInventory: shop?.reserveInventory ?? false,
      importSubmittedDrafts: shop?.importSubmittedDrafts ?? false,
      notifyEmails: shop?.notifyEmails.join(", ") ?? "",
    },
    branding: {
      logoUrl: shop?.logoUrl ?? "",
      quoteTerms: shop?.quoteTerms ?? "",
      quoteFooter: shop?.quoteFooter ?? "",
    },
    rules: parseRules(shop?.approvalRules),
    shopCurrency: shop?.currencyCode ?? "USD", // M10.2: costs, and so margins, are in this currency
    staff: staff.map((member) => ({
      id: member.id,
      name: member.displayName,
      email: member.email,
      role: member.role,
      maxDiscountPct: member.maxDiscountPct === null ? "" : member.maxDiscountPct.toString(),
      lastSeen: member.lastSeenAt.toISOString().slice(0, 10),
    })),
  };
};

const saveMemberSchema = z.object({
  intent: z.literal("saveMember"),
  staffId: z.string().min(1),
  role: z.enum(["OWNER", "MANAGER", "REP", "VIEWER"]),
  // M11.1: empty = the shop's discount limit. Range checked here too, so a bad limit doesn't leave the role saved alone.
  maxDiscountPct: z.preprocess((value) => (value === "" ? null : value), z.coerce.number().min(0).max(100).nullable()),
});

export const action = async ({ request }: ActionFunctionArgs) => {
  const actor = await getActor(request);
  const form = await request.formData();
  return runAction(async () => {
    const intent = form.get("intent");
    if (intent === "saveNotifications") {
      await saveNotificationPrefs(actor, notificationPrefsFromForm(form, actor.role));
      return null;
    }
    if (intent === "saveGeneral") {
      await saveGeneralSettings(actor, generalSettingsFromForm(form));
      return null;
    }
    if (intent === "saveBranding") {
      await saveBranding(actor, brandingFromForm(form));
      return null;
    }
    if (intent === "saveApprovalRules") {
      await saveApprovalRules(actor, rulesFromForm(form));
      return null;
    }
    const { staffId, role, maxDiscountPct } = parseForm(form, saveMemberSchema);
    await setRole(actor, staffId, role);
    await setDiscountLimit(actor, staffId, maxDiscountPct);
    return null;
  });
};

type ManageData = ReturnType<typeof manageData>;

export default function Settings() {
  const { notifications, manage } = useLoaderData<typeof loader>();
  const { t } = useTranslation();

  return (
    <s-page heading={t("settings.title")}>
      <NotificationsSection notifications={notifications} />
      {manage && <ManageSections manage={manage} />}
    </s-page>
  );
}

function NotificationsSection({
  notifications,
}: {
  notifications: ReturnType<typeof useLoaderData<typeof loader>>["notifications"];
}) {
  const fetcher = useFetcher<typeof action>();
  const { t } = useTranslation();
  return (
    <s-section heading={t("settings.notifications.title")}>
      <fetcher.Form method="post">
        <input type="hidden" name="intent" value="saveNotifications" />
        <s-stack direction="block" gap="base">
          <s-paragraph>
            {notifications.email
              ? t("settings.notifications.help", { email: notifications.email })
              : t("settings.notifications.noEmail")}
          </s-paragraph>
          {notifications.types.map((type) => (
            <s-switch
              key={type}
              label={t(`settings.notifications.types.${type}`)}
              name={type}
              value="on"
              checked={notifications.prefs[type]}
            ></s-switch>
          ))}
          <s-button type="submit" variant="primary" {...(fetcher.state !== "idle" ? { loading: true } : {})}>
            {t("settings.notifications.save")}
          </s-button>
          <ErrorBanner result={fetcher.data} />
        </s-stack>
      </fetcher.Form>
    </s-section>
  );
}

function ManageSections({ manage }: { manage: ManageData }) {
  const { general, branding, staff, rules, shopCurrency } = manage;
  const { t } = useTranslation();

  return (
    <>
      <GeneralSection general={general} />
      <BrandingSection branding={branding} />
      <s-section heading={t("settings.team.title")}>
        <s-paragraph>{t("settings.team.help")}</s-paragraph>
        <s-table>
          <s-table-header-row>
            <s-table-header listSlot="primary">{t("settings.team.name")}</s-table-header>
            <s-table-header>{t("settings.team.email")}</s-table-header>
            <s-table-header>{t("settings.team.roleAndLimit")}</s-table-header>
            <s-table-header>{t("settings.team.lastSeen")}</s-table-header>
          </s-table-header-row>
          <s-table-body>
            {staff.map((member) => (
              <StaffRow key={member.id} member={member} />
            ))}
          </s-table-body>
        </s-table>
      </s-section>
      <ApprovalRulesSection rules={rules} shopCurrency={shopCurrency} />
      <ExportSection />
    </>
  );
}

// M5.3 (G-11): everything a merchant needs to take their quotes elsewhere.
function ExportSection() {
  const { t } = useTranslation();
  const [exporting, setExporting] = useState(false);
  const [failed, setFailed] = useState(false);
  const exportAll = async () => {
    setExporting(true);
    setFailed(false);
    try {
      await downloadFrom("/app/quotes/export?lines=1", "vendora-quotes-all.csv");
    } catch (error) {
      console.error("full quote export failed", error);
      setFailed(true);
    } finally {
      setExporting(false);
    }
  };

  return (
    <s-section heading={t("settings.export.title")}>
      <s-stack direction="block" gap="base">
        <s-paragraph>{t("settings.export.help")}</s-paragraph>
        <s-button onClick={exportAll} {...(exporting ? { loading: true } : {})}>
          {t("settings.export.button")}
        </s-button>
        {failed && <s-banner tone="critical">{t("quotes.exportFailed")}</s-banner>}
      </s-stack>
    </s-section>
  );
}

function GeneralSection({ general }: { general: ManageData["general"] }) {
  const fetcher = useFetcher<typeof action>();
  const { t } = useTranslation();
  return (
    <s-section heading={t("settings.general.title")}>
      <fetcher.Form method="post">
        <input type="hidden" name="intent" value="saveGeneral" />
        <input type="hidden" name="loadedNextQuoteNumber" value={String(general.nextQuoteNumber)} />
        <s-stack direction="block" gap="base">
          <s-grid gridTemplateColumns="1fr 1fr" gap="base">
            <s-text-field
              label={t("settings.general.prefix")}
              details={t("settings.general.prefixHelp")}
              name="quotePrefix"
              value={general.quotePrefix}
              maxLength={8}
              required
            ></s-text-field>
            <s-number-field
              label={t("settings.general.nextNumber")}
              details={t("settings.general.nextNumberHelp")}
              name="nextQuoteNumber"
              value={String(general.nextQuoteNumber)}
              min={general.nextQuoteNumber}
              step={1}
              required
            ></s-number-field>
          </s-grid>
          <s-number-field
            label={t("settings.general.expiryDays")}
            name="defaultExpiryDays"
            value={String(general.defaultExpiryDays)}
            min={1}
            max={365}
            step={1}
            required
          ></s-number-field>
          <s-grid gridTemplateColumns="1fr 1fr" gap="base">
            <s-number-field
              label={t("settings.general.followUpNotViewedDays")}
              details={t("settings.general.followUpHelp")}
              name="followUpNotViewedDays"
              value={general.followUpNotViewedDays === null ? "" : String(general.followUpNotViewedDays)}
              min={1}
              max={90}
              step={1}
            ></s-number-field>
            <s-number-field
              label={t("settings.general.followUpNotOrderedDays")}
              details={t("settings.general.followUpHelp")}
              name="followUpNotOrderedDays"
              value={general.followUpNotOrderedDays === null ? "" : String(general.followUpNotOrderedDays)}
              min={1}
              max={90}
              step={1}
            ></s-number-field>
          </s-grid>
          <s-number-field
            label={t("settings.general.buyerReminderDays")}
            details={t("settings.general.buyerReminderHelp")}
            name="buyerReminderDays"
            value={general.buyerReminderDays === null ? "" : String(general.buyerReminderDays)}
            min={1}
            max={30}
            step={1}
          ></s-number-field>
          <s-switch
            label={t("settings.general.reserveInventory")}
            details={t("settings.general.reserveInventoryHelp")}
            name="reserveInventory"
            value="on"
            checked={general.reserveInventory}
          ></s-switch>
          <s-switch
            label={t("settings.general.importSubmittedDrafts")}
            details={t("settings.general.importSubmittedDraftsHelp")}
            name="importSubmittedDrafts"
            value="on"
            checked={general.importSubmittedDrafts}
          ></s-switch>
          <s-text-field
            label={t("settings.general.notifyEmails")}
            details={t("settings.general.notifyEmailsHelp")}
            name="notifyEmails"
            value={general.notifyEmails}
          ></s-text-field>
          <s-button type="submit" variant="primary" {...(fetcher.state !== "idle" ? { loading: true } : {})}>
            {t("settings.general.save")}
          </s-button>
          <ErrorBanner result={fetcher.data} />
        </s-stack>
      </fetcher.Form>
    </s-section>
  );
}

function BrandingSection({ branding }: { branding: ManageData["branding"] }) {
  const fetcher = useFetcher<typeof action>();
  const { t } = useTranslation();
  return (
    <s-section heading={t("settings.branding.title")}>
      <fetcher.Form method="post">
        <input type="hidden" name="intent" value="saveBranding" />
        <s-stack direction="block" gap="base">
          <s-paragraph>{t("settings.branding.help")}</s-paragraph>
          <s-url-field
            label={t("settings.branding.logoUrl")}
            details={t("settings.branding.logoUrlHelp")}
            name="logoUrl"
            value={branding.logoUrl}
          ></s-url-field>
          <s-text-area
            label={t("settings.branding.terms")}
            details={t("settings.branding.termsHelp")}
            name="quoteTerms"
            value={branding.quoteTerms}
            rows={6}
            maxLength={4000}
          ></s-text-area>
          <s-text-field
            label={t("settings.branding.footer")}
            details={t("settings.branding.footerHelp")}
            name="quoteFooter"
            value={branding.quoteFooter}
            maxLength={200}
          ></s-text-field>
          <s-button type="submit" variant="primary" {...(fetcher.state !== "idle" ? { loading: true } : {})}>
            {t("settings.branding.save")}
          </s-button>
          <ErrorBanner result={fetcher.data} />
        </s-stack>
      </fetcher.Form>
    </s-section>
  );
}

function ApprovalRulesSection({ rules, shopCurrency }: { rules: ApprovalRules; shopCurrency: string }) {
  const fetcher = useFetcher<typeof action>();
  const { t } = useTranslation();
  // Existing limits plus one empty row to add a currency. Clear both fields to remove one.
  const rows = [...Object.entries(rules.maxTotalByCurrency), ["", ""] as const];
  const ownerRows = [...Object.entries(rules.ownerMaxTotalByCurrency), ["", ""] as const];

  return (
    <s-section heading={t("settings.approvals.title")}>
      <fetcher.Form method="post">
        <input type="hidden" name="intent" value="saveApprovalRules" />
        <s-stack direction="block" gap="base">
          <s-paragraph>{t("settings.approvals.help")}</s-paragraph>
          <s-number-field
            label={t("settings.approvals.maxDiscount")}
            details={t("settings.approvals.maxDiscountHelp")}
            name="maxDiscountPct"
            value={rules.maxDiscountPct === null ? "" : String(rules.maxDiscountPct)}
            min={0}
            max={100}
            step={0.1}
          ></s-number-field>
          <s-number-field
            label={t("settings.approvals.minMargin")}
            details={t("settings.approvals.minMarginHelp", { currency: shopCurrency })}
            name="minMarginPct"
            value={rules.minMarginPct === null ? "" : String(rules.minMarginPct)}
            min={0}
            max={100}
            step={0.1}
          ></s-number-field>
          <s-heading>{t("settings.approvals.maxTotalTitle")}</s-heading>
          <CurrencyLimitRows rows={rows} currencyName="currency" amountName="maxTotal" />
          <s-switch
            label={t("settings.approvals.alwaysRequire")}
            name="alwaysRequire"
            value="on"
            checked={rules.alwaysRequire}
          ></s-switch>
          <s-switch
            label={t("settings.approvals.differentApprover")}
            name="requireDifferentApprover"
            value="on"
            checked={rules.requireDifferentApprover}
          ></s-switch>
          <s-heading>{t("settings.approvals.ownerTitle")}</s-heading>
          <s-paragraph>{t("settings.approvals.ownerHelp")}</s-paragraph>
          <s-number-field
            label={t("settings.approvals.ownerMaxDiscount")}
            name="ownerMaxDiscountPct"
            value={rules.ownerMaxDiscountPct === null ? "" : String(rules.ownerMaxDiscountPct)}
            min={0}
            max={100}
            step={0.1}
          ></s-number-field>
          <CurrencyLimitRows rows={ownerRows} currencyName="ownerCurrency" amountName="ownerMaxTotal" />
          <s-button type="submit" variant="primary" {...(fetcher.state !== "idle" ? { loading: true } : {})}>
            {t("settings.approvals.save")}
          </s-button>
          <ErrorBanner result={fetcher.data} />
        </s-stack>
      </fetcher.Form>
    </s-section>
  );
}

function CurrencyLimitRows({
  rows,
  currencyName,
  amountName,
}: {
  rows: (readonly [string, number | string])[];
  currencyName: string;
  amountName: string;
}) {
  const { t } = useTranslation();
  return rows.map(([currency, amount], index) => (
    <s-grid key={`${currency}-${index}`} gridTemplateColumns="1fr 2fr" gap="base">
      <s-text-field
        label={t("settings.approvals.currency")}
        details={index === rows.length - 1 ? t("settings.approvals.currencyHelp") : undefined}
        name={currencyName}
        value={currency}
        maxLength={3}
      ></s-text-field>
      <s-number-field
        label={t("settings.approvals.maxTotal")}
        name={amountName}
        value={String(amount)}
        min={0}
        step={0.01}
      ></s-number-field>
    </s-grid>
  ));
}

function StaffRow({
  member,
}: {
  member: { id: string; name: string; email: string | null; role: string; maxDiscountPct: string; lastSeen: string };
}) {
  const fetcher = useFetcher<typeof action>();
  const { t } = useTranslation();

  return (
    <s-table-row>
      <s-table-cell>{member.name}</s-table-cell>
      <s-table-cell>{member.email ?? "—"}</s-table-cell>
      <s-table-cell>
        <fetcher.Form method="post">
          <input type="hidden" name="intent" value="saveMember" />
          <input type="hidden" name="staffId" value={member.id} />
          <s-grid gridTemplateColumns="1fr 1fr auto" gap="small-200" alignItems="end">
            <s-select
              label={t("settings.team.roleFor", { name: member.name })}
              labelAccessibilityVisibility="exclusive"
              name="role"
              value={member.role}
            >
              {ROLES.map((role) => (
                <s-option key={role} value={role}>
                  {t(`roles.${role}`)}
                </s-option>
              ))}
            </s-select>
            <s-number-field
              label={t("settings.team.discountLimitFor", { name: member.name })}
              labelAccessibilityVisibility="exclusive"
              placeholder={t("settings.team.discountLimitPlaceholder")}
              name="maxDiscountPct"
              value={member.maxDiscountPct}
              min={0}
              max={100}
              step={0.1}
              suffix="%"
            ></s-number-field>
            <s-button type="submit" {...(fetcher.state !== "idle" ? { loading: true } : {})}>
              {t("common.save")}
            </s-button>
          </s-grid>
          <ErrorBanner result={fetcher.data} />
        </fetcher.Form>
      </s-table-cell>
      <s-table-cell>{member.lastSeen}</s-table-cell>
    </s-table-row>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
