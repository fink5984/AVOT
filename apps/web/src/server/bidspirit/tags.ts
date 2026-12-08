/*
 * Bidspirit's tags: a fixed list of its own (codes), up to two on an item. Read from the public portal of the Israeli
 * site (region IL, content ART) on 2026-12-08, names as the portal shows them.
 */

const GROUPS: Record<string, [string, string][]> = {
  יודאיקה: [
    ["judaica_books", "ספרים, ספרי קודש, כתבי עת"],
    ["judaica_chabad", 'חב"ד'],
    ["judaica_chanukahlamps", "חנוכיות"],
    ["judaica_hagadot", "הגדות לפסח"],
    ["judaica_historicaldocs", "מסמכים היסטוריים"],
    ["judaica_jewishart", "אמנות יהודית"],
    ["judaica_letters", "כתבי יד, מכתבי רבנים ואדמורים"],
    ["judaica_kabala", "קבלה, חסידות, דפוסי זיטאמיר וסלאויטא"],
    ["judaica_posters", "כרזות ותצלומים"],
    ["judaica_ritualarticles", "תשמישי קדושה"],
    ["judaica_silveritems", "כלי כסף"],
    ["judaica_talismans", "קמעות"],
    ["judaica_virtuousitems", "חפצי צדיקים"],
    ["judaica_cups", "גביעים וכוסות"],
  ],
  אספנות: [
    ["collectibles_israeliana", "ישראליאנה"],
    ["collectibles_bezalel", "בצלאל"],
    ["collectibles_hertzel", 'הרצל, קק"ל, ציונות'],
    ["collectibles_holocaust", "שואה, אנטישמיות ושארית הפליטה"],
    ["collectibles_archeology", "ארכיאולוגיה"],
    ["collectibles_FossilsShellsNatural", "מאובנים, צדפים ואוספי טבע"],
    ["collectibles_fareast", "מזרח רחוק"],
    ["collectibles_islam", "איסלם"],
    ["collectibles_books", "ספרים וחוברות"],
    ["collectibles_papers", "עיתונים, ניירת, גלויות וצילומים"],
    ["collectibles_autographs", "אוטוגרפים"],
    ["collectibles_posters", "שלטים, כרזות ומודעות"],
    ["collectibles_maps", "מפות וקרטוגרפיה"],
    ["collectibles_porcelain", "פורצלן, קרמיקה, זכוכית"],
    ["collectibles_silveritems", "כלי כסף"],
    ["collectibles_medals", "סמלים, מדליות וסיכות"],
    ["collectibles_tools", "כלי עבודה, מכשירים ומכונות"],
    ["collectibles_writingtools", "כלי כתיבה"],
    ["collectibles_weapons", "כלי נשק, ציד וציוד צבאי"],
    ["collectibles_wine", "יין ומשקאות"],
    ["collectibles_sportmemrabilia", "פריטי ספורט"],
    ["collectibles_toys", "צעצועים ומשחקים"],
    ["collectibles_tradingcards", "קלפי אספנות"],
    ["collectibles_comicsbooks", "קומיקס"],
    ["collectibles_tvandfilms", "קולנוע, טלוויזיה ומוזיקה"],
    ["collectibles_music", "כלי נגינה ומוסיקה"],
  ],
  אמנות: [
    ["art_israelidrawing", "ציור ישראלי"],
    ["art_internationaldrawing", "ציור בינלאומי"],
    ["art_books", "ספרי אמנות"],
    ["art_sculpture", "פיסול"],
    ["art_lithography", "תחריטים וליטוגרפיות"],
    ["art_photography", "צילום"],
  ],
  "נומיסמטיקה ופילטליה": [
    ["numismaticandphilatelic_israelancient", "מטבעות עתיקים מישראל"],
    ["numismaticandphilatelic_worldancient", "מטבעות עתיקים מהעולם"],
    ["numismaticandphilatelic_israelcoinbefore", "מטבעות ישראל - לפני קום המדינה"],
    ["numismaticandphilatelic_israelcoinafter", "מטבעות ישראל - לאחר קום המדינה"],
    ["numismaticandphilatelic_israelanualset", "ישראל סטים שנתיים ומארזים"],
    ["numismaticandphilatelic_worldcoins", "מטבעות מכל העולם"],
    ["numismaticandphilatelic_globalerrorscoins", "מטבעות ושטרות שגיאה"],
    ["numismaticandphilatelic_israelbillbefore", "שטרות ישראל - לפני קום המדינה"],
    ["numismaticandphilatelic_israelbillafter", "שטרות ישראל - לאחר קום המדינה"],
    ["numismaticandphilatelic_worldbills", "שטרות מכל העולם"],
    ["numismaticandphilatelic_medalsandbullion", "מדליות רשמיות ובוליונים ישראל"],
    ["numismaticandphilatelic_worldmedalsandbullion", "מדליות רשמיות ובוליונים מהעולם"],
    ["numismaticandphilatelic_globaltoken", "אסימונים וטוקנים"],
    ["numismaticandphilatelic_replicaandfantasy", "מטבעות ושטרות רפליקה ופנטזיה"],
    ["numismaticandphilatelic_otherpayments", "אמצעי תשלום אחרים"],
    ["numismaticandphilatelic_stampsisrael", "בולים מישראל"],
    ["numismaticandphilatelic_stampsworld", "בולים מהעולם"],
    ["numismaticandphilatelic_globalerrorsstamps", "בולים שגיאות"],
    ["numismaticandphilatelic_stampsalbums", "אלבומים עם בולים"],
    ["numismaticandphilatelic_Postcardsletterssouvenirpagesil", "גלויות, מכתבים ודפי מזכרת מישראל"],
    ["numismaticandphilatelic_Postcardsletterssouvenirpagesglobal", "גלויות, מכתבים ודפי מזכרת מהעולם"],
  ],
  תכשיטים: [
    ["jewelry_bracelets", "צמידים"],
    ["jewelry_earrings", "עגילים"],
    ["jewelry_gold", "זהב"],
    ["jewelry_necklace", "שרשראות"],
    ["jewelry_pendants", "תליונים"],
    ["jewelry_pins", "סיכות"],
    ["jewelry_rings", "טבעות"],
    ["jewelry_silver", "כסף"],
    ["jewelry_watches", "שעוני יד וכיס"],
    ["jewelry_gems", "קריסטל ואבני חן"],
  ],
  "דברים לבית": [
    ["home_Cabinets", "ארונות, ארונות בגדים ותיבות אחסון"],
    ["home_bronze", "ברונזה"],
    ["home_Display", "ויטרינות, כונניות ומדפים"],
    ["home_vintage", "וינטג'"],
    ["home_holidays", "חגים"],
    ["home_decorativeart", "חפצי נוי"],
    ["home_Seating", "כיסאות, כורסאות, ספסלים וספות"],
    ["home_Sideboards", "מזנונים ושידות אוכל"],
    ["home_BedsNightstands", "מיטות ושידות לילה"],
    ["home_mirrorsandwalldecor", "מראות ועיצוב קירות"],
    ["home_kitchen", 'סכו"ם ומטבח'],
    ["home_Dressers", "קומודות ושידות מגירות"],
    ["home_Outdoor", "ריהוט גן וחוץ"],
    ["home_Desks", "שולחנות כתיבה וקונסולות"],
    ["home_Tables", "שולחנות אוכל, קפה וצד"],
    ["home_carpets", "שטיחים וטקסטיל"],
    ["home_watch", "שעוני קיר, שולחן ורצפה"],
    ["home_Lighting", "תאורה, מנורות ושנדלירים"],
  ],
  אופנה: [
    ["fashion_bagspurses", "תיקים וארנקים"],
    ["fashion_caneswalkingsticks", "מקלות הליכה"],
    ["fashion_eyeglasses", "משקפיים ואביזרי ראיה"],
    ["fashion_tiesscarves", "צעיפים, עניבות ומטפחות"],
    ["fashion_shoes", "נעליים"],
    ["fashion_beltsbuckles", "חגורות ואבזמים"],
    ["fashion_designerclothing", "מעצבים ומותגים"],
    ["fashion_vintageclothing", "בגדי וינטאג'"],
  ],
};

