-- Directorates, divisions and programmes inside one organisation, each able to carry its own letterhead.
-- A department becomes a node in a tree: it gets a parent, a kind and optional branding of its own.
ALTER TABLE "Department"
  ADD COLUMN "parentId" TEXT,
  ADD COLUMN "kind" TEXT NOT NULL DEFAULT 'UNIT',
  ADD COLUMN "shortName" TEXT,
  ADD COLUMN "displayName" TEXT,
  ADD COLUMN "address" TEXT,
  ADD COLUMN "phone" TEXT,
  ADD COLUMN "website" TEXT,
  ADD COLUMN "accentColor" TEXT,
  ADD COLUMN "logoMime" TEXT,
  ADD COLUMN "logoVersion" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "brandByDefault" BOOLEAN NOT NULL DEFAULT false;

CREATE INDEX "Department_parentId_idx" ON "Department"("parentId");
ALTER TABLE "Department" ADD CONSTRAINT "Department_parentId_fkey"
  FOREIGN KEY ("parentId") REFERENCES "Department"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "DepartmentLogo" (
    "departmentId" TEXT NOT NULL,
    "data" BYTEA NOT NULL,
    "mime" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "DepartmentLogo_pkey" PRIMARY KEY ("departmentId")
);
ALTER TABLE "DepartmentLogo" ADD CONSTRAINT "DepartmentLogo_departmentId_fkey"
  FOREIGN KEY ("departmentId") REFERENCES "Department"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Which unit's letterhead an event's sheet carries (empty = the organisation's own).
ALTER TABLE "Event" ADD COLUMN "letterheadUnitId" TEXT;
CREATE INDEX "Event_letterheadUnitId_idx" ON "Event"("letterheadUnitId");
ALTER TABLE "Event" ADD CONSTRAINT "Event_letterheadUnitId_fkey"
  FOREIGN KEY ("letterheadUnitId") REFERENCES "Department"("id") ON DELETE SET NULL ON UPDATE CASCADE;