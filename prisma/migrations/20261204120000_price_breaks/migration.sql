-- M12.3: tier price breaks on a quote line.
ALTER TABLE "QuoteLine" ADD COLUMN "priceBreaks" JSONB,
ADD COLUMN "ownPriceBreaks" BOOLEAN NOT NULL DEFAULT false;
