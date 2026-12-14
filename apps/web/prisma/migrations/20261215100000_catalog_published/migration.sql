-- When the catalog's sale was first seen published to the public on Bidspirit (null = not published). Additive only.
ALTER TABLE "Catalog" ADD COLUMN "publishedAt" TIMESTAMP(3);
