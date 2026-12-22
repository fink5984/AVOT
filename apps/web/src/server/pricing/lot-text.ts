/*
 * What the price suggestion reads about a lot: the headline and description a person edited (the lot's shared text for
 * a combined lot), the AI highlight, and the book fields as weak hints. No "server-only": the batch script uses it too.
 */
import { createHash } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import type { PricingText } from "./core";

export async function pricingTextOfLot(db: Pick<PrismaClient, "lot" | "inventoryAnalysis">, lotId: string): Promise<{ text: PricingText; textHash: string; books: string[] }> {
  const lot = await db.lot.findUniqueOrThrow({
    where: { id: lotId },
    select: {
      title: true,
      description: true,
      members: {
        where: { removedAt: null },
        orderBy: { sortOrder: "asc" },
        select: { item: { select: { id: true, title: true, author: true, printPlace: true, printYear: true, edition: true, catalogHeadline: true, catalogDescription: true } } },
      },
    },
  });
  const books = lot.members.map((m) => m.item);
  const single = books.length === 1 ? books[0]! : null;
  const headline = (single ? single.catalogHeadline : null) || lot.title;
  const description = (single ? single.catalogDescription : null) || lot.description || "";
  const analyses = await Promise.all(books.slice(0, 5).map((b) => db.inventoryAnalysis.findFirst({ where: { inventoryItemId: b.id, status: "COMPLETED", kind: "catalog_ai" }, orderBy: { createdAt: "desc" }, select: { outputs: true } })));
  const highlights = analyses.map((a) => (a?.outputs as { highlight?: { main?: string; reason?: string } } | null)?.highlight).filter(Boolean).map((h) => ({ main: h!.main, reason: h!.reason }));
  const hints = single
    ? { title: single.title, author: single.author, printPlace: single.printPlace, printYear: single.printYear, edition: single.edition }
    : { books: books.slice(0, 20).map((b) => ({ title: b.title, author: b.author, printYear: b.printYear })) };
  // only what a person edits decides whether a saved suggestion is out of date
  const textHash = createHash("sha256").update(JSON.stringify([headline, description, books.map((b) => b.id)])).digest("hex").slice(0, 32);
  return { text: { headline, description, highlight: highlights.length ? highlights : null, hints }, textHash, books: books.map((b) => b.id) };
}
