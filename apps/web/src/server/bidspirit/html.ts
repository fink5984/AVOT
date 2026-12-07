import type { Segment } from "@/lib/rich-text";

/*
 * Bidspirit's long texts are HTML (seen on the real server: the house's own catalogs use <p>, <br />, <b>, and a plain
 * line break sent as text came back as a space). The server also re-writes what it receives - encodes quotes, adds its
 * own line breaks and indentation - so a text is compared by what a reader sees, not by its markup.
 */

export const RICH_FIELDS = new Set(["mainLangDesc", "mainLangConditionReport"]);

const escape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** AVOT's text and formatting -> HTML. Bold and underline are kept; colour is not sent. */
export function toHtml(segments: Segment[]): string {
  return segments
    .map((s) => {
      let t = escape(s.t.normalize("NFC").replace(/\r\n?/g, "\n").replace(/[ \t]+\n/g, "\n")).replace(/\n/g, "<br />");
      if (s.u) t = `<u>${t}</u>`;
      if (s.b) t = `<b>${t}</b>`;
      return t;
    })
    .join("");
}

const ENTITIES: Record<string, string> = { quot: '"', apos: "'", lt: "<", gt: ">", nbsp: " ", amp: "&" };
export const decodeEntities = (s: string) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name: string) => {
    if (name[0] === "#") return String.fromCodePoint(name[1] === "x" || name[1] === "X" ? parseInt(name.slice(2), 16) : Number(name.slice(1)));
    return ENTITIES[name.toLowerCase()] ?? whole;
  });

/** What a reader sees. `marks` keeps where bold and underline start and end, so losing them counts as a difference. */
export function htmlToText(html: string, marks = false): string {
  let s = html.replace(/\s+/g, " ").replace(/<br\s*\/?>/gi, "\n").replace(/<\/(p|div|li|h[1-6])>/gi, "\n");
  if (marks) s = s.replace(/<(b|strong)(\s[^>]*)?>/gi, "⟦b⟧").replace(/<\/(b|strong)>/gi, "⟦/b⟧").replace(/<u(\s[^>]*)?>/gi, "⟦u⟧").replace(/<\/u>/gi, "⟦/u⟧");
  s = decodeEntities(s.replace(/<[^>]*>/g, ""))
    .normalize("NFC")
    .split("\n")
    .map((line) => line.replace(/\s+/g, " ").trim())
    .join("\n")
    .replace(/\n{2,}/g, "\n")
    .trim();
  return marks ? s.replace(/ ?(⟦\/?[bu]⟧) ?/g, "$1") : s;
}

export const stripMarks = (s: string) => s.replace(/⟦\/?[bu]⟧/g, "");
