-- M12.5: messages between staff and the buyer on a quote.
CREATE TABLE "QuoteMessage" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "quoteId" TEXT NOT NULL,
    "author" TEXT NOT NULL,
    "staffUserId" BIGINT,
    "customerId" TEXT,
    "body" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "QuoteMessage_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "QuoteMessage_shop_quoteId_createdAt_idx" ON "QuoteMessage"("shop", "quoteId", "createdAt");

ALTER TABLE "QuoteMessage" ADD CONSTRAINT "QuoteMessage_quoteId_fkey" FOREIGN KEY ("quoteId") REFERENCES "Quote"("id") ON DELETE CASCADE ON UPDATE CASCADE;