export const MAX_TAGS = 2;
export const TAG_CODES: string[] = Object.values(GROUPS).flatMap((g) => g.map(([code]) => code));
const known = new Set(TAG_CODES);

/** for a screen's drop-down: group, then code and name */
export const TAG_OPTIONS = Object.entries(GROUPS).map(([group, tags]) => ({ group, tags: tags.map(([code, name]) => ({ code, name })) }));
const names = new Map(Object.values(GROUPS).flat());
export const tagName = (code: string): string => names.get(code) ?? code;

export const TAG_RULES = [
  `בחר תגית אחת או ${2}, רק מקודי הרשימה. הראשונה: סוג הפריט (ספר: judaica_books. מכתב או כתב יד של רב: judaica_letters. מסמך היסטורי: judaica_historicaldocs).`,
  "השנייה: רק אם נושא או ייחוד מתאים בבירור (למשל חסידות או קבלה: judaica_kabala, הגדה: judaica_hagadot, חפץ או עותק של צדיק: judaica_virtuousitems). אם אין, אל תוסיף.",
].join("\n");

/** the whole list as the model reads it: group, then "code = name" */
export const TAG_LIST_TEXT = Object.entries(GROUPS)
  .map(([group, tags]) => `${group}:\n${tags.map(([code, name]) => `  ${code} = ${name}`).join("\n")}`)
  .join("\n");

export const tagList = (value: unknown): string[] =>
  String(value ?? "")
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);

/**
 * Was what the item carries chosen (so it stays)? It has one of the platform's tags, and none of AVOT's Hebrew category
 * names that were once written there by mistake (the platform's own values are codes).
 */
export const hasPlatformTags = (value: unknown): boolean => {
  const tags = tagList(value);
  return tags.some((t) => known.has(t)) && !tags.some((t) => /[א-ת]/.test(t));
};

/** only real codes, each once, at most two */
export const cleanTags = (tags: string[]): string[] => [...new Set(tags.filter((t) => known.has(t)))].slice(0, MAX_TAGS);
