// A scripted stand-in for the OpenAI Responses API, for end-to-end runs of the AI features without any paid call:
//   node test/e2e-fake-openai.mjs            (port FAKE_OPENAI_PORT, default 3299)
// and start the app with BOOK_AI_OPENAI_BASE_URL=http://127.0.0.1:3299/v1 OPENAI_API_KEY=fake.
// It answers the analysis, the web-search research, the market search, the composition step (AI 2.0), the earlier
// writing step, the finalize check and the targeted rewrite (that one after FAKE_PATCH_DELAY_MS, so a second browser
// can watch the job run). The "analysis" boxes a signature on the second photo so close-ups are really cut.
import http from "node:http";

const PORT = Number(process.env.FAKE_OPENAI_PORT ?? 3299);
const PATCH_DELAY = Number(process.env.FAKE_PATCH_DELAY_MS ?? 12000);
const requests = [];

const NLI = "https://www.nli.org.il/he/books/NNL_ALEPH000000001";
const BID = "https://www.bidspirit.com/ui/lotPage/source/catalog/auction/9/lot/9";

const analysis = {
  itemType: { value: "BOOK", confidence: "high", note: null },
  identification: { summary: "ספר חובות הלבבות, זולקווא תקנ\"ט", existingTitleCheck: "more_precise_available", conflicts: [] },
  manuscriptAnalysis: { isManuscript: false, kind: null, attributionLevel: null, transcription: null, unreadable: [], writersCount: null, confidence: null, notes: null },
  fields: Object.fromEntries(
    ["title", "subtitle", "author", "printPlace", "printYear", "publisher", "edition", "extent", "bibliographicNotes", "conditionNotes"].map((k) => [
      k,
      { status: "unknown", value: null, confidence: null, source: null, imageIds: [], note: null },
    ]),
  ),
  findings: [{ kind: "signature", imageIds: [], transcription: "שייך לה\"ה יעקב", reading: "probable", attribution: null, attributionBasis: null, significance: null }],
  catalogHighlight: { status: "found", mainFeature: "הקדשה בכתב ידו של המחבר", reason: "הקדשה אישית בשער", evidence: "בשער", confidence: "high", verified: true, secondaryFeatures: [] },
  catalog: {
    headline: "הקדשה בכתב ידו של המחבר - חובות הלבבות",
    description: "עותק של ספר חובות הלבבות, ובו הקדשה בכתב ידו של המחבר.\n\nזולקווא, תקנ\"ט [1799]. מהדורה מאוחרת.\n\nמצב: כתמים.",
    boldPhrases: ["הקדשה בכתב ידו של המחבר"],
    confidence: "medium",
  },
  imagesReviewed: [],
  requiresReview: [],
  warnings: [],
};
for (const [k, v] of [["title", "ספר חובות הלבבות"], ["author", "רבינו בחיי אבן פקודה"], ["printPlace", "זולקווא"], ["printYear", "תקנ\"ט [1799]"]]) {
  analysis.fields[k] = { status: "found", value: v, confidence: "high", source: "image", imageIds: [], note: null };
}

const research = {
  sources: [
    { url: NLI, title: "חובות הלבבות - הספרייה הלאומית", siteName: "הספרייה הלאומית", kind: "national_library", refersTo: "work", learned: "רישום ביבליוגרפי של החיבור ושל מהדורותיו.", relevance: "קטלוג הספרייה הלאומית", contradicts: null, needsVerification: [] },
    { url: BID, title: "מכירה קודמת של עותק", siteName: "Bidspirit", kind: "past_auction", refersTo: "other_copy", learned: "עותק אחר של המהדורה נמכר עם חתימת בעלים.", relevance: "עותק של אותה מהדורה", contradicts: null, needsVerification: ["האם גם בעותק שלנו יש חתימת בעלים"] },
  ],
  summary: "החיבור נדפס פעמים רבות ויש מכירות קודמות של עותקים מהמהדורה.",
  contradictions: [],
  requiresVerification: ["האם זו המהדורה הראשונה"],
  inaccessible: [],
};

const written = {
  headline: "הקדשה בכתב ידו של המחבר - חובות הלבבות",
  description: "עותק של ספר חובות הלבבות, ובו הקדשה בכתב ידו של המחבר. החיבור נדפס פעמים רבות.\n\nזולקווא, תקנ\"ט [1799]. מהדורה מאוחרת.\n\nמצב: כתמים.",
  boldPhrases: ["הקדשה בכתב ידו של המחבר"],
  claims: [{ claim: "החיבור נדפס פעמים רבות", sourceIds: ["s1"], scope: "work" }],
  contradictions: [],
  requiresReview: [],
};

