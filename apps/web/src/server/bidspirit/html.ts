import type { Segment } from "@/lib/rich-text";

/*
 * Bidspirit's long texts are HTML (seen on the real server: the house's own catalogs use <p>, <br />, <b>, and a plain
 * line break sent as text came back as a space). The server also re-writes what it receives - encodes quotes, adds its
 * own line breaks and indentation - so a text is compared by what a reader sees, not by its markup.
 */

export const RICH_FIELDS = new Set(["mainLangDesc", "secondLangDesc", "mainLangConditionReport"]);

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

/*
 * The platform stores letters beyond plain ASCII and Hebrew as HTML 4 names (seen: &eacute; in "Humenné"), so the whole
 * set that writes text is read back: the Latin-1 block by its order (character 161 on), then punctuation and others.
 */
const LATIN1 =
  "iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml";
const OTHERS: Record<string, number> = {
  OElig: 338, oelig: 339, Scaron: 352, scaron: 353, Yuml: 376, fnof: 402, circ: 710, tilde: 732,
  ensp: 8194, emsp: 8195, thinsp: 8201, zwnj: 8204, zwj: 8205, lrm: 8206, rlm: 8207, ndash: 8211, mdash: 8212,
  lsquo: 8216, rsquo: 8217, sbquo: 8218, ldquo: 8220, rdquo: 8221, bdquo: 8222, dagger: 8224, Dagger: 8225,
  bull: 8226, hellip: 8230, permil: 8240, prime: 8242, Prime: 8243, lsaquo: 8249, rsaquo: 8250, euro: 8364, trade: 8482,
  larr: 8592, rarr: 8594, harr: 8596, minus: 8722,
};
const ENTITIES: Record<string, string> = {
  ...Object.fromEntries(LATIN1.split(" ").map((name, i) => [name, String.fromCodePoint(161 + i)])),
  ...Object.fromEntries(Object.entries(OTHERS).map(([name, code]) => [name, String.fromCodePoint(code)])),
  quot: '"',
  apos: "'",
  lt: "<",
  gt: ">",
  nbsp: " ",
  amp: "&",
};
export const decodeEntities = (s: string) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (whole, name: string) => {
    if (name[0] === "#") return String.fromCodePoint(name[1] === "x" || name[1] === "X" ? parseInt(name.slice(2), 16) : Number(name.slice(1)));
    // names are case sensitive (é is not É); the five of markup are accepted either way
    return ENTITIES[name] ?? (/^(quot|apos|lt|gt|nbsp|amp)$/i.test(name) ? ENTITIES[name.toLowerCase()]! : whole);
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
