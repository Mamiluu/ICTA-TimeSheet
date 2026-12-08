-- Which details the organiser decided people need not fill in (phone, email, org). Empty = everything required, as before.
ALTER TABLE "Event" ADD COLUMN "optionalFields" TEXT[] DEFAULT ARRAY[]::TEXT[];
