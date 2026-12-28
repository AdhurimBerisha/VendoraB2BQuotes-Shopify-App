import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs, MetaFunction } from "react-router";
import { type FormEvent, useState } from "react";
import { data, isRouteErrorResponse, redirect, useLoaderData, useRouteError } from "react-router";
import { ZodError, z } from "zod";
import { UserError } from "../../lib/errors";
import { localDateString } from "../../lib/dates";
import { createI18n } from "../../lib/i18n";
import { parseForm, quantity } from "../../lib/validation";
import { D, formatMoney } from "../../lib/money";
import { breaksLabel, chosenTotal, quotedUnitPrice } from "../../models/pricing";
import { listMessages } from "../../models/messages.server";
import {
  PUBLIC_HEADERS,
  acceptPublicQuote,
  changesSinceSent,
  findPublicQuote,
  postPublicMessage,
  recordView,
  requestQuantities,
} from "../../models/public-quote.server";
import { changeText, lineName } from "../../models/quote";
import styles from "./styles.module.css";

// ponytail: English only until a second language exists; then the contact's locale.
const LOCALE = "en";
// M13.2: a longer list of changes starts closed, so the lines stay near the top.
const OPEN_CHANGES = 10;
// ?message=… after a message (M12.5) or a quantity request (M13.3); each has its text in publicQuote.messages.
const MESSAGE_STATUSES = ["sent", "requested", "limited", "closed"] as const;

// Public quote page behind a signed link (M3.2). Outside the Shopify admin: plain HTML, no Polaris.
export const loader = async ({ request, params }: LoaderFunctionArgs) => {
  const token = params.token ?? "";
  const { quote, version, shop, superseded, updating } = await findPublicQuote(request, token);
  const label = `${shop.quotePrefix}${quote.number}`;
  if (superseded) {
    return data({ superseded, updating, label, version: version.versionNumber, quote: null }, { headers: PUBLIC_HEADERS });
  }

  await recordView(quote, version.versionNumber, "page");
  const messages = await listMessages(shop.id, quote.id);
  const sent = new URL(request.url).searchParams.get("message"); // set by the forms' redirects
  const money = (value: Parameters<typeof formatMoney>[0]) => formatMoney(value, quote.currencyCode, LOCALE);
  // Customer-visible data only: no internal notes, rep ids or attention items.
  return data(
    {
      superseded,
      updating,
      label,
      version: version.versionNumber,
      quote: {
        expiresAt: quote.expiresAt ? localDateString(quote.expiresAt, shop.timezone) : null,
        lines: version.lines.map((line) => ({
          id: line.id,
          choice: line.choice, // M12.4: null = required, OPTIONAL or a group letter
          selected: line.selected,
          lineTotalValue: line.lineTotal.toString(), // for the live total of the buyer's choice
          title: line.titleSnapshot,
          sku: line.sku ?? "",
          quantity: line.quantity,
          unitPrice: money(quotedUnitPrice(line)),
          priceBreaks: breaksLabel(line.priceBreaks, money), // M12.3
          discount: line.discountPct && !line.discountPct.isZero() ? `${line.discountPct.toString()} %` : "",
          lineTotal: money(line.lineTotal),
        })),
        changes: await changesSinceSent({ quote, version }, money), // M13.2
        total: money(version.total),
        quoteDiscountPct: version.quoteDiscountPct?.toString() ?? null,
        currency: quote.currencyCode,
        // M12.4: the buyer's choice couldn't be saved or sent to Shopify.
        choiceFailed: new URL(request.url).searchParams.get("choice") === "failed",
        note: version.note,
        pdfUrl: `/q/${token}/pdf`,
        // Shopify's checkout link, only while the quote is waiting for the buyer.
        invoiceUrl: quote.status === "SENT" ? quote.invoiceUrl : null,
        poNumber: quote.poNumber ?? "",
        paymentTerms: quote.paymentTermsName ? { name: quote.paymentTermsName, depositPct: quote.depositPct } : null, // M10.4
        // M12.5: the thread; the buyer sees "You" or the shop's name, never a rep's.
        shopName: shop.name ?? shop.id,
        messages: messages.map((message) => ({
          id: message.id,
          fromBuyer: message.author === "BUYER",
          at: localDateString(message.createdAt, shop.timezone),
          body: message.body,
        })),
        canMessage: quote.status === "SENT",
        messageStatus: MESSAGE_STATUSES.find((status) => status === sent) ?? null,
        quantitiesUnchanged: sent === "unchanged", // M13.3: shown at that form, not in the thread
      },
    },
    { headers: PUBLIC_HEADERS },
  );
};

