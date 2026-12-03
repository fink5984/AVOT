"use client";

import { useState } from "react";
import { Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/field";
import { Panel } from "@/components/ui/misc";
import { useToast } from "@/components/ui/toast";
import { api, errorMessage } from "@/lib/api";
import { cn } from "@/lib/cn";

/* The category lists the AI chooses from. Categories are renamed or switched off, never deleted. */

interface Row {
  id: string;
  kind: "CONTENT" | "ATTRIBUTE";
  name: string;
  active: boolean;
  itemCount: number;
}

export function CategoriesPanel({ initial }: { initial: Row[] }) {
  const toast = useToast();
  const [rows, setRows] = useState(initial);
  const [name, setName] = useState({ CONTENT: "", ATTRIBUTE: "" });
  const [busy, setBusy] = useState(false);
  const reload = async () => setRows(await api<Row[]>("/api/categories"));
  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await fn();
      await reload();
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Panel title="קטגוריות ומאפיינים">
      <div className="grid gap-6 px-5 py-4 sm:grid-cols-2" data-testid="categories-admin">
        {(["CONTENT", "ATTRIBUTE"] as const).map((kind) => (
          <div key={kind}>
            <h3 className="mb-2 text-[13.5px] font-semibold">{kind === "CONTENT" ? "קטגוריות תוכן" : "מאפיינים מיוחדים"}</h3>
            <ul className="divide-y divide-rule rounded-md border border-rule">
              {rows
                .filter((r) => r.kind === kind)
                .map((r) => (
                  <li key={r.id} className="flex items-center gap-2 px-2.5 py-1.5 text-[13px]">
                    <input
                      defaultValue={r.name}
                      aria-label="שם הקטגוריה"
                      className={cn("min-w-0 flex-1 rounded border border-transparent bg-transparent px-1 hover:border-rule-strong", !r.active && "text-muted line-through")}
                      onBlur={(e) => {
                        const next = e.target.value.trim();
                        if (next && next !== r.name) void run(() => api(`/api/categories/${r.id}`, { method: "PATCH", json: { name: next } }));
                      }}
                    />
                    <span className="num text-[11.5px] text-muted" title="ספרים">
                      {r.itemCount}
                    </span>
                    <Button size="sm" variant="ghost" disabled={busy} onClick={() => run(() => api(`/api/categories/${r.id}`, { method: "PATCH", json: { active: !r.active } }))}>
                      {r.active ? "השבתה" : "הפעלה"}
                    </Button>
                  </li>
                ))}
            </ul>
            <form
              className="mt-2 flex gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                if (!name[kind].trim()) return;
                void run(async () => {
                  await api("/api/categories", { method: "POST", json: { kind, name: name[kind].trim() } });
                  setName({ ...name, [kind]: "" });
                });
              }}
            >
              <Input value={name[kind]} onChange={(e) => setName({ ...name, [kind]: e.target.value })} placeholder="הוספה..." maxLength={60} />
              <Button type="submit" size="sm" icon={<Plus />} disabled={busy}>
                הוספה
              </Button>
            </form>
          </div>
        ))}
      </div>
    </Panel>
  );
}
