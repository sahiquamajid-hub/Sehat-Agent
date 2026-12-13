/**
 * ─────────────────────────────────────────────────────────────────────────────
 * doctorLookupText.ts — language, vocabulary and message-parsing helpers for
 * the Doctor-Lookup agent (Track B).
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * Everything in this file is PURE and DETERMINISTIC (no network, no AI). It
 * exists so Doctor-Lookup keeps working when Gemini is slow, overloaded or out
 * of quota, and so people who write English, Roman Urdu ("dil ka doctor"),
 * Urdu script or a mix can all be understood.
 *
 *   - parseDoctorMessage()  → pulls name / specialty / hospital / city out of text
 *   - isDontKnow()          → "pata nahi", "don't know", "پتا نہیں" …
 *   - compareNames()        → exact vs close name matching (spelling tolerant)
 *   - messages()            → every user-facing sentence in en / roman / ur
 *
 * NOTE: regexes that need Unicode property classes are built with
 * `new RegExp(string, "u")` on purpose — it type-checks under any tsconfig
 * `target` (including es5).
 */

export type Lang = "en" | "roman" | "ur";

// ─── Folding / tokenizing ───────────────────────────────────────────────────

const ARABIC_MARKS_RE = new RegExp("[\\u064B-\\u065F\\u0670\\u06D6-\\u06ED]", "g");

/** Lower-case and unify Arabic/Urdu letter variants so matching is forgiving. */
export function foldText(s: string): string {
  return s
    .toLowerCase()
    .replace(/ي/g, "ی") // Arabic yeh  -> Farsi yeh
    .replace(/ى/g, "ی") // alef maksura -> Farsi yeh
    .replace(/ك/g, "ک") // Arabic kaf  -> keheh
    .replace(/ه/g, "ہ") // Arabic heh  -> heh goal
    .replace(ARABIC_MARKS_RE, "")
    .replace(/[‘’]/g, "'");
}

export interface Tok {
  raw: string;
  norm: string;
  start: number;
  end: number;
}