const messageSchema = z.object({ intent: z.literal("message"), body: z.string() });
// M13.3, without its intent: a note and one field per line, named by the line's id.
const quantitiesSchema = z.object({ note: z.string().default("") }).catchall(quantity);
// M12.4: ticked optional lines and one pick per alternative group ("group-A" … "group-E"), all as line ids.
const acceptSchema = z
  .object({
    poNumber: z.string().default(""),
    optional: z.union([z.string(), z.array(z.string())]).default([]).transform((ids) => [ids].flat()),
  })
  .catchall(z.string());

// M9.3: the accept form posts the PO number here, then the buyer goes on to Shopify's checkout.
export const action = async ({ request, params }: ActionFunctionArgs) => {
  const form = await request.formData();
  const token = params.token ?? "";
  try {
    if (form.get("intent") === "message") {
      const { body } = parseForm(form, messageSchema);
      const status = await postPublicMessage(request, token, body);
      return redirect(`/q/${token}?message=${status}#messages`, { headers: PUBLIC_HEADERS });
    }
    if (form.get("intent") === "quantities") {
      form.delete("intent");
      const { note, ...fields } = parseForm(form, quantitiesSchema);
      const status = await requestQuantities(request, token, new Map(Object.entries(fields)), note);
      const anchor = status === "unchanged" ? "quantities" : "messages";
      return redirect(`/q/${token}?message=${status}#${anchor}`, { headers: PUBLIC_HEADERS });
    }
    const { poNumber, optional, ...rest } = parseForm(form, acceptSchema);
    const groups = Object.entries(rest).flatMap(([key, id]) => (key.startsWith("group-") ? [String(id)] : []));
    const to = await acceptPublicQuote(request, token, poNumber, [...optional, ...groups]);
    return redirect(to, { headers: PUBLIC_HEADERS });
  } catch (error) {
    // A tampered form, too long (the fields have maxLength) or the quote just closed: nothing useful to show but an error.
    if (error instanceof UserError || error instanceof ZodError) throw new Response("Bad request", { status: 400, headers: PUBLIC_HEADERS });
    throw error;
  }
};

// errorHeaders: a thrown 404/429 (with PUBLIC_HEADERS) renders this route's ErrorBoundary; keep its headers.
export const headers: HeadersFunction = ({ loaderHeaders, errorHeaders }) => errorHeaders ?? loaderHeaders;

export const ErrorBoundary = () => {
  const error = useRouteError();
  const { t } = createI18n(LOCALE);
  const status = isRouteErrorResponse(error) ? error.status : 500;
  const key = status === 404 ? "notFound" : status === 429 ? "rateLimited" : "failed";
  return (
    <div className={styles.page} lang={LOCALE}>
      <main className={styles.main}>
        <p role="alert">{t(`publicQuote.errors.${key}`)}</p>
      </main>
    </div>
  );
};

export const meta: MetaFunction<typeof loader> = ({ data: page }) => {
  const { t } = createI18n(LOCALE);
  // No loader data on an error page (bad or expired link).
  const title = page ? t("publicQuote.title", { number: page.label, version: page.version }) : t("publicQuote.pageTitle");
  return [{ title }, { name: "robots", content: "noindex" }];
};

