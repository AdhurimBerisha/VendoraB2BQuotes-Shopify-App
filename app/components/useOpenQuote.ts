import { useEffect } from "react";
import { useNavigate } from "react-router";
import { useTranslation } from "react-i18next";
import { useAppBridge } from "@shopify/app-bridge-react";

// Opens a quote that was just created; says so if a copy left something out (see duplicateQuote).
const useOpenQuote = (created: { id: string; dropped: number; pricesLost: boolean } | null) => {
  const navigate = useNavigate();
  const shopify = useAppBridge();
  const { t } = useTranslation();
  useEffect(() => {
    if (!created) return;
    const leftOut = [
      ...(created.dropped > 0 ? [t("quote.duplicateDropped", { count: created.dropped })] : []),
      ...(created.pricesLost ? [t("quote.duplicatePricesLost")] : []),
    ];
    if (leftOut.length > 0) shopify.toast.show(leftOut.join(" "), { duration: 10_000 });
    navigate(`/app/quotes/${created.id}`);
  }, [created, navigate, shopify, t]);
};

export default useOpenQuote;
