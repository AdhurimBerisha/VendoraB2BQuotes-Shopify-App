-- M13.1: remind the buyer N shop-local days before a sent quote expires. NULL = off.
ALTER TABLE "Shop" ADD COLUMN "buyerReminderDays" INTEGER;
