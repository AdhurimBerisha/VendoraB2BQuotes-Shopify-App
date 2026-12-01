-- M11.1: approval levels (owner sign-off) and a per-member discount limit.
ALTER TABLE "Approval" ADD COLUMN "level" INTEGER NOT NULL DEFAULT 1,
ADD COLUMN "previousApprover" BIGINT;
ALTER TABLE "StaffMember" ADD COLUMN "maxDiscountPct" DECIMAL(7,4);
