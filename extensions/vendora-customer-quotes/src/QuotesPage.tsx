import "@shopify/ui-extensions/preact";
import { render } from "preact";
import { useEffect, useState } from "preact/hooks";

// The same extension ships with every app (production, staging, dev), so the backend is chosen by
// the app the session token was issued for: its `aud` claim is the app's client id. To test against
// local code, add the Vendora Dev app (e32ebb2f0da0fcd81495a714e23f344a) with the tunnel URL
// `shopify app dev` prints; don't commit that line (the tunnel changes every run).
const BACKENDS: Record<string, string> = {
  "998fc0d45282e0a52c16dea36aaf686b": "https://vendora-xxys.onrender.com", // vendora (production)
  b278ef44271f858d91b9874d5698fdc9: "https://vendora-staging-f4u9.onrender.com", // Vendora Staging
};

const backendFor = (token: string) => {
  const payload = token.split(".")[1] ?? "";
  const json = atob(payload.replace(/-/g, "+").replace(/_/g, "/"));
  const aud: unknown = JSON.parse(json).aud;
  const url = typeof aud === "string" ? BACKENDS[aud] : undefined;
  if (!url) throw new Error(`Vendora: no backend for app ${String(aud)}`);
  return url;
};

// Shape of the items of GET /api/customer/quotes?view= (app/models/customer-quotes.server.ts).
type CustomerQuote = {
  id: string;
  label: string;
  // REQUESTED: the buyer asked, staff are preparing it. UPDATING: sent before, staff are making a new version.
  status: "REQUESTED" | "UPDATING" | "SENT" | "ORDERED" | "DECLINED" | "EXPIRED";
  total: string;
  currencyCode: string;
  expiresAt: string | null;
  timeZone: string;
  invoiceUrl: string | null;
  pdfUrl: string | null;
  poNumber: string | null;
  paymentTerms: { name: string; depositPct: number | null } | null;
  shopName?: string; // M12.5; missing from a backend deployed before it
  messages?: { fromBuyer: boolean; body: string; at: string }[];
};
type QuoteAction = "decline" | "changes";
// M12.1: same codes as DECLINE_REASONS in app/models/quote.ts.
const DECLINE_REASONS = ["PRICE", "LEAD_TIME", "WENT_ELSEWHERE", "NO_LONGER_NEEDED", "OTHER"] as const;
type DeclineReason = (typeof DECLINE_REASONS)[number];

