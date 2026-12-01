import type { MetricId } from "./productivity-metrics";

/*
 * Counting for "תפוקת עובדים". Pure: the server uses it for the report, the tests for the rules.
 *   operations = every counted thing somebody did (one save, one approval, one movement), except that several events of the
 *                same thing (`key`: a request, a note) are one;
 *   books      = DISTINCT books touched, so a book autosaved twenty times is twenty operations and ONE book. (For the photos
 *                metric the headline is the number of photos.)
 */

/** one counted thing somebody did */
export interface Ev {
  metric: MetricId;
  userId: string;
  itemId: string | null;
  at: Date;
  /** what exactly: for the drill-down ("אישור ראשון", "שמירה אוטומטית") */
  note?: string;
  /** a later approval of a book that had been approved before */
  repeat?: boolean;
  /** the work was cancelled afterwards (a photo moved to the recycle bin) */
  cancelled?: boolean;
  /** one thing seen through several events (a request, a note): counted once per this key */
  key?: string;
}

export interface Cell {
  /** distinct books (or photos, for the photos metric) */
  books: number;
  /** operations: every save / approval / movement */
  ops: number;
  /** of the operations: later approvals of an already approved book */
  repeat: number;
  /** of the operations: later cancelled (photos in the recycle bin) */
  cancelled: number;
}
export const emptyCell = (): Cell => ({ books: 0, ops: 0, repeat: 0, cancelled: 0 });

/** counts one set of events: events with the same `key` are one operation; books are distinct books (distinct photos for "photos") */
export function tally(list: Ev[]): Cell {
  const c = emptyCell();
  const keys = new Set<string>();
  const books = new Set<string>();
  let photoN = 0;
  for (const e of list) {
    if (e.key) {
      if (keys.has(e.key)) continue;
      keys.add(e.key);
    }
    c.ops++;
    if (e.repeat) c.repeat++;
    if (e.cancelled) c.cancelled++;
    if (e.metric === "photos") photoN++;
    else if (e.itemId) books.add(e.itemId);
  }
  c.books = list[0]?.metric === "photos" ? photoN : books.size;
  return c;
}

