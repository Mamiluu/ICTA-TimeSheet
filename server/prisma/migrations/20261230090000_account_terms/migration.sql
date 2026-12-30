-- How a person is engaged, and when an intern's or contract holder's term ends. Everyone who exists today is staff with no end,
-- so nothing changes until a super admin sets a term.
CREATE TYPE "AccountType" AS ENUM ('STAFF', 'INTERN', 'CONTRACT');

ALTER TABLE "User" ADD COLUMN "accountType" "AccountType" NOT NULL DEFAULT 'STAFF';
ALTER TABLE "User" ADD COLUMN "termStartsAt" TIMESTAMP(3);
ALTER TABLE "User" ADD COLUMN "termEndsAt" TIMESTAMP(3);
ALTER TABLE "User" ADD COLUMN "termNoticeDays" INTEGER;
ALTER TABLE "User" ADD COLUMN "disabledReason" TEXT;

-- The hourly job and the sign-in check both look for terms that have run out.
CREATE INDEX "User_termEndsAt_idx" ON "User"("termEndsAt");