/** the images of a request, by their labels "[img-01 · ...]" */
const imageIds = (body) =>
  (body.input?.[0]?.content ?? [])
    .map((c) => (c.type === "input_text" ? /^\[(img-\d+(?:-top|-bottom)?)/.exec(c.text)?.[1] : null))
    .filter(Boolean);

function analysisFor(body) {
  const full = imageIds(body).filter((i) => !/-(top|bottom)$/.test(i));
  const signed = full[1] ?? full[0];
  const roles = ["cover", "title_page", "inner_page", "inner_page", "inner_page"];
  return {
    ...analysis,
    findings: signed
      ? [{ ...analysis.findings[0], imageIds: [signed], importance: "main", confidence: "high", region: { imageId: signed, x: 0.2, y: 0.62, w: 0.6, h: 0.16 } }]
      : analysis.findings,
    imagesReviewed: full.map((id, i) => ({ imageId: id, shows: i === 0 ? "כריכה" : i === 1 ? "דף שער" : "עמוד פנימי", usable: true, role: roles[i] ?? "inner_page", quality: "good", duplicateOf: null })),
    cropCandidates: signed ? [{ imageId: signed, kind: "title_page", x: 0.08, y: 0.08, w: 0.84, h: 0.5, caption: "דף השער", reason: null, confidence: "high" }] : [],
  };
}

function compositionFor(body) {
  const names = body.text.format.schema.properties.categories.properties.primary.enum.filter(Boolean);
  const text = body.input[0].content[0].text;
  const ids = [...text.matchAll(/^(img-\d+) /gm)].map((m) => m[1]);
  return {
    highlight: { main: "הקדשה בכתב ידו של המחבר", reason: "הקדשה אישית בשער", verified: true, secondary: ["מהדורה מאוחרת"], imageIds: ids.slice(1, 2) },
    headline: written.headline,
    description: written.description,
    conditionNotes: "כתמים.",
    boldPhrases: written.boldPhrases,
    claims: written.claims,
    contradictions: [],
    requiresReview: [],
    categories: { primary: names.includes("מוסר") ? "מוסר" : names[0], secondary: [], attributes: ["הקדשה"], confidence: "high" },
    valuation: { low: 600, high: 900, mid: 750, opening: 500, confidence: "medium", rationale: "שתי מכירות של אותה מהדורה בטווח הזה; ההקדשה מעלה את השווי.", warning: null, factorsUp: ["הקדשת המחבר"], factorsDown: ["כתמים"] },
    gallery: { images: ids.map((id, i) => ({ id, reason: i === 0 ? "כריכה" : i === 1 ? "דף השער וההקדשה" : "עמוד מייצג", evidenceFor: i === 1 ? ["f1"] : [] })).slice(0, 4).concat([{ id: "c1", reason: "תקריב ההקדשה", evidenceFor: ["f1"] }]), main: ids[1] ?? ids[0] ?? null, missingEvidence: [] },
    crops: [{ key: "c1", forGallery: true, forDesign: true, caption: "ההקדשה" }, { key: "c2", forGallery: false, forDesign: false, caption: "דף השער" }],
    design: {
      needed: true,
      family: "split",
      reason: "הקדשה בכתב יד היא המאפיין החשוב",
      mainImages: ids.slice(1, 2).concat(ids.slice(0, 1)),
      magnify: [{ key: "c1", shape: "oval", captionHe: "הקדשה בכתב ידו של המחבר", captionEn: "inscribed by the author", quote: "ובו הקדשה בכתב ידו של המחבר" }],
      copy: { titleHe: "חובות הלבבות", subtitleHe: null, titleEn: "Chovot HaLevavot", subtitleEn: null, authorHe: null, placeHe: "זולקווא", placeEn: "Zolkiew", yearHe: "תקנ\"ט", yearEn: "1799", hookHe: "הקדשה בכתב ידו של המחבר", hookEn: "inscribed", badges: ["DEDICATION"], quotes: { titleHe: "ספר חובות הלבבות", placeHe: "זולקווא", yearHe: "זולקווא, תקנ\"ט", authorHe: null, subtitleHe: null, hookHe: null } },
    },
  };
}

const comparables = [1, 2].map((n) => ({ house: n === 1 ? "קדם" : "Bidspirit", saleName: `מכירה ${80 + n}`, lot: String(10 + n), url: `${BID}-${n}`, saleDate: `2025-0${n}-12`, description: "חובות הלבבות, זולקווא תקנ\"ט, עם הקדשה", printYear: "תקנ\"ט", edition: null, condition: "כתמים", features: "הקדשה", openingPrice: 400, hammerPrice: n === 1 ? 700 : 820, totalPrice: null, currency: "USD", sold: "sold", match: "same_edition", differences: null, priceSource: "עמוד הלוט" }));
comparables.push({ ...comparables[0], lot: "99", url: `${BID}-3`, hammerPrice: null, sold: "unsold", match: "similar_edition" });

const usage = { input_tokens: 4000, input_tokens_details: { cached_tokens: 0 }, output_tokens: 800, output_tokens_details: { reasoning_tokens: 100 } };
const reply = (res, output) => {
  res.writeHead(200, { "content-type": "application/json", "x-request-id": `fake-${requests.length}` });
  res.end(JSON.stringify({ id: `resp_${requests.length}`, model: "gpt-5.4-mini-fake", status: "completed", output, usage }));
};
const message = (text, annotations = []) => ({ type: "message", content: [{ type: "output_text", text: JSON.stringify(text), annotations }] });

http
  .createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", async () => {
      if (req.method === "GET" && req.url === "/health") return res.end("ok");
      if (req.method === "GET" && req.url === "/requests") {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify(requests));
      }
      if (req.method === "DELETE" && req.url === "/requests") {
        requests.length = 0;
        return res.end("cleared");
      }
      const body = raw ? JSON.parse(raw) : {};
      const name = body.text?.format?.name ?? "";
      const tools = (body.tools ?? []).map((t) => t.type);
      requests.push({ name, tools, max_tool_calls: body.max_tool_calls ?? null });
      if (tools.includes("web_search") && name === "market_comparables") {
        return reply(res, [
          { type: "web_search_call", status: "completed", action: { type: "search", query: "חובות הלבבות זולקווא מכירה", sources: comparables.map((c) => ({ url: c.url })) } },
          message({ comparables, notes: [] }, comparables.map((c) => ({ type: "url_citation", url: c.url, title: c.house }))),
        ]);
      }
      if (tools.includes("web_search")) {
        await new Promise((r) => setTimeout(r, 500));
        return reply(res, [
          { type: "web_search_call", status: "completed", action: { type: "search", query: "חובות הלבבות זולקווא תקנ\"ט", sources: [{ url: NLI }, { url: BID }] } },
          message(research, [{ type: "url_citation", url: NLI, title: "NLI" }, { type: "url_citation", url: BID, title: "Bidspirit" }]),
        ]);
      }
      if (name === "item_analysis") {
        await new Promise((r) => setTimeout(r, Number(process.env.FAKE_ANALYSIS_DELAY_MS ?? 1500)));
        return reply(res, [message(analysisFor(body))]);
      }
      if (name === "cover_lead") {
        return reply(res, [message({ leads: [
          { he: "הקדשה בכתב ידו", en: "Dedication in his hand", quote: "הקדשה בכתב ידו של המחבר", kind: "dedication", score: 9 },
          { he: "נדפס פעמים רבות", en: "Printed many times", quote: "נדפס פעמים רבות", kind: "content", score: 6 },
          { he: "מהדורה מאוחרת", en: "A later edition", quote: "מהדורה מאוחרת", kind: "first_edition", score: 5 },
        ] })]);
      }
      if (name === "catalog_composition") return reply(res, [message(compositionFor(body))]);
      if (name === "catalog_after_research") return reply(res, [message(written)]);
      if (name === "catalog_patch") {
        await new Promise((r) => setTimeout(r, PATCH_DELAY));
        return reply(res, [message({ ops: [{ field: "catalogDescription", op: "add", target: null, anchor: "מהדורה מאוחרת.", content: "בשער חתימת בעלים של רבי משה סופר.", boldPhrases: ["חתימת בעלים של רבי משה סופר"], reason: "חתימה" }] })]);
      }
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: `fake openai: unknown request ${name}` } }));
    });
  })
  .listen(PORT, "127.0.0.1", () => console.log(`fake openai on ${PORT}`));