/** Split text into word tokens (letters, optional ' or - inside, optional trailing "."). */
export function tokenize(text: string): Tok[] {
  const re = new RegExp("[\\p{L}\\p{M}][\\p{L}\\p{M}'\\u2019\\-]*\\.?", "gu");
  const out: Tok[] = [];
  let m: RegExpExecArray | null = re.exec(text);
  while (m !== null) {
    const raw = m[0];
    out.push({
      raw: raw,
      norm: foldText(raw).replace(/[.'\-]/g, ""),
      start: m.index,
      end: m.index + raw.length,
    });
    m = re.exec(text);
  }
  return out;
}

function hasArabicScript(s: string): boolean {
  return new RegExp("[\\u0600-\\u06FF]").test(s);
}

function words(s: string): string[] {
  return s.split(/\s+/).filter(function (w) {
    return w.length > 0;
  });
}

// ─── Specialty vocabulary ───────────────────────────────────────────────────

export interface Specialty {
  /** Name shown in result lines, e.g. "Cardiology". */
  canonical: string;
  /** Singular noun used in search queries, e.g. "cardiologist". */
  searchTerm: string;
  /** Plural noun for English messages, e.g. "cardiologists". */
  plural: string;
  /** Label in Roman Urdu messages. */
  roman: string;
  /** Label in Urdu-script messages. */
  ur: string;
  /** 1 = specific, 2 = general (loses ties against specific specialties). */
  priority: number;
  /** Unambiguous terms — safe to look for inside web snippets too. */
  formal: string[];
  /** Everyday words — only trusted in what the USER typed. */
  loose: string[];
}

export const SPECIALTIES: Specialty[] = [
  {
    canonical: "Cardiology", searchTerm: "cardiologist", plural: "cardiologists",
    roman: "dil ke doctor", ur: "دل کا ڈاکٹر", priority: 1,
    formal: ["cardiologist", "cardiologists", "cardiology", "cardiac specialist", "heart specialist", "cardiac surgeon", "cardiothoracic surgeon"],
    loose: ["heart", "heart doctor", "cardiac", "cardio", "dil", "دل"],
  },
  {
    canonical: "Pediatrics", searchTerm: "pediatrician", plural: "pediatricians",
    roman: "bachon ke doctor", ur: "بچوں کا ڈاکٹر", priority: 1,
    formal: ["pediatrician", "pediatricians", "paediatrician", "paediatricians", "pediatrics", "paediatrics", "pediatric", "paediatric", "child specialist", "children specialist", "neonatologist"],
    loose: ["child", "children", "kids", "kid", "baby", "babies", "peds", "bachon", "bacho", "bachay", "bachy", "bacha", "بچوں", "بچے", "بچہ", "بچّوں"],
  },
  {
    canonical: "Gynecology", searchTerm: "gynecologist", plural: "gynecologists",
    roman: "khawateen ke doctor", ur: "خواتین کا ڈاکٹر", priority: 1,
    formal: ["gynecologist", "gynecologists", "gynaecologist", "gynaecologists", "gynecology", "gynaecology", "gynae", "obstetrician", "obstetricians", "obstetrics", "ob gyn", "obgyn", "women specialist"],
    loose: ["gynea", "gyne", "gynie", "gynic", "lady doctor", "ladies doctor", "female doctor", "women doctor", "women", "maternity", "pregnancy", "zanana", "zanani", "khawateen", "khawateen", "aurat", "auratoon", "aurton", "خواتین", "زنانہ", "زچگی", "لیڈی", "عورتوں"],
  },
  {
    canonical: "Orthopedics", searchTerm: "orthopedic doctor", plural: "orthopedic doctors",
    roman: "haddi ke doctor", ur: "ہڈیوں کا ڈاکٹر", priority: 1,
    formal: ["orthopedic", "orthopaedic", "orthopedics", "orthopaedics", "orthopedist", "orthopaedist", "orthopedic surgeon", "orthopaedic surgeon", "bone specialist", "spine surgeon"],
    loose: ["ortho", "bone", "bones", "bone doctor", "haddi", "haddiyon", "hadi", "hadiyon", "joint", "joints", "ہڈی", "ہڈیوں", "جوڑ", "جوڑوں"],
  },
  {
    canonical: "Neurosurgery", searchTerm: "neurosurgeon", plural: "neurosurgeons",
    roman: "neurosurgeon", ur: "نیوروسرجن", priority: 1,
    formal: ["neurosurgeon", "neurosurgeons", "neurosurgery"],
    loose: ["brain surgeon", "نیوروسرجن"],
  },
  {
    canonical: "Neurology", searchTerm: "neurologist", plural: "neurologists",
    roman: "dimagh o aasab ke doctor", ur: "دماغ و اعصاب کا ڈاکٹر", priority: 1,
    formal: ["neurologist", "neurologists", "neurology", "brain specialist", "neurophysician"],
    loose: ["neuro", "brain", "dimagh", "dimag", "dimagh ka doctor", "nerves", "nerve", "aasab", "asab", "اعصاب", "دماغ"],
  },
  {
    canonical: "Psychiatry", searchTerm: "psychiatrist", plural: "psychiatrists",
    roman: "zehni sehat ke doctor", ur: "ذہنی امراض کا ڈاکٹر", priority: 1,
    formal: ["psychiatrist", "psychiatrists", "psychiatry"],
    loose: ["mental health", "mental doctor", "mental", "nafsiyati", "dimaghi", "zehni", "ذہنی", "نفسیاتی"],
  },
  {
    canonical: "Psychology", searchTerm: "psychologist", plural: "psychologists",
    roman: "mahir-e-nafsiyat", ur: "ماہرِ نفسیات", priority: 1,
    formal: ["psychologist", "psychologists", "psychology", "counselor", "counsellor", "therapist", "therapists"],
    loose: ["nafsiyat", "نفسیات"],
  },
  {
    canonical: "ENT", searchTerm: "ENT specialist", plural: "ENT specialists",
    roman: "kaan naak gale ke doctor", ur: "ناک کان گلے کا ڈاکٹر", priority: 1,
    formal: ["ent", "ent specialist", "otolaryngologist", "otolaryngology", "ear nose throat", "ear nose and throat", "ear nose & throat"],
    loose: ["kaan naak gala", "kaan naak", "kaan", "کان ناک گلا", "ناک کان گلا", "کان", "ناک", "گلا"],
  },
  {
    canonical: "Ophthalmology", searchTerm: "eye specialist", plural: "eye specialists",
    roman: "aankhon ke doctor", ur: "آنکھوں کا ڈاکٹر", priority: 1,
    formal: ["ophthalmologist", "ophthalmologists", "ophthalmology", "eye specialist", "eye surgeon", "optometrist", "retina specialist"],
    loose: ["eye", "eyes", "eye doctor", "aankh", "ankh", "aankhon", "ankhon", "aankhen", "ankhen", "آنکھ", "آنکھوں", "آنکھیں"],
  },
  {
    canonical: "Dentistry", searchTerm: "dentist", plural: "dentists",
    roman: "dant ke doctor", ur: "دانتوں کا ڈاکٹر", priority: 1,
    formal: ["dentist", "dentists", "dentistry", "dental", "dental surgeon", "orthodontist", "orthodontists", "endodontist", "periodontist"],
    loose: ["dant", "daant", "dandon", "dantoon", "teeth", "tooth", "دانت", "دانتوں"],
  },
  {
    canonical: "Dermatology", searchTerm: "dermatologist", plural: "dermatologists",
    roman: "jild ke doctor", ur: "جلد کا ڈاکٹر", priority: 1,
    formal: ["dermatologist", "dermatologists", "dermatology", "skin specialist", "cosmetologist", "cosmetic dermatologist"],
    loose: ["derma", "skin", "skin doctor", "jild", "jildi", "جلد", "چمڑی", "جلدی"],
  },
  {
    canonical: "Urology", searchTerm: "urologist", plural: "urologists",
    roman: "urologist (peshab/pathri)", ur: "یورولوجسٹ", priority: 1,
    formal: ["urologist", "urologists", "urology"],
    loose: ["kidney stone", "kidney stones", "pathri", "peshab", "پتھری", "پیشاب", "مثانہ"],
  },
  {
    canonical: "Nephrology", searchTerm: "nephrologist", plural: "nephrologists",
    roman: "gurde ke doctor", ur: "گردوں کا ڈاکٹر", priority: 1,
    formal: ["nephrologist", "nephrologists", "nephrology", "kidney specialist"],
    loose: ["kidney", "kidneys", "gurda", "gurde", "gurday", "gurdon", "گردہ", "گردے", "گردوں"],
  },
  {
    canonical: "Gastroenterology", searchTerm: "gastroenterologist", plural: "gastroenterologists",
    roman: "pait/jigar ke doctor", ur: "معدے و جگر کا ڈاکٹر", priority: 1,
    formal: ["gastroenterologist", "gastroenterologists", "gastroenterology", "gastro", "hepatologist", "hepatology", "stomach specialist", "liver specialist"],
    loose: ["stomach", "liver", "pait", "meda", "jigar", "jigar ka doctor", "معدہ", "معدے", "جگر", "پیٹ"],
  },
  {
    canonical: "Pulmonology", searchTerm: "pulmonologist", plural: "pulmonologists",
    roman: "seene/phephron ke doctor", ur: "سینے و پھیپھڑوں کا ڈاکٹر", priority: 1,
    formal: ["pulmonologist", "pulmonologists", "pulmonology", "chest specialist", "lung specialist", "chest physician"],
    loose: ["chest", "lungs", "lung", "tb", "phephre", "phephron", "phaiphre", "seena", "seene", "سینہ", "سینے", "پھیپھڑے", "پھیپھڑوں"],
  },
  {
    canonical: "Endocrinology", searchTerm: "endocrinologist", plural: "endocrinologists",
    roman: "sugar/thyroid ke doctor", ur: "شوگر و ہارمون کا ڈاکٹر", priority: 1,
    formal: ["endocrinologist", "endocrinologists", "endocrinology", "diabetologist", "diabetologists", "diabetes specialist"],
    loose: ["diabetes", "diabetic", "sugar", "thyroid", "shugar", "ذیابیطس", "شوگر", "تھائرائیڈ"],
  },
  {
    canonical: "Oncology", searchTerm: "oncologist", plural: "oncologists",
    roman: "cancer ke doctor", ur: "کینسر کا ڈاکٹر", priority: 1,
    formal: ["oncologist", "oncologists", "oncology", "cancer specialist"],
    loose: ["cancer", "کینسر", "سرطان"],
  },
  {
    canonical: "Rheumatology", searchTerm: "rheumatologist", plural: "rheumatologists",
    roman: "jodon ke doctor", ur: "جوڑوں کے امراض کا ڈاکٹر", priority: 1,
    formal: ["rheumatologist", "rheumatologists", "rheumatology"],
    loose: ["arthritis"],
  },
  {
    canonical: "Physiotherapy", searchTerm: "physiotherapist", plural: "physiotherapists",
    roman: "physiotherapist", ur: "فزیوتھراپسٹ", priority: 1,
    formal: ["physiotherapist", "physiotherapists", "physiotherapy", "physio"],
    loose: ["فزیوتھراپسٹ"],
  },
  {
    canonical: "General Medicine", searchTerm: "general physician", plural: "general physicians",
    roman: "general physician", ur: "جنرل فزیشن", priority: 2,
    formal: ["physician", "physicians", "general physician", "consultant physician", "internal medicine", "family physician", "general medicine", "medical specialist", "internist"],
    loose: ["gp", "family doctor", "general doctor", "aam doctor", "فزیشن", "جنرل فزیشن"],
  },
  {
    canonical: "General Surgery", searchTerm: "general surgeon", plural: "general surgeons",
    roman: "general surgeon", ur: "جنرل سرجن", priority: 2,
    formal: ["general surgeon", "general surgeons", "general surgery", "surgeon", "surgeons"],
    loose: ["surgery", "jarrah", "جراح", "سرجن"],
  },
];

interface SpecialtyPhrase {
  tokens: string[];
  spec: Specialty;
  formal: boolean;
}

function buildSpecialtyPhrases(): SpecialtyPhrase[] {
  const out: SpecialtyPhrase[] = [];
  SPECIALTIES.forEach(function (spec) {
    spec.formal.forEach(function (p) {
      out.push({ tokens: words(foldText(p)).map(stripPunct).filter(nonEmpty), spec: spec, formal: true });
    });
    spec.loose.forEach(function (p) {
      out.push({ tokens: words(foldText(p)).map(stripPunct).filter(nonEmpty), spec: spec, formal: false });
    });
  });
  // Longest phrases first so "kidney stone" beats "kidney".
  out.sort(function (a, b) {
    return b.tokens.length - a.tokens.length;
  });
  return out;
}

function nonEmpty(s: string): boolean {
  return s.length > 0;
}

function stripPunct(s: string): string {
  return s.replace(/[.'\-&]/g, "");
}

const SPECIALTY_PHRASES: SpecialtyPhrase[] = buildSpecialtyPhrases();

interface SpecMatch {
  start: number;
  len: number;
  spec: Specialty;
}

function matchAt(toks: Tok[], i: number, phrase: string[]): boolean {
  if (i + phrase.length > toks.length) return false;
  for (let k = 0; k < phrase.length; k++) {
    if (toks[i + k].norm !== phrase[k]) return false;
  }
  return true;
}

/** All specialty matches in a token list (formalOnly = ignore everyday words). */
function findSpecialtyMatches(toks: Tok[], formalOnly: boolean): SpecMatch[] {
  const out: SpecMatch[] = [];
  let i = 0;
  while (i < toks.length) {
    let hit: SpecialtyPhrase | null = null;
    for (let p = 0; p < SPECIALTY_PHRASES.length; p++) {
      const ph = SPECIALTY_PHRASES[p];
      if (formalOnly && !ph.formal) continue;
      if (ph.tokens.length === 0 || ph.tokens[0] === "") continue;
      if (matchAt(toks, i, ph.tokens)) {
        hit = ph;
        break;
      }
    }
    if (hit) {
      out.push({ start: i, len: hit.tokens.length, spec: hit.spec });
      i += hit.tokens.length;
    } else {
      i += 1;
    }
  }
  return out;
}

function bestSpecMatch(matches: SpecMatch[]): SpecMatch | null {
  let best: SpecMatch | null = null;
  matches.forEach(function (m) {
    if (
      best === null ||
      m.spec.priority < best.spec.priority ||
      (m.spec.priority === best.spec.priority && m.start < best.start)
    ) {
      best = m;
    }
  });
  return best;
}

/** Find a specialty in free text. formalOnly=true is for web-snippet text. */
export function findSpecialty(text: string, formalOnly: boolean): Specialty | null {
  const best = bestSpecMatch(findSpecialtyMatches(tokenize(text), formalOnly));
  return best ? (best as SpecMatch).spec : null;
}

/** Distinct specialties mentioned (formal terms only) — used on snippet text. */
export function findAllFormalSpecialties(text: string): Specialty[] {
  const seen: { [k: string]: boolean } = {};
  const out: Specialty[] = [];
  findSpecialtyMatches(tokenize(text), true).forEach(function (m) {
    if (!seen[m.spec.canonical]) {
      seen[m.spec.canonical] = true;
      out.push(m.spec);
    }
  });
  return out;
}

export function specialtyByCanonical(name: string | undefined): Specialty | null {
  if (!name) return null;
  const f = name.toLowerCase();
  for (let i = 0; i < SPECIALTIES.length; i++) {
    if (SPECIALTIES[i].canonical.toLowerCase() === f) return SPECIALTIES[i];
  }
  return null;
}

/**
 * Normalise any department string (from a user, Gemini or a web page) to a
 * canonical specialty name. Returns null when nothing recognisable is found.
 */
export function canonicalDepartment(raw: string | undefined | null): string | null {
  if (!raw) return null;
  const direct = specialtyByCanonical(raw.trim());
  if (direct) return direct.canonical;
  const s = findSpecialty(raw, false);
  return s ? s.canonical : null;
}

// ─── Cities ─────────────────────────────────────────────────────────────────

interface City {
  canonical: string;
  ur: string;
  aliases: string[];
}

const CITIES: City[] = [
  { canonical: "Karachi", ur: "کراچی", aliases: ["karachi", "khi", "karchi", "krachi", "karaachi", "karanchi", "کراچی"] },
  { canonical: "Lahore", ur: "لاہور", aliases: ["lahore", "lhr", "lahor", "lahaur", "لاہور", "لاہوڑ"] },
  { canonical: "Islamabad", ur: "اسلام آباد", aliases: ["islamabad", "isb", "islambad", "islamabd", "islamabaad", "اسلام آباد", "اسلام‌آباد"] },
  { canonical: "Rawalpindi", ur: "راولپنڈی", aliases: ["rawalpindi", "pindi", "rwp", "rawalpindy", "rawalpindi", "راولپنڈی", "پنڈی"] },
  { canonical: "Peshawar", ur: "پشاور", aliases: ["peshawar", "pesawar", "peshawer", "پشاور"] },
  { canonical: "Quetta", ur: "کوئٹہ", aliases: ["quetta", "kwetta", "کوئٹہ"] },
  { canonical: "Faisalabad", ur: "فیصل آباد", aliases: ["faisalabad", "fsd", "lyallpur", "faislabad", "فیصل آباد"] },
  { canonical: "Multan", ur: "ملتان", aliases: ["multan", "ملتان"] },
  { canonical: "Hyderabad", ur: "حیدرآباد", aliases: ["hyderabad", "haiderabad", "hyderbad", "حیدرآباد", "حیدر آباد"] },
  { canonical: "Sialkot", ur: "سیالکوٹ", aliases: ["sialkot", "سیالکوٹ"] },
  { canonical: "Gujranwala", ur: "گوجرانوالہ", aliases: ["gujranwala", "gujranwalla", "گوجرانوالہ"] },
  { canonical: "Bahawalpur", ur: "بہاولپور", aliases: ["bahawalpur", "bahawalpoor", "بہاولپور"] },
  { canonical: "Sargodha", ur: "سرگودھا", aliases: ["sargodha", "sargoda", "سرگودھا"] },
  { canonical: "Sukkur", ur: "سکھر", aliases: ["sukkur", "sakhar", "سکھر"] },
  { canonical: "Larkana", ur: "لاڑکانہ", aliases: ["larkana", "larkano", "لاڑکانہ"] },
  { canonical: "Abbottabad", ur: "ایبٹ آباد", aliases: ["abbottabad", "abbotabad", "ایبٹ آباد"] },
  { canonical: "Mardan", ur: "مردان", aliases: ["mardan", "مردان"] },
  { canonical: "Gujrat", ur: "گجرات", aliases: ["gujrat", "گجرات"] },
  { canonical: "Jhelum", ur: "جہلم", aliases: ["jhelum", "jehlum", "جہلم"] },
  { canonical: "Sahiwal", ur: "ساہیوال", aliases: ["sahiwal", "ساہیوال"] },
  { canonical: "Rahim Yar Khan", ur: "رحیم یار خان", aliases: ["rahim yar khan", "ryk", "رحیم یار خان"] },
  { canonical: "Dera Ghazi Khan", ur: "ڈیرہ غازی خان", aliases: ["dera ghazi khan", "dg khan", "d g khan", "ڈیرہ غازی خان"] },
  { canonical: "Dera Ismail Khan", ur: "ڈیرہ اسماعیل خان", aliases: ["dera ismail khan", "di khan", "d i khan", "ڈیرہ اسماعیل خان"] },
  { canonical: "Mirpur", ur: "میرپور", aliases: ["mirpur", "میرپور"] },
  { canonical: "Muzaffarabad", ur: "مظفرآباد", aliases: ["muzaffarabad", "muzafarabad", "مظفرآباد", "مظفر آباد"] },
  { canonical: "Gilgit", ur: "گلگت", aliases: ["gilgit", "گلگت"] },
  { canonical: "Skardu", ur: "سکردو", aliases: ["skardu", "سکردو"] },
  { canonical: "Kasur", ur: "قصور", aliases: ["kasur", "قصور"] },
  { canonical: "Okara", ur: "اوکاڑہ", aliases: ["okara", "اوکاڑہ"] },
  { canonical: "Mingora", ur: "مینگورہ", aliases: ["mingora", "مینگورہ"] },
  { canonical: "Swat", ur: "سوات", aliases: ["swat", "سوات"] },
  { canonical: "Nawabshah", ur: "نواب شاہ", aliases: ["nawabshah", "nawab shah", "نواب شاہ"] },
  { canonical: "Chiniot", ur: "چنیوٹ", aliases: ["chiniot", "چنیوٹ"] },
  { canonical: "Sheikhupura", ur: "شیخوپورہ", aliases: ["sheikhupura", "shaikhupura", "شیخوپورہ"] },
  { canonical: "Wah Cantt", ur: "واہ کینٹ", aliases: ["wah cantt", "wah cant", "واہ کینٹ"] },
  { canonical: "Taxila", ur: "ٹیکسلا", aliases: ["taxila", "ٹیکسلا"] },
  { canonical: "Kohat", ur: "کوہاٹ", aliases: ["kohat", "کوہاٹ"] },
  { canonical: "Bannu", ur: "بنوں", aliases: ["bannu", "بنوں"] },
  { canonical: "Gwadar", ur: "گوادر", aliases: ["gwadar", "گوادر"] },
  { canonical: "Attock", ur: "اٹک", aliases: ["attock", "اٹک"] },
  { canonical: "Jhang", ur: "جھنگ", aliases: ["jhang", "جھنگ"] },
  { canonical: "Khuzdar", ur: "خضدار", aliases: ["khuzdar", "خضدار"] },
  { canonical: "Mansehra", ur: "مانسہرہ", aliases: ["mansehra", "مانسہرہ"] },
  { canonical: "Vehari", ur: "وہاڑی", aliases: ["vehari", "وہاڑی"] },
  { canonical: "Khanewal", ur: "خانیوال", aliases: ["khanewal", "خانیوال"] },
  { canonical: "Bhakkar", ur: "بھکر", aliases: ["bhakkar", "بھکر"] },
];

interface CityPhrase {
  tokens: string[];
  city: City;
}

const CITY_PHRASES: CityPhrase[] = (function () {
  const out: CityPhrase[] = [];
  CITIES.forEach(function (c) {
    c.aliases.forEach(function (a) {
      out.push({ tokens: words(foldText(a)).map(stripPunct).filter(nonEmpty), city: c });
    });
  });
  out.sort(function (a, b) {
    return b.tokens.length - a.tokens.length;
  });
  return out;
})();

function findCityMatches(toks: Tok[]): Array<{ start: number; len: number; city: City }> {
  const out: Array<{ start: number; len: number; city: City }> = [];
  let i = 0;
  while (i < toks.length) {
    let hit: CityPhrase | null = null;
    for (let p = 0; p < CITY_PHRASES.length; p++) {
      if (matchAt(toks, i, CITY_PHRASES[p].tokens)) {
        hit = CITY_PHRASES[p];
        break;
      }
    }
    if (hit) {
      out.push({ start: i, len: hit.tokens.length, city: hit.city });
      i += hit.tokens.length;
    } else {
      i += 1;
    }
  }
  return out;
}

/** Display name of a city for the chosen language (unknown cities stay as typed). */
export function cityLabel(lang: Lang, areaHint: string): string {
  if (lang !== "ur") return areaHint;
  const f = areaHint.toLowerCase();
  for (let i = 0; i < CITIES.length; i++) {
    if (CITIES[i].canonical.toLowerCase() === f) return CITIES[i].ur;
  }
  return areaHint;
}

/** Normalise a city typed by a user or Gemini to its canonical English name when known. */
export function canonicalCity(raw: string | undefined | null): string | undefined {
  if (!raw) return undefined;
  const m = findCityMatches(tokenize(raw));
  if (m.length > 0 && m[0].start === 0) return m[0].city.canonical;
  return titleCase(raw.trim());
}

// ─── Stop words ─────────────────────────────────────────────────────────────

function setOf(list: string): { [k: string]: boolean } {
  const o: { [k: string]: boolean } = {};
  words(foldText(list)).forEach(function (w) {
    o[stripPunct(w)] = true;
  });
  return o;
}

/** Function words — a doctor's name can never contain these. */
const HARD_STOP = setOf(
  "a an the is are was were am be been do does did you your yours i me my we our he she it they them his her their this that these those " +
    "what which who whom whose where when why how can could would should will shall may might must please pls plz " +
    "in on at near nearby around from to for of and or with without by as if than then so but not no yes also too very " +
    "ka ki ke kay ky ko se sy say par pe pr mein main mai me ma ek aur ya hai hain hy he ha hun hon hoon tha thi thay the " +
    "kya kia kaun kon kaise kese kaisa kahan kaha kidhar kab kitna kitne kitni " +
    "mujhe mujhay mjhe mjhy mera meri mere hum ham hamain hamein aap ap aapko tum tumhe " +
    "ye yeh wo woh yahan wahan idhar udhar is us un iska iski uska uski unka unki " +
    "nahi nhi na nah to toh tou bhi hi lekin magar agar kyun kyon kyunke kiun " +
    "کا کی کے کو سے پر میں اور یا ہے ہیں تھا تھی تھے کیا کون کہاں کب کتنا مجھے ہمیں آپ تم ایک یہ وہ یہاں وہاں اس ان " +
    "اپنا اپنی اپنے ہوں ہو نہیں نہ اگر لیکن بھی ہی"
);

/** Filler / request words — not part of a name, but not hard grammar either. */
const SOFT_STOP = setOf(
  "find search look looking lookup show tell give get want need needs like know about any some all every best top good great nice " +
    "famous experienced senior expert specialist specialists consultant consultants doctor doctors doc docs dr drs prof professor " +
    "available timing timings time times hour hours schedule appointment appointments contact phone number address location " +
    "located practise practice practices practising practicing sits sit work works working hospital hospitals clinic clinics " +
    "medical center centre institute healthcare health care city area side street road recommend suggest suggestion help " +
    "info information details detail one two three people person someone anyone anything lady male female " +
    "chahiye chahye chaiye chahie dhundo dhoondo dhundna dhoondna dhundh dhoond dhunda batao batayen bataen bataiye batana bata " +
    "dikhao dikhaye dikhayen dikha de do dena dijiye dijye karo kro kar kr karna krna kijiye kijye sakta sakti sakte " +
    "milega milegi milenge mil mila mili milta milti baithta baithte baithti baithtay wala wali wale walay walon " +
    "acha achha accha achay acchay behtareen behtar badhiya sab sary saray sare saare koi kuch kisi kiski kiska " +
    "bohat bohot boht bahut zyada kam abhi ab phir pehle pehla baad lagta lagti lag ho hota hoti hote raha rahi rahe rha rhi rhe " +
    "jata jati jate jaye jaen jana jao ja gya gaya gayi gai gae shehar sheher " +
    "pata pta patah maloom malum idk dunno unknown whatever dont doesnt didnt cant wont isnt arent sure idea matter specialty speciality field fields " +
    "ڈھونڈو ڈھونڈیں بتاؤ بتائیں بتائیے دکھاؤ دکھائیں کریں کرو والا والی والے سب سارے کوئی کچھ بہت زیادہ اب پھر چاہیے چاہئے ڈاکٹر ہسپتال کلینک شہر"
);

/** Filler words that are also common name parts (only allowed right after "Dr"). */
const NAME_LIKE_SOFT = setOf("wali wala wale walay walon kam");

const HONORIFICS = setOf("sahab sahib sahb saab sb sir madam mam maam baji bhai api ji صاحب صاحبہ جی");

const TITLES = setOf("dr doctor doc prof professor daktar ڈاکٹر");

const HOSPITAL_KW = setOf("hospital hospitals clinic clinics institute healthcare centre center complex ہسپتال اسپتال ہاسپٹل کلینک");

const AREA_PREPS = setOf("in at near mein main mai میں");

// ─── Language detection ─────────────────────────────────────────────────────

const ROMAN_MARKERS = setOf(
  "mujhe mujhay mjhe mjhy chahiye chahye chaiye chahie batao batayen bataen bataiye dhundo dhoondo dhundna dhoondna dhundh dhoondh " +
    "dikhao dikhaye kahan kaha kidhar kaun kon kya kia kaise kese nahi nhi pata pta maloom malum hai hain hy hun hoon mein mai ka ki ke " +
    "kay ky ko se sy par pe pr wala wali wale bohat bohot bahut acha achha accha behtareen bachon bachay bacho dil haddi jild aankh ankh " +
    "kaan dant daant gurda pait meda dimagh sab sary saray sare saare koi kuch bhi aur ya abhi mil milega milegi sakta sakti karo kro " +
    "karna krna rha rhi rhe raha rahi rahe lagta shehar sheher mera meri mere hamain hamein aapko tumhe"
);

export function detectLang(text: string): Lang {
  const letters = text.match(new RegExp("[\\u0600-\\u06FF]", "g"));
  if (letters && letters.length >= 2) return "ur";
  const toks = tokenize(text);
  let titleNext = false;
  for (let i = 0; i < toks.length; i++) {
    const n = toks[i].norm;
    if (titleNext) {
      // A word right after "Dr." is a name, never a language marker.
      titleNext = false;
      continue;
    }
    if (TITLES[n]) {
      titleNext = true;
      continue;
    }
    if (ROMAN_MARKERS[n]) return "roman";
  }
  return "en";
}

// ─── "I don't know" detection ───────────────────────────────────────────────

const DONT_KNOW_PHRASES: string[] = [
  "dont know", "do not know", "not sure", "no idea", "idk", "unknown", "any", "all", "anyone", "anything", "whatever",
  "doesnt matter", "does not matter", "show all", "everyone", "any specialty", "no specialty", "dunno",
  "pata nahi", "pata nhi", "pta nahi", "pta nhi", "nahi pata", "nhi pata", "nahi pta", "nhi pta", "patah nahi", "pata nai", "pata ni",
  "maloom nahi", "maloom nhi", "malum nahi", "malum nhi", "nahi maloom", "nhi maloom", "nahi malum",
  "koi bhi", "kuch bhi", "farq nahi", "fark nahi", "farq nhi", "sab", "sary", "saray", "sare", "saare", "sabhi",
  "پتا نہیں", "پتہ نہیں", "نہیں پتا", "نہیں پتہ", "معلوم نہیں", "نہیں معلوم", "کوئی بھی", "کچھ بھی", "فرق نہیں", "سب", "سارے", "تمام",
];

export function isDontKnow(text: string): boolean {
  const toks = tokenize(text);
  const joined = " " + toks.map(function (t) { return t.norm; }).join(" ") + " ";
  for (let i = 0; i < DONT_KNOW_PHRASES.length; i++) {
    const p = " " + words(foldText(DONT_KNOW_PHRASES[i])).map(stripPunct).join(" ") + " ";
    if (joined.indexOf(p) >= 0) return true;
  }
  return false;
}

// ─── Name helpers ───────────────────────────────────────────────────────────

export function titleCase(s: string): string {
  return s
    .split(/\s+/)
    .filter(function (w) { return w.length > 0; })
    .map(function (w) {
      if (hasArabicScript(w)) return w;
      if (w === w.toLowerCase() || w === w.toUpperCase()) {
        // Keep short all-caps initials such as "A." as they are.
        if (w.length <= 2 && w === w.toUpperCase()) return w;
        return w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
      }
      return w;
    })
    .join(" ");
}

/** Strip leading titles/credentials and tidy a doctor name for display. */
export function cleanDoctorName(raw: string | undefined | null): string | undefined {
  if (!raw) return undefined;
  const parts = raw.replace(/[|]/g, " ").split(/\s+/).filter(function (w) { return w.length > 0; });
  while (parts.length > 0) {
    const n = foldText(parts[0]).replace(/[.'\-]/g, "");
    if (TITLES[n] || n === "mr" || n === "mrs" || n === "ms" || n === "miss") parts.shift();
    else break;
  }
  const cleaned = parts
    .map(function (p, i) {
      // Drop a trailing full stop from normal words, keep it on initials ("A.").
      if (p.length > 2 && /\.$/.test(p) && i === parts.length - 1) return p.slice(0, -1);
      return p;
    })
    .join(" ")
    .trim();
  if (cleaned.length === 0) return undefined;
  return titleCase(cleaned);
}

const NAME_VARIANTS: { [k: string]: string } = {
  muhammad: "muhammad", mohammad: "muhammad", mohammed: "muhammad", muhammed: "muhammad", mohamed: "muhammad",
  mohd: "muhammad", muhd: "muhammad", mhd: "muhammad", md: "muhammad", mohamad: "muhammad",
  ahmed: "ahmad", ahmad: "ahmad", ahmet: "ahmad",
  hussain: "hussain", hussein: "hussain", husain: "hussain", hussian: "hussain", husaain: "hussain",
  rehman: "rahman", rahman: "rahman", rehmaan: "rahman", raheman: "rahman",
  mustafa: "mustafa", mustapha: "mustafa", moustafa: "mustafa", mustufa: "mustafa",
  yousuf: "yusuf", yusuf: "yusuf", yousaf: "yusuf", yusaf: "yusuf", youssef: "yusuf",
  syed: "syed", sayed: "syed", sayyed: "syed", sayyid: "syed", saiyed: "syed",
  ibrahim: "ibrahim", ebrahim: "ibrahim", ibraheem: "ibrahim",
  usman: "usman", osman: "usman", uthman: "usman", umar: "umar", omar: "umar",
  shahzad: "shahzad", shehzad: "shahzad", shahzaad: "shahzad",
  naseem: "naseem", nasim: "naseem",
  javed: "javed", javaid: "javed", jawed: "javed", jawaid: "javed", javeed: "javed",
  farrukh: "farrukh", farukh: "farrukh", farookh: "farrukh",
  abdullah: "abdullah", abdulla: "abdullah",
  sara: "sara", sarah: "sara", ayesha: "ayesha", aisha: "ayesha", aysha: "ayesha", ayeshah: "ayesha", aiesha: "ayesha",
  fatima: "fatima", fatimah: "fatima", fatema: "fatima", khadija: "khadija", khadijah: "khadija", khadeeja: "khadija",
  zainab: "zainab", zaynab: "zainab", zeinab: "zainab", zainub: "zainab", hasan: "hasan", hassan: "hasan",
  hina: "hina", heena: "hina", tariq: "tariq", tarik: "tariq", wasim: "waseem", waseem: "waseem",
  rizwan: "rizwan", rizvan: "rizwan", ridwan: "rizwan", faisal: "faisal", faysal: "faisal", khalid: "khalid", khaled: "khalid",
  nadeem: "nadeem", nadim: "nadeem", saeed: "saeed", sayeed: "saeed", shaheen: "shaheen", shahin: "shaheen",
  zahra: "zahra", zehra: "zahra", sana: "sana", amir: "amir", ameer: "amir", amin: "amin", ameen: "amin",
};

const NON_LETTER_RE = new RegExp("[^\\p{L}\\p{M}]", "gu");

export function canonicalNameToken(t: string): string {
  const n = foldText(t).replace(NON_LETTER_RE, "");
  return NAME_VARIANTS[n] ? NAME_VARIANTS[n] : n;
}

function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > 2) return 3;
  const prev: number[] = [];
  for (let j = 0; j <= b.length; j++) prev.push(j);
  for (let i = 1; i <= a.length; i++) {
    let last = prev[0];
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j];
      prev[j] = a.charAt(i - 1) === b.charAt(j - 1) ? last : Math.min(last, prev[j], prev[j - 1]) + 1;
      last = tmp;
    }
  }
  return prev[b.length];
}

/** Do two (already canonical) name tokens refer to the same name part? */
export function tokensSimilar(a: string, b: string): boolean {
  if (a === b) return true;
  const len = Math.min(a.length, b.length);
  if (len < 5) return false;
  const limit = len >= 9 ? 2 : 1;
  return editDistance(a, b) <= limit;
}

/**
 * Other common spellings of a name ("Atif Javaid" -> also "Atif Javed"), so a web
 * search is not limited to the spelling the user happened to type.
 * Returns the original first; at most `max` spellings in total.
 */
export function nameSpellings(name: string, max: number): string[] {
  const words = name.split(/\s+/).filter(function (w) { return w.length > 0; });
  const out: string[] = [words.join(" ")];
  words.forEach(function (w, idx) {
    const canon = NAME_VARIANTS[w.toLowerCase()];
    if (!canon) return;
    Object.keys(NAME_VARIANTS).forEach(function (k) {
      if (NAME_VARIANTS[k] !== canon || k === w.toLowerCase()) return;
      if (k === "md" || k === "mhd" || k === "mohd" || k === "muhd") return;
      const copy = words.slice();
      copy[idx] = k.charAt(0).toUpperCase() + k.slice(1);
      const v = copy.join(" ");
      if (out.indexOf(v) < 0 && out.length < max) out.push(v);
    });
  });
  return out;
}

/** Canonical, comparable name tokens — titles, initials and a lone "muhammad" removed. */
export function nameCore(name: string): string[] {
  const out: string[] = [];
  tokenize(name).forEach(function (t) {
    if (TITLES[t.norm]) return;
    if (t.norm.length <= 1) return; // initials
    out.push(canonicalNameToken(t.raw));
  });
  // "Muhammad" is an optional prefix people drop or add freely.
  const withoutM = out.filter(function (t) { return t !== "muhammad"; });
  return withoutM.length > 0 ? withoutM : out;
}

export type NameMatch = "exact" | "close" | "none";

/**
 * Compare the name the user asked for with a name found on the web.
 *   exact — same name parts (spelling variants allowed)
 *   close — one name contains the other (≥2 parts matched), or a single-word
 *           query that appears inside a longer name
 *   none  — anything else (e.g. only a shared surname)
 */
export function compareNames(queryName: string, entryName: string): NameMatch {
  const q = nameCore(queryName);
  const e = nameCore(entryName);
  if (q.length === 0 || e.length === 0) return "none";
  const used: boolean[] = e.map(function () { return false; });
  let matched = 0;
  q.forEach(function (qt) {
    for (let i = 0; i < e.length; i++) {
      if (!used[i] && tokensSimilar(qt, e[i])) {
        used[i] = true;
        matched++;
        return;
      }
    }
  });
  if (matched === q.length && matched === e.length) return "exact";
  if (q.length === 1) {
    return matched === 1 ? "close" : "none";
  }
  const smaller = Math.min(q.length, e.length);
  if (smaller >= 2 && matched === smaller) return "close";
  return "none";
}

// ─── Message parsing ────────────────────────────────────────────────────────

export interface ParsedMessage {
  doctorName?: string;
  /** True when the "name" is only leftover words (no Dr/Doctor title in front). */
  nameIsGuess: boolean;
  /** Canonical specialty (e.g. "Cardiology"), when recognised. */
  department?: string;
  hospitalName?: string;
  /** City / area. */
  areaHint?: string;
  /** True when areaHint is not a known city (taken from "in <word>"). */
  areaIsGuess: boolean;
  dontKnow: boolean;
  lang: Lang;
  /** The name is in Urdu script — web pages are English, so Gemini should transliterate. */
  needsTranslit: boolean;
  tokenCount: number;
  hasTitle: boolean;
}

function isInitialToken(t: Tok): boolean {
  return t.norm.length === 1;
}

/**
 * Understand one user message about finding a doctor. Never throws, never
 * calls the network. Fields it cannot find are simply left undefined.
 */
export function parseDoctorMessage(text: string): ParsedMessage {
  const toks = tokenize(text);
  const n = toks.length;
  const used: boolean[] = [];
  for (let i = 0; i < n; i++) used.push(false);

  const result: ParsedMessage = {
    nameIsGuess: false,
    areaIsGuess: false,
    dontKnow: isDontKnow(text),
    lang: detectLang(text),
    needsTranslit: false,
    tokenCount: n,
    hasTitle: false,
  };

  // 1) City (dictionary).
  const cityHits = findCityMatches(toks);
  const cityMask: boolean[] = used.slice();
  cityHits.forEach(function (c) {
    for (let k = 0; k < c.len; k++) cityMask[c.start + k] = true;
  });
  if (cityHits.length > 0) {
    result.areaHint = cityHits[0].city.canonical;
    for (let k = 0; k < cityHits[0].len; k++) used[cityHits[0].start + k] = true;
  }

  // 2) Specialty (all everyday words allowed — this is what the user typed).
  const specHits = findSpecialtyMatches(toks, false);
  const specMask: boolean[] = used.slice();
  specHits.forEach(function (s) {
    for (let k = 0; k < s.len; k++) specMask[s.start + k] = true;
  });
  const bestSpec = bestSpecMatch(specHits);
  if (bestSpec) {
    const b = bestSpec as SpecMatch;
    result.department = b.spec.canonical;
    for (let k = 0; k < b.len; k++) used[b.start + k] = true;
  }

  // Tokens that may never be part of a name.
  function blocked(i: number): boolean {
    return cityMask[i] || specMask[i];
  }

  // 3) Hospital: "<up to 4 words> Hospital".
  for (let i = 0; i < n; i++) {
    if (!HOSPITAL_KW[toks[i].norm] || used[i]) continue;
    const start: number[] = [];
    let j = i - 1;
    while (j >= 0 && start.length < 4) {
      const t = toks[j];
      if (used[j] || blocked(j) || HARD_STOP[t.norm] || TITLES[t.norm] || HOSPITAL_KW[t.norm] || HONORIFICS[t.norm]) break;
      if (SOFT_STOP[t.norm] && t.norm !== "medical") break;
      start.unshift(j);
      j--;
    }
    if (start.length === 0) continue;
    const parts: string[] = [];
    start.forEach(function (idx) { parts.push(toks[idx].raw.replace(/\.$/, "")); used[idx] = true; });
    parts.push(toks[i].raw.replace(/\.$/, ""));
    used[i] = true;
    result.hospitalName = titleCase(parts.join(" "));
    break;
  }

  // 4) Name introduced by a title ("Dr", "Doctor", "Prof", "ڈاکٹر").
  for (let i = 0; i < n && !result.doctorName; i++) {
    if (!TITLES[toks[i].norm] || used[i]) continue;
    let j = i;
    while (j < n && TITLES[toks[j].norm]) { used[j] = true; j++; }
    const nameToks: Tok[] = [];
    let idx = j;
    while (idx < n && nameToks.length < 5) {
      const t = toks[idx];
      if (used[idx] || blocked(idx) || HOSPITAL_KW[t.norm]) break;
      if (HARD_STOP[t.norm]) break;
      if (HONORIFICS[t.norm]) { if (nameToks.length === 0) { idx++; continue; } break; }
      if (nameToks.length > 0 && SOFT_STOP[t.norm]) break;
      // Right after the title only a few filler words may still be part of a name ("Dr. Wali Khan").
      if (nameToks.length === 0 && SOFT_STOP[t.norm] && !NAME_LIKE_SOFT[t.norm]) break;
      if (isInitialToken(t) && nameToks.length === 0) break;
      nameToks.push(t);
      idx++;
    }
    if (nameToks.length > 0) {
      const raw = nameToks.map(function (t, k) {
        const w = t.raw;
        return k === nameToks.length - 1 && w.length > 2 ? w.replace(/\.$/, "") : w;
      }).join(" ");
      result.doctorName = cleanDoctorName(raw);
      result.hasTitle = true;
      for (let k = i; k < idx; k++) used[k] = true;
    }
  }

  // 5) Area guess: "in/at/near/mein <word(s)>" when no known city was found.
  if (!result.areaHint) {
    for (let i = 0; i < n - 1; i++) {
      if (!AREA_PREPS[toks[i].norm]) continue;
      const parts: Tok[] = [];
      let j = i + 1;
      while (j < n && parts.length < 3) {
        const t = toks[j];
        if (used[j] || blocked(j) || HARD_STOP[t.norm] || SOFT_STOP[t.norm] || TITLES[t.norm] || HOSPITAL_KW[t.norm] || HONORIFICS[t.norm]) break;
        parts.push(t);
        j++;
      }
      if (parts.length > 0) {
        result.areaHint = titleCase(parts.map(function (t) { return t.raw.replace(/\.$/, ""); }).join(" "));
        result.areaIsGuess = true;
        for (let k = 0; k < parts.length; k++) used[i + 1 + k] = true;
        used[i] = true;
        break;
      }
    }
  }

  // 5b) City word written without "in" and not in the dictionary is handled by
  //     the conversation layer (it knows when a city was just asked for).

  // 6) Leftover words → probably a name (only when no title-led name exists).
  const leftIdx: number[] = [];
  for (let i = 0; i < n; i++) {
    const t = toks[i];
    if (used[i] || blocked(i)) continue;
    if (HARD_STOP[t.norm] || SOFT_STOP[t.norm] || TITLES[t.norm] || HONORIFICS[t.norm] || HOSPITAL_KW[t.norm]) continue;
    leftIdx.push(i);
  }
  if (!result.doctorName && leftIdx.length >= 1 && leftIdx.length <= 4) {
    // Only accept one contiguous run of words (a "name"), not scattered words.
    let contiguous = true;
    for (let k = 1; k < leftIdx.length; k++) {
      if (leftIdx[k] !== leftIdx[k - 1] + 1) contiguous = false;
    }
    if (contiguous) {
      const raw = leftIdx.map(function (ix, k) {
        const w = toks[ix].raw;
        return k === leftIdx.length - 1 && w.length > 2 ? w.replace(/\.$/, "") : w;
      }).join(" ");
      result.doctorName = cleanDoctorName(raw);
      result.nameIsGuess = true;
    }
  }

  if (result.doctorName && hasArabicScript(result.doctorName)) result.needsTranslit = true;
  if (result.areaHint && hasArabicScript(result.areaHint) && !result.areaIsGuess) result.needsTranslit = true;
  return result;
}

// ─── Localised messages ─────────────────────────────────────────────────────

export function deptLabel(lang: Lang, department: string | undefined): string {
  if (!department) return "";
  const s = specialtyByCanonical(department);
  if (!s) return department;
  if (lang === "roman") return s.roman;
  if (lang === "ur") return s.ur;
  return s.plural;
}

export interface Messages {
  askCityForName(name: string): string;
  askCityForDept(dept: string | undefined): string;
  askCityGeneric(): string;
  askSpecialty(name: string, city: string): string;
  askWhat(city: string | undefined): string;
  headerExact(count: number, shown: number, name: string, city: string, dept?: string): string;
  headerBrowse(dept: string | undefined, hospital: string | undefined, city: string): string;
  headerClose(): string;
  headerOtherSpecialty(): string;
  noneName(name: string, city: string): string;
  noneBrowse(dept: string | undefined, city: string): string;
  tipNarrow(): string;
  degradedNote(): string;
  carriedCity(city: string): string;
  quota(): string;
  failed(): string;
  unavailable(): string;
  specialtyMissing(): string;
  hospitalMissing(): string;
  timingsMissing(): string;
  moreThanShown(total: number, shown: number): string;
}

const EXAMPLE_CITIES_EN = "(for example: Karachi, Lahore, Islamabad)";

const MSG_EN: Messages = {
  askCityForName: function (name) { return "Which city is Dr. " + name + " in? " + EXAMPLE_CITIES_EN; },
  askCityForDept: function (dept) {
    return "Which city should I look for " + (dept ? deptLabel("en", dept) : "doctors") + " in? " + EXAMPLE_CITIES_EN;
  },
  askCityGeneric: function () { return "Which city should I search in? " + EXAMPLE_CITIES_EN; },
  askSpecialty: function (name, city) {
    return "What kind of doctor is Dr. " + name + "? Tell me the field, for example: heart, children, bones, skin, eyes, women. " +
      "You can also give the hospital name. If you don't know, reply \"don't know\" and I will show all doctors with this name in " + city + ".";
  },
  askWhat: function (city) {
    return "Which doctor or specialty are you looking for" + (city ? " in " + city : "") + "? " +
      "You can type a doctor's name, or a field such as \"heart doctor\", \"children's doctor\" or \"bone doctor\".";
  },
  headerExact: function (count, shown, name, city, dept) {
    const d = dept ? " " + dept.toLowerCase() : "";
    if (count === 1) return "I found 1" + d + " doctor named " + name + " in " + city + ":";
    if (shown < count) return "I found " + count + d + " listings for doctors named " + name + " in " + city + ". Showing the first " + shown + ":";
    return "I found " + count + d + " listings for doctors named " + name + " in " + city + ":";
  },
  headerBrowse: function (dept, hospital, city) {
    const what = dept ? deptLabel("en", dept) : "doctors";
    return "Here are " + what + " I found" + (hospital ? " at " + hospital : "") + " in " + city + ":";
  },
  headerClose: function () { return "Close matches (the name is not exactly the same):"; },
  headerOtherSpecialty: function () { return "Same name in other specialties:"; },
  noneName: function (name, city) {
    return "I could not find a doctor named " + name + " in " + city + ". Please check the spelling, or add the hospital name or specialty.";
  },
  noneBrowse: function (dept, city) {
    return "I could not find " + (dept ? deptLabel("en", dept) : "doctors") + " in " + city + ". Try a nearby city or a different specialty.";
  },
  tipNarrow: function () { return "Tip: add the hospital name or specialty to narrow the list."; },
  degradedNote: function () { return "Note: AI formatting was not available, so these details are shown in basic form and may be incomplete."; },
  carriedCity: function (city) { return "(Showing results for " + city + ". Type another city name to change it.)"; },
  quota: function () { return "Our AI search quota for today has been reached — please try again later."; },
  failed: function () { return "Doctor search is not working right now. Please try again in a moment."; },
  unavailable: function () { return "Doctor lookup is not available right now. Please search manually or ask hospital reception directly."; },
  specialtyMissing: function () { return "Specialty not available"; },
  hospitalMissing: function () { return "Hospital not available"; },
  timingsMissing: function () { return "Timings not available"; },
  moreThanShown: function (total, shown) { return "Showing " + shown + " of " + total + "."; },
};

const EXAMPLE_CITIES_RO = "(jaise: Karachi, Lahore, Islamabad)";

const MSG_RO: Messages = {
  askCityForName: function (name) { return "Dr. " + name + " kis shehar mein hain? " + EXAMPLE_CITIES_RO; },
  askCityForDept: function (dept) {
    return "Aap " + (dept ? deptLabel("roman", dept) : "doctor") + " kis shehar mein dhoondna chahte hain? " + EXAMPLE_CITIES_RO;
  },
  askCityGeneric: function () { return "Kis shehar mein dhoondna hai? " + EXAMPLE_CITIES_RO; },
  askSpecialty: function (name, city) {
    return "Dr. " + name + " kis field ke doctor hain? Field bata dein, jaise: dil, bachon, haddi, jild, aankh, khawateen. " +
      "Hospital ka naam bhi bata sakte hain. Agar nahi pata to \"pata nahi\" likh dein, " + city + " mein is naam ke sab doctors dikha diye jayenge.";
  },
  askWhat: function (city) {
    return "Aap kaunsa doctor ya kis field ka doctor dhoondna chahte hain" + (city ? " (" + city + " mein)" : "") + "? " +
      "Doctor ka naam likhein, ya jaise \"dil ka doctor\", \"bachon ka doctor\", \"haddi ka doctor\".";
  },
  headerExact: function (count, shown, name, city, dept) {
    const d = dept ? " " + dept : "";
    if (count === 1) return city + " mein " + name + " naam ke 1 doctor mile" + (d ? " (" + d + ")" : "") + ":";
    if (shown < count) return city + " mein " + name + " naam ke " + count + " doctors ki listing mili" + (d ? " (" + d + ")" : "") + ". Pehle " + shown + " yeh hain:";
    return city + " mein " + name + " naam ke " + count + " doctors ki listing mili" + (d ? " (" + d + ")" : "") + ":";
  },
  headerBrowse: function (dept, hospital, city) {
    const what = dept ? deptLabel("roman", dept) : "doctors";
    return city + " mein" + (hospital ? " (" + hospital + ")" : "") + " " + what + " yeh mile:";
  },
  headerClose: function () { return "Milte-julte naam (naam bilkul same nahi):"; },
  headerOtherSpecialty: function () { return "Isi naam ke doctors doosri fields mein:"; },
  noneName: function (name, city) {
    return city + " mein " + name + " naam ka koi doctor nahi mila. Spelling check kar lein, ya hospital ka naam ya field bata dein.";
  },
  noneBrowse: function (dept, city) {
    return city + " mein " + (dept ? deptLabel("roman", dept) : "doctors") + " nahi mile. Kisi qareebi shehar ya doosri field ke saath try karein.";
  },
  tipNarrow: function () { return "Tip: hospital ka naam ya field bata dein taake list chhoti ho jaye."; },
  degradedNote: function () { return "Note: AI abhi istemal nahi ho saka, is liye maloomat basic shakal mein hain aur adhoori ho sakti hain."; },
  carriedCity: function (city) { return "(" + city + " ke natije dikhaye ja rahe hain. Shehar badalna ho to naya shehar likh dein.)"; },
  quota: function () { return "Aaj ke liye hamari AI search ki limit khatam ho gayi hai — baraye meharbani baad mein dobara try karein."; },
  failed: function () { return "Doctor search abhi kaam nahi kar raha. Thori der baad dobara try karein."; },
  unavailable: function () { return "Doctor lookup abhi available nahi hai. Baraye meharbani khud search karein ya hospital reception se pooch lein."; },
  specialtyMissing: function () { return "Field maloom nahi"; },
  hospitalMissing: function () { return "Hospital maloom nahi"; },
  timingsMissing: function () { return "Timings maloom nahi"; },
  moreThanShown: function (total, shown) { return total + " mein se " + shown + " dikhaye ja rahe hain."; },
};

const EXAMPLE_CITIES_UR = "(مثلاً: کراچی، لاہور، اسلام آباد)";

const MSG_UR: Messages = {
  askCityForName: function (name) { return "ڈاکٹر " + name + " کس شہر میں ہیں؟ " + EXAMPLE_CITIES_UR; },
  askCityForDept: function (dept) {
    return "آپ " + (dept ? deptLabel("ur", dept) : "ڈاکٹر") + " کس شہر میں ڈھونڈنا چاہتے ہیں؟ " + EXAMPLE_CITIES_UR;
  },
  askCityGeneric: function () { return "کس شہر میں ڈھونڈنا ہے؟ " + EXAMPLE_CITIES_UR; },
  askSpecialty: function (name, city) {
    return "ڈاکٹر " + name + " کس شعبے کے ڈاکٹر ہیں؟ شعبہ بتا دیں، مثلاً: دل، بچوں، ہڈی، جلد، آنکھ، خواتین۔ " +
      "ہسپتال کا نام بھی بتا سکتے ہیں۔ اگر معلوم نہیں تو \"معلوم نہیں\" لکھ دیں، " + city + " میں اس نام کے تمام ڈاکٹر دکھا دیے جائیں گے۔";
  },
  askWhat: function (city) {
    return "آپ کون سا ڈاکٹر یا کس شعبے کا ڈاکٹر ڈھونڈنا چاہتے ہیں" + (city ? " (" + city + " میں)" : "") + "؟ " +
      "ڈاکٹر کا نام لکھیں، یا مثلاً \"دل کا ڈاکٹر\"، \"بچوں کا ڈاکٹر\"۔";
  },
  headerExact: function (count, shown, name, city, dept) {
    const d = dept ? " (" + dept + ")" : "";
    if (count === 1) return city + " میں " + name + " نام کے 1 ڈاکٹر ملے" + d + ":";
    if (shown < count) return city + " میں " + name + " نام کے " + count + " ڈاکٹروں کی لسٹنگ ملی" + d + "۔ پہلے " + shown + " یہ ہیں:";
    return city + " میں " + name + " نام کے " + count + " ڈاکٹروں کی لسٹنگ ملی" + d + ":";
  },
  headerBrowse: function (dept, hospital, city) {
    const what = dept ? deptLabel("ur", dept) : "ڈاکٹر";
    return city + " میں" + (hospital ? " (" + hospital + ")" : "") + " \"" + what + "\" کے لیے یہ ڈاکٹر ملے:";
  },
  headerClose: function () { return "ملتے جلتے نام (نام بالکل ایک جیسا نہیں):"; },
  headerOtherSpecialty: function () { return "اسی نام کے ڈاکٹر دوسرے شعبوں میں:"; },
  noneName: function (name, city) {
    return city + " میں " + name + " نام کا کوئی ڈاکٹر نہیں ملا۔ ہجے چیک کر لیں، یا ہسپتال کا نام یا شعبہ بتا دیں۔";
  },
  noneBrowse: function (dept, city) {
    return city + " میں \"" + (dept ? deptLabel("ur", dept) : "ڈاکٹر") + "\" کے لیے کوئی ڈاکٹر نہیں ملا۔ کسی قریبی شہر یا دوسرے شعبے کے ساتھ کوشش کریں۔";
  },
  tipNarrow: function () { return "مشورہ: فہرست چھوٹی کرنے کے لیے ہسپتال کا نام یا شعبہ بتا دیں۔"; },
  degradedNote: function () { return "نوٹ: اے آئی اس وقت دستیاب نہیں تھا، اس لیے معلومات بنیادی شکل میں ہیں اور نامکمل ہو سکتی ہیں۔"; },
  carriedCity: function (city) { return "(" + city + " کے نتائج دکھائے جا رہے ہیں۔ شہر بدلنا ہو تو نیا شہر لکھ دیں۔)"; },
  quota: function () { return "آج کے لیے ہماری اے آئی سرچ کی حد ختم ہو گئی ہے — براہ کرم بعد میں دوبارہ کوشش کریں۔"; },
  failed: function () { return "ڈاکٹر سرچ ابھی کام نہیں کر رہی۔ تھوڑی دیر بعد دوبارہ کوشش کریں۔"; },
  unavailable: function () { return "ڈاکٹر سرچ ابھی دستیاب نہیں۔ براہ کرم خود تلاش کریں یا ہسپتال کے استقبالیہ سے پوچھ لیں۔"; },
  specialtyMissing: function () { return "شعبہ معلوم نہیں"; },
  hospitalMissing: function () { return "ہسپتال معلوم نہیں"; },
  timingsMissing: function () { return "اوقات معلوم نہیں"; },
  moreThanShown: function (total, shown) { return "کل " + total + " میں سے " + shown + " دکھائے جا رہے ہیں۔"; },
};

export function messages(lang: Lang): Messages {
  if (lang === "roman") return MSG_RO;
  if (lang === "ur") return MSG_UR;
  return MSG_EN;
}