export default function PublicQuote() {
  const { superseded, updating, label, version, quote } = useLoaderData<typeof loader>();
  const { t } = createI18n(LOCALE);
  type Line = NonNullable<typeof quote>["lines"][number];

  // M12.4: the buyer's optional / alternative picks (line ids), while the quote waits for them.
  const lines = quote?.lines ?? [];
  const choosing = !!quote?.invoiceUrl && lines.some((line) => line.choice !== null);
  const [picks, setPicks] = useState(() => new Set(lines.filter((line) => line.choice !== null && line.selected).map((line) => line.id)));
  const isChosen = (line: Line) => (choosing ? line.choice === null || picks.has(line.id) : line.selected);
  const toggle = (line: Line) =>
    setPicks((current) => {
      const next = new Set(current);
      if (line.choice === "OPTIONAL") {
        if (next.has(line.id)) next.delete(line.id);
        else next.add(line.id);
      } else {
        for (const other of lines) if (other.choice === line.choice) next.delete(other.id);
        next.add(line.id);
      }
      return next;
    });
  // M13.3: checked here too, so a buyer who only wrote a note doesn't lose it to a reload.
  const [unchanged, setUnchanged] = useState(quote?.quantitiesUnchanged ?? false);
  const checkQuantities = (event: FormEvent<HTMLFormElement>) => {
    const fields = [...event.currentTarget.querySelectorAll<HTMLInputElement>("input[type=number]")];
    if (fields.some((field) => Number(field.value) !== Number(field.defaultValue))) return;
    event.preventDefault();
    setUnchanged(true);
  };
  const total =
    quote && choosing
      ? formatMoney(
          chosenTotal(
            lines.filter(isChosen).map((line) => D(line.lineTotalValue)),
            quote.quoteDiscountPct ? D(quote.quoteDiscountPct) : null,
            quote.currency,
          ),
          quote.currency,
          LOCALE,
        )
      : quote?.total;

  return (
    <div className={styles.page} lang={LOCALE}>
      <a className={styles.skip} href="#main">
        {t("publicQuote.skip")}
      </a>
      <main id="main" className={styles.main}>
        <h1>{t("publicQuote.title", { number: label, version })}</h1>
        {superseded || !quote ? (
          <p role="status">{t(updating ? "publicQuote.updating" : "publicQuote.superseded")}</p>
        ) : (
          <>
            {quote.expiresAt && <p>{t("publicQuote.validUntil", { date: quote.expiresAt })}</p>}
            {quote.paymentTerms && (
              <p>
                {quote.paymentTerms.depositPct
                  ? t("publicQuote.paymentTermsDeposit", { terms: quote.paymentTerms.name, pct: quote.paymentTerms.depositPct })
                  : t("publicQuote.paymentTerms", { terms: quote.paymentTerms.name })}
              </p>
            )}
            {/* Also above the table: on a phone the lines are long cards and the total is far down. */}
            {quote.choiceFailed && <p role="alert">{t("publicQuote.errors.choiceFailed")}</p>}
            <p className={styles.summaryTotal} aria-live="polite">
              {t("publicQuote.total")}: {total}
            </p>
            {choosing && <p>{t("publicQuote.choiceHelp")}</p>}
            {quote.changes && (
              <details className={styles.box} open={quote.changes.lines.length <= OPEN_CHANGES}>
                <summary>
                  <h2>{t("publicQuote.changes.title", { version: quote.changes.since })}</h2>
                </summary>
                <ul>
                  {quote.changes.lines.map((change, index) => (
                    <li key={index}>{changeText(change, t, "publicQuote.option")}</li>
                  ))}
                  {quote.changes.quoteDiscount && <li>{t("publicQuote.changes.quoteDiscount", quote.changes.quoteDiscount)}</li>}
                </ul>
              </details>
            )}
            <div className={styles.tableWrap}>
              <table className={styles.table}>
                <caption>{t("publicQuote.linesCaption")}</caption>
                <thead>
                  <tr>
                    <th scope="col">{t("pdf.sku")}</th>
                    <th scope="col">{t("pdf.product")}</th>
                    <th scope="col" className={styles.num}>{t("pdf.qty")}</th>
                    <th scope="col" className={styles.num}>{t("pdf.unitPrice")}</th>
                    <th scope="col" className={styles.num}>{t("pdf.discount")}</th>
                    <th scope="col" className={styles.num}>{t("pdf.lineTotal")}</th>
                  </tr>
                </thead>
                <tbody>
                  {quote.lines.map((line) => (
                    <tr key={line.id} className={isChosen(line) ? undefined : styles.unchosen}>
                      <td data-label={t("pdf.sku")}>{line.sku}</td>
                      <td>
                        {choosing && line.choice !== null ? (
                          <label className={styles.choice}>
                            <input
                              type={line.choice === "OPTIONAL" ? "checkbox" : "radio"}
                              form="accept-form"
                              name={line.choice === "OPTIONAL" ? "optional" : `group-${line.choice}`}
                              value={line.id}
                              checked={isChosen(line)}
                              onChange={() => toggle(line)}
                            />
                            {line.title}
                          </label>
                        ) : (
                          line.title
                        )}
                        {line.choice !== null && (
                          <span className={styles.breaks}>
                            {line.choice === "OPTIONAL" ? t("publicQuote.optional") : t("publicQuote.option", { group: line.choice })}
                            {!isChosen(line) && ` · ${t("publicQuote.notChosen")}`}
                          </span>
                        )}
                        {line.priceBreaks && (
                          <span className={styles.breaks}>{t("publicQuote.priceBreaks", { breaks: line.priceBreaks })}</span>
                        )}
                      </td>
                      <td className={styles.num} data-label={t("pdf.qty")}>{line.quantity}</td>
                      <td className={styles.num} data-label={t("pdf.unitPrice")}>{line.unitPrice}</td>
                      <td className={styles.num} data-label={t("pdf.discount")}>{line.discount}</td>
                      <td className={styles.num} data-label={t("pdf.lineTotal")}>{line.lineTotal}</td>
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  {quote.quoteDiscountPct && D(quote.quoteDiscountPct).gt(0) && (
                    <tr>
                      <th scope="row" colSpan={5}>{t("publicQuote.quoteDiscount")}</th>
                      <td className={styles.num}>−{quote.quoteDiscountPct} %</td>
                    </tr>
                  )}
                  <tr>
                    <th scope="row" colSpan={5}>{t("publicQuote.total")}</th>
                    <td className={styles.num}>{total}</td>
                  </tr>
                </tfoot>
              </table>
            </div>
            {quote.note && (
              <section aria-labelledby="note-heading">
                <h2 id="note-heading">{t("publicQuote.note")}</h2>
                <p className={styles.note}>{quote.note}</p>
              </section>
            )}
            <p className={styles.actions}>
              <a href={quote.pdfUrl} download>
                {t("publicQuote.downloadPdf")}
              </a>
            </p>
            {quote.invoiceUrl && (
              <form id="accept-form" method="post" className={styles.accept}>
                <label htmlFor="po-number">{t("publicQuote.poNumber")}</label>
                <input id="po-number" name="poNumber" maxLength={100} defaultValue={quote.poNumber} autoComplete="off" />
                <button className={styles.primary} type="submit">
                  {t("publicQuote.accept")}
                </button>
              </form>
            )}
            {/* M13.3: a form of its own: with inputs in the table, a buyer could type 20, accept and pay for 10. */}
            {quote.canMessage && (
              <details id="quantities" className={styles.box} open={quote.quantitiesUnchanged}>
                <summary>
                  <h2>{t("publicQuote.quantities.title")}</h2>
                </summary>
                <p>{t("publicQuote.quantities.help")}</p>
                <form method="post" className={styles.messageForm} onSubmit={checkQuantities}>
                  <input type="hidden" name="intent" value="quantities" />
                  {quote.lines.map((line) => (
                    <label key={line.id} className={styles.quantity}>
                      <span>{lineName(line.title, line.choice, t)}</span>
                      <input type="number" name={line.id} defaultValue={line.quantity} min={1} max={100_000} step={1} required />
                    </label>
                  ))}
                  <label htmlFor="quantities-note">{t("publicQuote.quantities.note")}</label>
                  <textarea id="quantities-note" name="note" rows={3} maxLength={1000} />
                  {unchanged && <p role="alert">{t("publicQuote.quantities.unchanged")}</p>}
                  <button type="submit">{t("publicQuote.quantities.send")}</button>
                </form>
              </details>
            )}
            {/* M12.5: the thread; hidden on a closed quote without one. */}
            {(quote.canMessage || quote.messages.length > 0 || quote.messageStatus) && (
              <section id="messages" aria-labelledby="messages-heading" className={styles.messages}>
                <h2 id="messages-heading">{t("publicQuote.messages.title")}</h2>
                {quote.messageStatus && (
                  <p role={quote.messageStatus === "sent" || quote.messageStatus === "requested" ? "status" : "alert"}>
                    {t(`publicQuote.messages.${quote.messageStatus}`)}
                  </p>
                )}
                {quote.messages.length === 0 ? (
                  <p className={styles.muted}>{t("publicQuote.messages.empty")}</p>
                ) : (
                  <ol className={styles.thread}>
                    {quote.messages.map((message) => (
                      <li key={message.id}>
                        <span className={styles.muted}>
                          {message.fromBuyer ? t("publicQuote.messages.you") : quote.shopName} · {message.at}
                        </span>
                        <p className={styles.messageBody}>{message.body}</p>
                      </li>
                    ))}
                  </ol>
                )}
                {quote.canMessage && (
                  <form method="post" className={styles.messageForm}>
                    <input type="hidden" name="intent" value="message" />
                    <label htmlFor="message-body">{t("publicQuote.messages.label")}</label>
                    <textarea id="message-body" name="body" rows={3} maxLength={1000} required />
                    <button type="submit">{t("publicQuote.messages.send")}</button>
                  </form>
                )}
              </section>
            )}
          </>
        )}
      </main>
    </div>
  );
}
