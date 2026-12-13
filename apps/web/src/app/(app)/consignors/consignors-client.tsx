"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Contact, Pencil, Plus } from "lucide-react";
import { Button, IconButton } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/misc";
import { Badge } from "@/components/ui/badge";
import { useToast } from "@/components/ui/toast";
import { ConsignorDialog } from "@/components/consignors/consignor-dialog";
import type { ConsignorDto } from "@/server/services/consignors";
import { SellerDialog } from "@/components/bidspirit/seller-dialog";
import type { ConsignorSellers, SellerLinks } from "@/server/bidspirit/sellers";
import { api, errorMessage } from "@/lib/api";
import { formatRate } from "@/lib/commission";
import { formatUsd } from "@/lib/money";
import type { ConsignorFigures } from "@/server/finance/overview";

export function ConsignorsAddButton() {
  const router = useRouter();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant="primary" icon={<Plus />} onClick={() => setOpen(true)}>
        הוספת מפקיד
      </Button>
      <ConsignorDialog
        open={open}
        onClose={() => setOpen(false)}
        onSaved={(c) => {
          toast.success(`המפקיד ${c.name} נוסף`);
          router.refresh();
        }}
      />
    </>
  );
}

export function ConsignorsTable({ consignors, canManage, searching, sellers, figures }: { consignors: ConsignorDto[]; canManage: boolean; searching: boolean; sellers: SellerLinks; figures: Record<string, ConsignorFigures> }) {
  // which financial columns exist is decided by what the server sent, by the reader's permissions
  const first = consignors[0] ? figures[consignors[0].id] : undefined;
  const money = first?.missing !== undefined;
  const balances = first?.balances !== undefined;
  const router = useRouter();
  const toast = useToast();
  const [edit, setEdit] = useState<ConsignorDto | null>(null);
  const [seller, setSeller] = useState<{ data: ConsignorSellers; startNew?: boolean; startHouse?: string } | null>(null);
  const openSeller = (id: string, start: { startNew?: boolean; startHouse?: string } = {}) =>
    void api<ConsignorSellers>(`/api/consignors/${id}/bidspirit`).then(
      (data) => setSeller({ data, ...start }),
      (err) => toast.error(errorMessage(err)),
    );
  async function unlinkSeller(c: ConsignorDto, houseId: string, name: string) {
    if (!window.confirm(`לבטל את השיוך של ${c.name} למוכר ${name}? ספרים של המפקיד לא יסונכרנו עד שישויך מחדש. פריטים שכבר בביטספיריט נשארים עם המוכר הזה.`)) return;
    try {
      await api(`/api/consignors/${c.id}/bidspirit`, { method: "POST", json: { action: "unlink", houseId } });
      toast.success("השיוך בוטל");
      router.refresh();
    } catch (err) {
      toast.error(errorMessage(err));
    }
  }

  if (consignors.length === 0) {
    return (
      <div className="card">
        <EmptyState icon={<Contact />} title={searching ? "לא נמצאו מפקידים" : "עדיין אין מפקידים"}>
          {searching ? "נסו שם, מספר טלפון או דוא״ל אחרים." : "הוסיפו מפקיד בכפתור ״הוספת מפקיד״, או ישירות בעת קליטת ספר."}
        </EmptyState>
      </div>
    );
  }

  return (
    <>
      <div className="card overflow-x-auto">
        <table className="w-full text-[13.5px]">
          <thead>
            <tr className="border-b border-rule text-[12.5px] text-muted">
              <th className="px-4 py-2.5 text-start font-medium">שם</th>
              <th className="hidden px-2 py-2.5 text-start font-medium sm:table-cell">טלפון</th>
              <th className="hidden px-2 py-2.5 text-start font-medium md:table-cell">דוא״ל</th>
              <th className="w-20 px-2 py-2.5 text-start font-medium">פריטים</th>
              <th className="hidden w-20 px-2 py-2.5 text-start font-medium lg:table-cell">במלאי</th>
              <th className="hidden w-20 px-2 py-2.5 text-start font-medium lg:table-cell">נמכרו</th>
              {money && <th className="w-28 px-2 py-2.5 text-start font-medium">עמלת ברירת מחדל</th>}
              {money && <th className="hidden w-24 px-2 py-2.5 text-start font-medium xl:table-cell">חריגות</th>}
              {money && <th className="w-24 px-2 py-2.5 text-start font-medium">ללא עמלה</th>}
              {balances && <th className="w-28 px-2 py-2.5 text-start font-medium">יתרה לתשלום</th>}
              {sellers && <th className="px-2 py-2.5 text-start font-medium">מוכר בביטספיריט</th>}
              {canManage && <th className="w-px pe-3 ps-2 py-2.5" aria-label="פעולות" />}
            </tr>
          </thead>
          <tbody className="divide-y divide-rule">
            {consignors.map((c) => (
              <tr key={c.id} className="group relative transition-colors hover:bg-stone-2">
                <td className="px-4 py-2.5">
                  <Link href={`/consignors/${c.id}`} className="font-medium text-ink after:absolute after:inset-0">
                    {c.name}
                  </Link>
                  {c.archived && (
                    <span className="ms-2 align-middle">
                      <Badge tone="neutral">בארכיון</Badge>
                    </span>
                  )}
                </td>
                <td className="num hidden px-2 py-2.5 sm:table-cell" dir="ltr">
                  <span className="block text-end">{c.phone ?? <span className="text-faint">—</span>}</span>
                </td>
                <td className="hidden px-2 py-2.5 md:table-cell" dir="ltr">
                  <span className="block truncate text-end">{c.email ?? <span className="text-faint">—</span>}</span>
                </td>
                <td className="num px-2 py-2.5">{figures[c.id]?.items ?? c.bookCount}</td>
                <td className="num hidden px-2 py-2.5 lg:table-cell">{figures[c.id]?.inStock ?? 0}</td>
                <td className="num hidden px-2 py-2.5 lg:table-cell">{figures[c.id]?.sold ?? 0}</td>
                {money && <td className="num px-2 py-2.5">{formatRate(figures[c.id]?.defaultRate, "לפי פריט")}</td>}
                {money && <td className="num hidden px-2 py-2.5 xl:table-cell">{figures[c.id]?.custom || <span className="text-faint">—</span>}</td>}
                {money && <td className="num px-2 py-2.5">{figures[c.id]?.missing ? <Badge tone="warn">{figures[c.id]!.missing}</Badge> : <span className="text-faint">—</span>}</td>}
                {balances && (
                  <td className="num px-2 py-2.5">
                    {figures[c.id]?.balances?.length ? (
                      figures[c.id]!.balances!.map((b) => (
                        <bdi key={b.currency} dir="ltr" className="block font-semibold">
                          {formatUsd(b.amount)}
                        </bdi>
                      ))
                    ) : (
                      <span className="text-faint">—</span>
                    )}
                  </td>
                )}
                {sellers && (
                  <td className="relative z-10 px-2 py-1.5" data-testid={`seller-${c.id}`}>
                    <span className="flex flex-wrap items-center gap-1.5">
                      {sellers[c.id]?.linked.map((l) => (
                        <span key={l.houseId} className="flex flex-wrap items-center gap-1.5">
                          <span className="font-medium">
                            {l.house ? `${l.house}: ` : ""}
                            {l.name}
                          </span>
                          <Button size="sm" onClick={() => openSeller(c.id, { startHouse: l.houseId })}>
                            החלפה
                          </Button>
                          <Button size="sm" onClick={() => void unlinkSeller(c, l.houseId, l.name)}>
                            ביטול שיוך
                          </Button>
                        </span>
                      ))}
                      {sellers[c.id]?.missing && (
                        <>
                          {!!sellers[c.id]!.missingIn.length && <span className="text-[12px] text-muted">חסר ב{sellers[c.id]!.missingIn.join(", ")}:</span>}
                          <Button size="sm" onClick={() => openSeller(c.id)}>
                            שיוך
                          </Button>
                          <Button size="sm" onClick={() => openSeller(c.id, { startNew: true })}>
                            מוכר חדש
                          </Button>
                        </>
                      )}
                    </span>
                  </td>
                )}
                {canManage && (
                  <td className="relative z-10 pe-3 ps-2 py-1">
                    <IconButton label={`עריכת ${c.name}`} size="sm" onClick={() => setEdit(c)}>
                      <Pencil />
                    </IconButton>
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {seller && (
        <SellerDialog
          data={seller.data}
          startNew={seller.startNew}
          startHouse={seller.startHouse}
          onClose={() => {
            setSeller(null);
            router.refresh();
          }}
        />
      )}
      {edit && (
        <ConsignorDialog
          open
          initial={edit}
          onClose={() => setEdit(null)}
          onSaved={(c) => {
            toast.success(`פרטי ${c.name} נשמרו`);
            router.refresh();
          }}
        />
      )}
    </>
  );
}
