import { redirect } from "next/navigation";

/** Shipping is a view of "נמכרו ומשלוחים": the old address and its filters lead there. */
export default async function ShipmentsPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const q = new URLSearchParams();
  q.set("view", "toship");
  for (const k of ["catalogId", "q", "stage", "ready", "partial"]) if (sp[k]) q.set(k, sp[k]!);
  redirect(`/sold?${q.toString()}`);
}
