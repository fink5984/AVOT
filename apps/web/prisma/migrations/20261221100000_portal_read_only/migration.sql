-- A portal account can be opened for viewing only: it sees the consignor's books and can change nothing but its own password.
ALTER TABLE "User" ADD COLUMN "portalReadOnly" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Invite" ADD COLUMN "portalReadOnly" BOOLEAN NOT NULL DEFAULT false;
