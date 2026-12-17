import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";

type ActionError = { key: string; params: Record<string, string | number> };

// The translated error of a failed action (ActionResult from runAction). Scrolled into view: the button
// that failed is often far down the page (e.g. Reject without a comment), above it nothing seemed to happen.
const ErrorBanner = ({ result }: { result?: { ok: true } | { ok: false; error: ActionError } | null }) => {
  const { t } = useTranslation();
  const ref = useRef<HTMLDivElement>(null);
  const failed = !!result && !result.ok;
  useEffect(() => {
    if (failed) ref.current?.scrollIntoView({ behavior: "smooth", block: "center" });
  }, [failed, result]);
  if (!result || result.ok) return null;
  return (
    <div ref={ref}>
      <s-banner tone="critical">{t(result.error.key, { ...result.error.params, defaultValue: result.error.key })}</s-banner>
    </div>
  );
};

export default ErrorBanner;
