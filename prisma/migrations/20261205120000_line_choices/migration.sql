-- M12.4: optional and alternative lines; selected = in the draft order.
ALTER TABLE "QuoteLine" ADD COLUMN "choice" TEXT,
ADD COLUMN "selected" BOOLEAN NOT NULL DEFAULT true;