const api = async (path: string, init: RequestInit = {}) => {
  const token = await shopify.sessionToken.get();
  const response = await fetch(`${backendFor(token)}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
  });
  if (!response.ok) throw new Error(`Vendora API ${response.status}`);
  return response.json();
};

const ReasonModal = (props: {
  id: string;
  heading: string;
  label: string;
  submit: string;
  optional?: boolean; // M10.8: request again works without a message
  onSubmit: (message: string) => void;
}) => {
  const [message, setMessage] = useState("");
  return (
    <s-modal id={props.id} heading={props.heading}>
      <s-text-area
        label={props.label}
        name="message"
        rows={3}
        maxLength={1000}
        value={message}
        onInput={(event: Event) => setMessage((event.currentTarget as HTMLInputElement).value)}
      ></s-text-area>
      <s-button
        slot="primary-action"
        variant="primary"
        disabled={!props.optional && !message.trim()}
        commandFor={props.id}
        command="--hide"
        onClick={() => {
          props.onSubmit(message.trim());
          setMessage("");
        }}
      >
        {props.submit}
      </s-button>
    </s-modal>
  );
};

// M12.1: a reason from the list is required; the message only for "Other".
const DeclineModal = (props: { id: string; onSubmit: (reason: DeclineReason, message: string) => void }) => {
  const { translate: t } = shopify.i18n;
  const [reason, setReason] = useState<DeclineReason | "">("");
  const [message, setMessage] = useState("");
  const ready = reason !== "" && (reason !== "OTHER" || message.trim() !== "");
  return (
    <s-modal id={props.id} heading={t("declineTitle")}>
      <s-stack direction="block" gap="base">
        <s-select
          label={t("declineReason")}
          placeholder={t("chooseReason")}
          required
          value={reason}
          onChange={(event: Event) => setReason((event.currentTarget as HTMLSelectElement).value as DeclineReason)}
        >
          {DECLINE_REASONS.map((code) => (
            <s-option key={code} value={code}>
              {t(`declineReasons.${code}`)}
            </s-option>
          ))}
        </s-select>
        <s-text-area
          label={t(reason === "OTHER" ? "declineMessageRequired" : "declineMessage")}
          name="message"
          rows={3}
          maxLength={1000}
          value={message}
          onInput={(event: Event) => setMessage((event.currentTarget as HTMLInputElement).value)}
        ></s-text-area>
      </s-stack>
      <s-button
        slot="primary-action"
        variant="primary"
        tone="critical"
        disabled={!ready}
        commandFor={props.id}
        command="--hide"
        onClick={() => {
          if (reason === "") return;
          props.onSubmit(reason, message.trim());
          setReason("");
          setMessage("");
        }}
      >
        {t("decline")}
      </s-button>
    </s-modal>
  );
};

// M12.5: the thread with the seller; the buyer writes while the quote is SENT.
const MessagesModal = (props: { id: string; quote: CustomerQuote; onSend: (message: string) => void }) => {
  const { translate: t, formatDate } = shopify.i18n;
  const [message, setMessage] = useState("");
  const messages = props.quote.messages ?? [];
  const open = props.quote.status === "SENT";
  return (
    <s-modal id={props.id} heading={t("messagesTitle", { label: props.quote.label })}>
      <s-stack direction="block" gap="base">
        {messages.length === 0 && <s-paragraph>{t("noMessages")}</s-paragraph>}
        {messages.map((item, index) => (
          <s-stack key={index} direction="block" gap="small-300">
            <s-text type="small" color="subdued">
              {item.fromBuyer ? t("you") : (props.quote.shopName ?? "")} ·{" "}
              {formatDate(new Date(item.at), { timeZone: props.quote.timeZone })}
            </s-text>
            {item.body.split("\n").map((line, lineIndex) => (
              <s-paragraph key={lineIndex}>{line}</s-paragraph>
            ))}
          </s-stack>
        ))}
        {open && (
          <s-text-area
            label={t("yourMessage")}
            name="message"
            rows={3}
            maxLength={1000}
            value={message}
            onInput={(event: Event) => setMessage((event.currentTarget as HTMLInputElement).value)}
          ></s-text-area>
        )}
      </s-stack>
      {open && (
        <s-button
          slot="primary-action"
          variant="primary"
          disabled={!message.trim()}
          commandFor={props.id}
          command="--hide"
          onClick={() => {
            props.onSend(message.trim());
            setMessage("");
          }}
        >
          {t("send")}
        </s-button>
      )}
    </s-modal>
  );
};

// M9.3: the buyer's PO number, saved before they accept (it goes on the Shopify order).
// onDirty: true while the field differs from the saved number (Accept waits for a save then).
const PoNumberField = (props: { quoteId: string; poNumber: string | null; onSaved: () => void; onDirty: (dirty: boolean) => void }) => {
  const { translate: t } = shopify.i18n;
  const [value, setValue] = useState(props.poNumber ?? "");
  const [saving, setSaving] = useState(false);
  const dirty = value.trim() !== (props.poNumber ?? "");
  const { onDirty } = props;
  useEffect(() => onDirty(dirty), [dirty, onDirty]);
  const save = async () => {
    setSaving(true);
    try {
      await api(`/api/customer/quotes/${props.quoteId}`, { method: "POST", body: JSON.stringify({ action: "po", poNumber: value.trim() }) });
      shopify.toast.show(t("poSaved"));
      props.onSaved();
    } catch (error) {
      console.error("Vendora PO number failed", error);
      shopify.toast.show(t("actionError"));
    }
    setSaving(false);
  };
  return (
    <s-stack direction="inline" gap="base" alignItems="end">
      <s-text-field
        label={t("poNumber")}
        value={value}
        maxLength={100}
        onInput={(event: Event) => setValue((event.currentTarget as HTMLInputElement).value)}
      ></s-text-field>
      <s-button variant="secondary" loading={saving} disabled={!dirty} onClick={save}>
        {t("savePoNumber")}
      </s-button>
    </s-stack>
  );
};

type View = "open" | "past";
type QuotePage = { quotes: CustomerQuote[]; nextCursor: string | null };
const PAST = ["ORDERED", "DECLINED", "EXPIRED"];

const QuoteCard = (props: {
  quote: CustomerQuote;
  onAction: (action: QuoteAction, message: string, reason?: DeclineReason) => void;
  onAgain: (message: string) => void;
  onMessage: (message: string) => void;
  onSaved: () => void;
}) => {
  const { translate: t, formatCurrency, formatDate } = shopify.i18n;
  const { quote } = props;
  const sent = quote.status === "SENT";
  const past = PAST.includes(quote.status);
  const updating = quote.status === "UPDATING";
  const preparing = quote.status === "REQUESTED" || updating;
  const [poDirty, setPoDirty] = useState(false);
  return (
    <s-section heading={quote.label}>
      <s-stack direction="block" gap="base">
        <s-stack direction="inline" gap="base" alignItems="center">
          <s-badge tone={sent ? "auto" : "neutral"}>{t(`status.${quote.status}`)}</s-badge>
          {/* Code too, like Shopify's own Orders list ("$862.00 CAD"): "$" alone is ambiguous. */}
          {!preparing && (
            <s-text type="strong">
              {formatCurrency(Number(quote.total), { currency: quote.currencyCode })} {quote.currencyCode}
            </s-text>
          )}
          {/* The price isn't final until staff send it. */}
          {preparing && <s-text>{t(updating ? "updating" : "preparing")}</s-text>}
          {!preparing && quote.expiresAt && (
            <s-text>{t("validUntil", { date: formatDate(new Date(quote.expiresAt), { timeZone: quote.timeZone }) })}</s-text>
          )}
        </s-stack>
        {quote.paymentTerms && (
          <s-text>
            {quote.paymentTerms.depositPct
              ? t("paymentTermsDeposit", { terms: quote.paymentTerms.name, pct: quote.paymentTerms.depositPct })
              : t("paymentTerms", { terms: quote.paymentTerms.name })}
          </s-text>
        )}
        {sent && <PoNumberField quoteId={quote.id} poNumber={quote.poNumber} onSaved={props.onSaved} onDirty={setPoDirty} />}
        {sent && poDirty && quote.invoiceUrl && <s-text color="subdued">{t("savePoFirst")}</s-text>}
        <s-button-group>
          {sent && quote.invoiceUrl && (
            <s-button slot="primary-action" variant="primary" href={quote.invoiceUrl} disabled={poDirty}>
              {t("accept")}
            </s-button>
          )}
          {past && (
            <s-button slot="primary-action" variant="secondary" commandFor={`again-${quote.id}`} command="--show">
              {t("requestAgain")}
            </s-button>
          )}
          {quote.pdfUrl && (
            <s-button slot="secondary-actions" variant="secondary" href={quote.pdfUrl} target="_blank">
              {t("downloadPdf")}
            </s-button>
          )}
          {quote.messages && (sent || quote.messages.length > 0) && (
            <s-button slot="secondary-actions" variant="secondary" commandFor={`messages-${quote.id}`} command="--show">
              {t("messages", { count: quote.messages.length })}
            </s-button>
          )}
          {sent && (
            <s-button slot="secondary-actions" variant="secondary" commandFor={`changes-${quote.id}`} command="--show">
              {t("requestChanges")}
            </s-button>
          )}
          {sent && (
            <s-button slot="secondary-actions" variant="secondary" tone="critical" commandFor={`decline-${quote.id}`} command="--show">
              {t("decline")}
            </s-button>
          )}
        </s-button-group>
      </s-stack>
      {quote.messages && <MessagesModal id={`messages-${quote.id}`} quote={quote} onSend={props.onMessage} />}
      {sent && (
        <>
          <ReasonModal
            id={`changes-${quote.id}`}
            heading={t("changesTitle")}
            label={t("whatToChange")}
            submit={t("send")}
            onSubmit={(message) => props.onAction("changes", message)}
          />
          <DeclineModal id={`decline-${quote.id}`} onSubmit={(reason, message) => props.onAction("decline", message, reason)} />
        </>
      )}
      {past && (
        <ReasonModal
          id={`again-${quote.id}`}
          heading={t("againTitle", { label: quote.label })}
          label={t("againMessage")}
          submit={t("send")}
          optional
          onSubmit={props.onAgain}
        />
      )}
    </s-section>
  );
};

// M10.8: open quotes first, then past ones; each section loads 20 at a time.
const QuotesPage = () => {
  const { translate: t } = shopify.i18n;
  const [pages, setPages] = useState<Record<View, QuotePage | null>>({ open: null, past: null });
  const [loadFailed, setLoadFailed] = useState(false);
  const [loadingMore, setLoadingMore] = useState<View | null>(null);

  const fetchPage = (view: View, cursor?: string): Promise<QuotePage> =>
    api(`/api/customer/quotes?view=${view}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);

  const load = () =>
    Promise.all([fetchPage("open"), fetchPage("past")])
      .then(([open, past]) => {
        setPages({ open, past });
        setLoadFailed(false);
      })
      .catch((error) => {
        console.error("Vendora quotes failed to load", error);
        setLoadFailed(true);
      });

  const showMore = async (view: View) => {
    const current = pages[view];
    if (!current?.nextCursor) return;
    setLoadingMore(view);
    try {
      const next = await fetchPage(view, current.nextCursor);
      setPages((previous) => ({ ...previous, [view]: { quotes: [...current.quotes, ...next.quotes], nextCursor: next.nextCursor } }));
    } catch (error) {
      console.error("Vendora quotes failed to load more", error);
      shopify.toast.show(t("loadError"));
    }
    setLoadingMore(null);
  };

  // Once on open; load reads no state, so it can't go stale.
  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const act = async (id: string, action: QuoteAction, message: string, reason?: DeclineReason) => {
    try {
      await api(`/api/customer/quotes/${id}`, { method: "POST", body: JSON.stringify({ action, message, reason }) });
      shopify.toast.show(t(action === "decline" ? "declined" : "changesSent"));
    } catch (error) {
      console.error("Vendora quote action failed", error);
      shopify.toast.show(t(String(error).includes("429") ? "againLimited" : "actionError"));
    }
    await load();
  };

  // The new quote is a draft for staff; it shows under Open as Requested until they send it.
  const again = async (id: string, message: string) => {
    try {
      const data: { quoteLabel: string } = await api(`/api/customer/quotes/${id}`, {
        method: "POST",
        body: JSON.stringify({ action: "again", message }),
      });
      shopify.toast.show(t("againSent", { label: data.quoteLabel }));
    } catch (error) {
      console.error("Vendora request again failed", error);
      shopify.toast.show(t(String(error).includes("429") ? "againLimited" : "actionError"));
    }
    await load();
  };

  // M12.5: the page reloads so the thread shows the new message.
  const message = async (id: string, text: string) => {
    try {
      await api(`/api/customer/quotes/${id}`, { method: "POST", body: JSON.stringify({ action: "message", message: text }) });
      shopify.toast.show(t("messageSent"));
    } catch (error) {
      console.error("Vendora message failed", error);
      shopify.toast.show(t(String(error).includes("429") ? "messageLimited" : "actionError"));
    }
    await load();
  };

  const section = (view: View) => {
    const page = pages[view];
    if (!page || page.quotes.length === 0) return null;
    return (
      <s-section heading={t(view === "open" ? "openQuotes" : "pastQuotes")}>
        <s-stack direction="block" gap="base">
          {page.quotes.map((quote) => (
            <QuoteCard
              key={quote.id}
              quote={quote}
              onAction={(action, message, reason) => act(quote.id, action, message, reason)}
              onAgain={(message) => again(quote.id, message)}
              onMessage={(text) => message(quote.id, text)}
              onSaved={load}
            />
          ))}
          {page.nextCursor && (
            <s-button variant="secondary" loading={loadingMore === view} onClick={() => showMore(view)}>
              {t("showMore")}
            </s-button>
          )}
        </s-stack>
      </s-section>
    );
  };

  const loaded = pages.open !== null && pages.past !== null;
  const empty = loaded && pages.open?.quotes.length === 0 && pages.past?.quotes.length === 0;
  return (
    <s-page heading={t("title")}>
      {loadFailed && <s-banner tone="critical">{t("loadError")}</s-banner>}
      {!loaded && !loadFailed && <s-spinner accessibilityLabel={t("loading")}></s-spinner>}
      {empty && <s-paragraph>{t("empty")}</s-paragraph>}
      {section("open")}
      {section("past")}
    </s-page>
  );
};

export default async () => {
  render(<QuotesPage />, document.body);
};
