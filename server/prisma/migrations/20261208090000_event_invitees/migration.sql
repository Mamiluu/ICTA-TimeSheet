-- A list of the people expected at an event, and a switch that lets only them sign.
ALTER TABLE "Event" ADD COLUMN "invitedOnly" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE "EventInvitee" (
    "id" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "organization" TEXT,
    "email" TEXT,
    "phone" TEXT NOT NULL,
    "phoneNormalized" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "EventInvitee_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "EventInvitee_eventId_phoneNormalized_key" ON "EventInvitee"("eventId", "phoneNormalized");
CREATE INDEX "EventInvitee_eventId_idx" ON "EventInvitee"("eventId");
ALTER TABLE "EventInvitee" ADD CONSTRAINT "EventInvitee_eventId_fkey"
  FOREIGN KEY ("eventId") REFERENCES "Event"("id") ON DELETE CASCADE ON UPDATE CASCADE;