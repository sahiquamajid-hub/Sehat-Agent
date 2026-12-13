/**
 * ─────────────────────────────────────────────────────────────────────────────
 * doctorLookup.ts — Doctor-Lookup agent (Track B): live web search for doctors.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * Pipeline for one search:
 *   1. Serper.dev (Google) — two parallel queries, hard timeout.
 *   2. Turn snippets into structured entries:
 *        a) Gemini (ONE call, with timeout + cooldown after 429/503), then every
 *           entry is VERIFIED against the snippet it cites (anti-hallucination);
 *        b) if Gemini is unavailable/failed → a deterministic local parser.
 *   3. Compare names (exact / close), filter by specialty, format the answer in
 *      the user's language (English / Roman Urdu / Urdu).
 *
 * Gemini is a bonus, never a requirement: with no key, no quota or a 503 the
 * agent still answers from the web snippets.
 *
 * Public exports used elsewhere in the project (kept stable):
 *   lookupDoctors, extractDoctorQueryFields, QUOTA_EXHAUSTED_MESSAGE,
 *   isQuotaExhaustedError, DoctorLookupParams, DoctorLookupResult
 */

import { GoogleGenAI } from "@google/genai";
import { logger } from "@/lib/logger";
import {
  Lang,
  NameMatch,
  canonicalCity,
  canonicalDepartment,
  canonicalNameToken,
  cityLabel,
  cleanDoctorName,
  compareNames,
  deptLabel,
  detectLang,
  findAllFormalSpecialties,
  findSpecialty,
  messages,
  nameCore,
  nameSpellings,
  parseDoctorMessage,
  specialtyByCanonical,
  titleCase,
  tokenize,
  tokensSimilar,
} from "./doctorLookupText";

// ─── Public types ───────────────────────────────────────────────────────────

export interface DoctorLookupParams {
  /** Specialty, e.g. "Cardiology". Optional — a name-only search has none. */
  department?: string;
  /** Optional — narrows results to one hospital. */
  hospitalName?: string;
  /** Optional — a specific doctor's name (without "Dr."). */
  doctorName?: string;
  /** City or area. */
  areaHint: string;
  /** The user does not know the specialty — show every doctor with this name. */
  anySpecialty?: boolean;
  /** Language of the user's message (replies are written in it). */
  lang?: Lang;
  /** The city was taken from an earlier message — say so in the answer. */
  cityCarried?: boolean;
}

export interface DoctorLookupResult {
  found: boolean;
  summary_text: string;
  disclaimer: string;
  source: "serper_web_search" | "unavailable";
  /** Name searches: how many exact-name listings were found. */
  exact_match_count?: number;
  /** True when Gemini was not used and the local parser produced the list. */
  degraded?: boolean;
}

const DISCLAIMERS: { [k: string]: string } = {
  en:
    "This information comes from a live web search and may be out of date. " +
    "Please confirm timings directly with the hospital before visiting.",
  roman:
    "Yeh maloomat live web search se hain aur purani ho sakti hain. " +
    "Jane se pehle hospital se timings zaroor confirm kar lein.",
  ur:
    "یہ معلومات لائیو ویب سرچ سے ہیں اور پرانی ہو سکتی ہیں۔ " +
    "جانے سے پہلے ہسپتال سے اوقات ضرور تصدیق کر لیں۔",
};

function disclaimerFor(lang: Lang): string {
  return DISCLAIMERS[lang] || DISCLAIMERS.en;
}

/**
 * Honest quota-exhaustion message (English). Kept identical across
 * doctorLookup and fallbackAssistant so it reads as one system message.
 */
export const QUOTA_EXHAUSTED_MESSAGE =
  "Our AI search quota for today has been reached — please try again later.";

/** True when an error is a Gemini quota exhaustion (HTTP 429 / RESOURCE_EXHAUSTED). */
export function isQuotaExhaustedError(error: unknown): boolean {
  const msg = (error instanceof Error ? error.message : String(error)).toLowerCase();
  return msg.indexOf("429") >= 0 || msg.indexOf("resource_exhausted") >= 0 || msg.indexOf("quota") >= 0;
}

const DEBUG = process.env.DOCTOR_LOOKUP_DEBUG === "1";

// ─── Gemini (lazy client, timeout, cooldown) ────────────────────────────────

const GEMINI_MODEL = process.env.GEMINI_DOCTOR_MODEL || "gemini-3.6-flash";
const GEMINI_EXTRACT_TIMEOUT_MS = 9000;
const GEMINI_ENTRIES_TIMEOUT_MS = 16000;
const SERPER_TIMEOUT_MS = 8000;
const ENRICH_TIMEOUT_MS = 6000;

export type GeminiFailKind = "quota" | "transient" | "unavailable";
type GeminiOutcome = { ok: true; text: string } | { ok: false; kind: GeminiFailKind };

let _gemini: GoogleGenAI | null = null;
let _geminiKey = "";

function getGeminiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return null;
  if (_gemini && _geminiKey === apiKey) return _gemini;
  _gemini = new GoogleGenAI({ apiKey: apiKey });
  _geminiKey = apiKey;
  return _gemini;
}

/** After a failure we stop calling Gemini for a while: saves time and quota. */
let blockedUntil = 0;
let blockedKind: "quota" | "transient" | null = null;

/** Why Gemini is currently skipped ("quota" | "transient"), or null when usable. */
export function geminiBlockReason(): "quota" | "transient" | null {
  if (blockedKind && Date.now() < blockedUntil) return blockedKind;
  return null;
}

/** Test helper: forget any cooldown. */
export function resetGeminiCooldown(): void {
  blockedUntil = 0;
  blockedKind = null;
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>(function (resolve, reject) {
    const timer = setTimeout(function () {
      reject(new Error("gemini_timeout"));
    }, ms);
    p.then(
      function (v) {
        clearTimeout(timer);
        resolve(v);
      },
      function (e) {
        clearTimeout(timer);
        reject(e);
      }
    );
  });
}

async function callGemini(prompt: string, timeoutMs: number): Promise<GeminiOutcome> {
  const client = getGeminiClient();
  if (!client) return { ok: false, kind: "unavailable" };
  const blocked = geminiBlockReason();
  if (blocked) return { ok: false, kind: blocked };
  try {
    const pending = client.models.generateContent({
      model: GEMINI_MODEL,
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      config: { temperature: 0.1, maxOutputTokens: 3000 },
    });
    pending.catch(function () {
      /* a late rejection after our timeout must not crash the process */
    });
    const completion = await withTimeout(pending, timeoutMs);
    const text = (completion.text || "").trim();
    if (text.length === 0) return { ok: false, kind: "transient" };
    return { ok: true, text: text };
  } catch (error) {
    const quota = isQuotaExhaustedError(error);
    blockedKind = quota ? "quota" : "transient";
    blockedUntil = Date.now() + (quota ? 5 * 60 * 1000 : 20 * 1000);
    logger.warn("[DoctorLookup] Gemini call failed", {
      kind: blockedKind,
      error: error instanceof Error ? error.message : String(error),
    });
    return { ok: false, kind: blockedKind };
  }
}

/** Pull the first {...} object out of a model reply (tolerates fences/prose). */
function parseJsonObject(reply: string): Record<string, unknown> | null {
  const start = reply.indexOf("{");
  const end = reply.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  const candidate = reply.slice(start, end + 1);
  try {
    const v = JSON.parse(candidate);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch (e) {
    const repaired = candidate
      .replace(/([{,]\s*)'([^']*?)'(\s*:)/g, '$1"$2"$3')
      .replace(/(:\s*)'([^']*?)'/g, '$1"$2"')
      .replace(/([{,]\s*)([A-Za-z_][A-Za-z0-9_]*)(\s*:)/g, '$1"$2"$3')
      .replace(/:\s*True\b/g, ": true")
      .replace(/:\s*False\b/g, ": false")
      .replace(/:\s*None\b/g, ": null")
      .replace(/,(\s*[}\]])/g, "$1");
    try {
      const v2 = JSON.parse(repaired);
      return v2 && typeof v2 === "object" && !Array.isArray(v2) ? (v2 as Record<string, unknown>) : null;
    } catch (e2) {
      return null;
    }
  }
}

/** Parse a JSON array reply; if truncated/invalid, salvage the objects that are complete. */
function parseJsonArray(reply: string): unknown[] | null {
  const start = reply.indexOf("[");
  const end = reply.lastIndexOf("]");
  if (start >= 0 && end > start) {
    try {
      const v = JSON.parse(reply.slice(start, end + 1));
      if (Array.isArray(v)) return v;
    } catch (e) {
      /* fall through to salvage */
    }
  }
  const out: unknown[] = [];
  const re = /\{[^{}]*\}/g;
  let m: RegExpExecArray | null = re.exec(reply);
  while (m !== null) {
    try {
      out.push(JSON.parse(m[0]));
    } catch (e) {
      /* skip broken object */
    }
    m = re.exec(reply);
  }
  return out.length > 0 || reply.indexOf("[]") >= 0 ? out : null;
}

function asStr(v: unknown): string | undefined {
  return typeof v === "string" && v.trim().length > 0 && v.trim().toLowerCase() !== "null" ? v.trim() : undefined;
}

// ─── Gemini: understand the user's message ──────────────────────────────────

export interface GeminiFields {
  doctorName?: string;
  department?: string;
  hospitalName?: string;
  areaHint?: string;
  dontKnow: boolean;
}

const EXTRACT_PROMPT =
  "You help a Pakistani healthcare app understand what a user wants. The user may write in English, Roman Urdu " +
  "(Urdu written in English letters), Urdu script, or a mix, and may make spelling mistakes.\n" +
  "Read the user's message and return ONLY a JSON object with these keys:\n" +
  '"doctorName": the doctor\'s personal name without any title, written in English letters (transliterate it if the user typed Urdu script), or null\n' +
  '"department": the medical specialty the user wants, in English (understand everyday words such as [heart], [bachon ka doctor], [haddi ka doctor]), or null\n' +
  '"hospitalName": a hospital or clinic name if given, or null\n' +
  '"areaHint": the Pakistani city or area, in English spelling, or null\n' +
  '"dontKnow": true only if the user says they do not know or that any/all will do, otherwise false\n' +
  "Use null for anything not stated. Never guess or invent a value. No text outside the JSON.\n\n" +
  "User message: ";

/** Ask Gemini to understand a message the local parser could not fully read. */
export async function geminiExtractFields(
  text: string
): Promise<{ ok: true; fields: GeminiFields } | { ok: false; kind: GeminiFailKind }> {
  const out = await callGemini(EXTRACT_PROMPT + text, GEMINI_EXTRACT_TIMEOUT_MS);
  if (!out.ok) return { ok: false, kind: out.kind };
  const parsed = parseJsonObject(out.text);
  if (!parsed) return { ok: false, kind: "transient" };
  return {
    ok: true,
    fields: {
      doctorName: cleanDoctorName(asStr(parsed.doctorName)),
      department: asStr(parsed.department),
      hospitalName: asStr(parsed.hospitalName),
      areaHint: canonicalCity(asStr(parsed.areaHint)),
      dontKnow: parsed.dontKnow === true,
    },
  };
}

// ─── Backwards-compatible extractor (older callers) ─────────────────────────

/** Structured fields pulled out of a free-text doctor-search message. */
export interface DoctorQueryExtraction {
  doctorName?: string;
  department?: string;
  hospitalName?: string;
  areaHint?: string;
  needsClarification: boolean;
  clarifyingQuestion?: string;
}

/**
 * Kept for older callers. The orchestrator now uses doctorConversation.ts, but
 * this still works: local parse first, Gemini only when something is missing.
 */
export async function extractDoctorQueryFields(
  text: string,
  recentHistory: { role: string; content: string }[]
): Promise<DoctorQueryExtraction> {
  void recentHistory;
  const lang = detectLang(text);
  const msg = messages(lang);
  const p = parseDoctorMessage(text);
  const out: DoctorQueryExtraction = {
    doctorName: p.doctorName,
    department: p.department,
    hospitalName: p.hospitalName,
    areaHint: p.areaHint,
    needsClarification: false,
  };
  if ((!out.areaHint || (!out.doctorName && !out.department)) && p.tokenCount > 0) {
    const g = await geminiExtractFields(text);
    if (g.ok) {
      out.doctorName = out.doctorName || g.fields.doctorName;
      out.department = out.department || canonicalDepartment(g.fields.department) || g.fields.department;
      out.hospitalName = out.hospitalName || g.fields.hospitalName;
      out.areaHint = out.areaHint || g.fields.areaHint;
    } else if (g.kind === "quota") {
      return { needsClarification: true, clarifyingQuestion: msg.quota() };
    }
  }
  if (!out.areaHint) {
    out.needsClarification = true;
    out.clarifyingQuestion = out.doctorName
      ? msg.askCityForName(out.doctorName)
      : out.department
      ? msg.askCityForDept(out.department)
      : msg.askWhat(undefined);
  } else if (!out.doctorName && !out.department) {
    out.needsClarification = true;
    out.clarifyingQuestion = msg.askWhat(out.areaHint);
  } else if (out.doctorName && !out.department && !out.hospitalName) {
    out.needsClarification = true;
    out.clarifyingQuestion = msg.askSpecialty(out.doctorName, out.areaHint);
  }
  return out;
}

// ─── Serper (Google search) ─────────────────────────────────────────────────

interface SerperItem {
  title: string;
  snippet: string;
  link: string;
}

async function serperSearchOnce(query: string, apiKey: string, timeoutMs: number): Promise<SerperItem[]> {
  const controller = new AbortController();
  const timer = setTimeout(function () {
    controller.abort();
  }, timeoutMs);
  try {
    const res = await fetch("https://google.serper.dev/search", {
      method: "POST",
      headers: { "X-API-KEY": apiKey, "Content-Type": "application/json" },
      body: JSON.stringify({ q: query, gl: "pk", hl: "en" }),
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error("serper_http_" + res.status);
    }
    const data = (await res.json()) as { organic?: Array<{ title?: string; snippet?: string; link?: string }> };
    return (data.organic || []).map(function (o) {
      return { title: o.title || "", snippet: o.snippet || "", link: o.link || "" };
    });
  } finally {
    clearTimeout(timer);
  }
}

/** One automatic retry: Serper occasionally times out or rate-limits a burst of requests. */
async function serperSearch(query: string, apiKey: string, timeoutMs: number): Promise<SerperItem[]> {
  try {
    return await serperSearchOnce(query, apiKey, timeoutMs);
  } catch (first) {
    const msg = first instanceof Error ? first.message : String(first);
    const retryable = msg.indexOf("serper_http_4") < 0 || msg.indexOf("serper_http_429") >= 0;
    if (!retryable) throw first;
    await new Promise<void>(function (resolve) { setTimeout(resolve, 500); });
    return serperSearchOnce(query, apiKey, timeoutMs);
  }
}

function buildQueries(params: DoctorLookupParams): string[] {
  const city = params.areaHint;
  const spec = specialtyByCanonical(params.department);
  const deptWord = spec ? spec.searchTerm : params.department || "";
  const hosp = params.hospitalName || "";
  const clean = function (s: string): string {
    return s.replace(/\s+/g, " ").trim();
  };
  if (params.doctorName) {
    const name = params.doctorName;
    const spellings = nameSpellings(name, 3);
    const quoted = spellings.length > 1
      ? "(" + spellings.map(function (n) { return '"' + n + '"'; }).join(" OR ") + ")"
      : '"' + name + '"';
    return [
      clean(quoted + " " + deptWord + " doctor " + hosp + " " + city + " Pakistan"),
      clean(spellings[spellings.length > 1 ? 1 : 0] + " " + deptWord + " " + hosp + " " + city + " consultant hospital timings"),
    ];
  }
  const what = deptWord ? deptWord + "s" : "doctors";
  return [
    clean(what + " " + hosp + " " + city + " Pakistan list of doctors"),
    clean(what + " " + hosp + " " + city + " OPD timings appointment"),
  ];
}

// ─── Entries ────────────────────────────────────────────────────────────────

interface Entry {
  name: string;
  /** Canonical specialty when recognised, else the page's own wording, else null. */
  dept: string | null;
  hospital: string | null;
  timings: string | null;
  /** A phone number written in the same web snippet (never invented). */
  phone: string | null;
}

const MAX_SNIPPETS = 14;

function snippetText(it: SerperItem): string {
  return (it.title + ". " + it.snippet).replace(/\s+/g, " ").trim();
}

function snippetNormTokens(text: string): string[] {
  return tokenize(text).map(function (t) {
    return t.norm;
  });
}

function hasSimilarToken(pool: string[], token: string): boolean {
  for (let i = 0; i < pool.length; i++) {
    if (tokensSimilar(pool[i], token)) return true;
  }
  return false;
}

const HOSPITAL_GENERIC: { [k: string]: boolean } = {};
"hospital hospitals clinic clinics medical centre center institute healthcare health care the of and university international general specialist specialized pvt ltd private trust foundation"
  .split(" ")
  .forEach(function (w) {
    HOSPITAL_GENERIC[w] = true;
  });

function significantTokens(text: string): string[] {
  return tokenize(text)
    .map(function (t) {
      return t.norm;
    })
    .filter(function (n) {
      return n.length >= 3 && !HOSPITAL_GENERIC[n];
    });
}

function digitsOf(s: string): string[] {
  return s.match(/\d+/g) || [];
}

const PHONE_RE = new RegExp(
  "(?:\\+92|0092|\\(?0\\d{2,3}\\)?)[\\s.\\-]?\\d{2,3}[\\s.\\-]?\\d{4,7}\\b|\\b111[\\s\\-]?\\d{3}[\\s\\-]?\\d{3}\\b",
  "g"
);

/**
 * A phone number exactly as written in the text. Only returned when the text
 * contains ONE distinct number — with several we cannot tell whose it is.
 */
function findPhone(text: string): string | null {
  const seen: string[] = [];
  PHONE_RE.lastIndex = 0;
  let m: RegExpExecArray | null = PHONE_RE.exec(text);
  while (m !== null) {
    const raw = m[0].replace(/\s+/g, " ").trim();
    const digits = raw.replace(/\D/g, "");
    if (digits.length >= 9 && digits.length <= 13 && seen.indexOf(raw) < 0) seen.push(raw);
    m = PHONE_RE.exec(text);
  }
  return seen.length === 1 ? seen[0] : null;
}

/** Check one model-produced entry against the snippet it cites. */
function verifyEntry(raw: Record<string, unknown>, items: SerperItem[]): Entry | null {
  const srcNum = typeof raw.src === "number" ? raw.src : parseInt(String(raw.src), 10);
  if (!isFinite(srcNum) || srcNum < 1 || srcNum > items.length) return null;
  const text = snippetText(items[srcNum - 1]);
  const pool = snippetNormTokens(text).map(function (t) {
    return canonicalNameToken(t);
  });
  const rawName = cleanDoctorName(asStr(raw.name));
  if (!rawName) return null;
  const core = nameCore(rawName).filter(function (t) {
    return t.length >= 3;
  });
  if (core.length === 0) return null;
  for (let i = 0; i < core.length; i++) {
    if (!hasSimilarToken(pool, core[i])) return null; // name not in the snippet → invented
  }
  // Hospital: every meaningful word must appear in the snippet.
  let hospital: string | null = null;
  const hRaw = asStr(raw.hospital);
  if (hRaw) {
    let sig = significantTokens(hRaw);
    if (sig.length === 0) sig = snippetNormTokens(hRaw).filter(function (n) { return n.length >= 3; });
    const plainPool = snippetNormTokens(text);
    let ok = sig.length > 0;
    for (let i = 0; i < sig.length && ok; i++) {
      if (!hasSimilarToken(plainPool, sig[i])) ok = false;
    }
    if (ok) hospital = hRaw.replace(/[|]/g, "/");
  }
  // Timings: every number must appear in the snippet.
  let timings: string | null = null;
  const tRaw = asStr(raw.timings);
  if (tRaw && tRaw.length <= 90) {
    const nums = digitsOf(tRaw);
    const have = digitsOf(text);
    let ok = nums.length > 0;
    for (let i = 0; i < nums.length && ok; i++) {
      let found = false;
      for (let k = 0; k < have.length; k++) {
        if (have[k] === nums[i] || have[k].replace(/^0+/, "") === nums[i].replace(/^0+/, "")) found = true;
      }
      if (!found) ok = false;
    }
    if (ok) timings = tRaw.replace(/[|]/g, "/").replace(/[.;,\s]+$/, "");
  }
  // Specialty: canonical name when recognised; otherwise only if the page says it.
  let dept: string | null = null;
  const dRaw = asStr(raw.department);
  if (dRaw) {
    const canon = canonicalDepartment(dRaw);
    if (canon) dept = canon;
    else {
      const plainPool = snippetNormTokens(text);
      const dTok = tokenize(dRaw).map(function (t) {
        return t.norm;
      }).filter(function (n) {
        return n.length >= 4;
      });
      let hit = dTok.length > 0;
      for (let i = 0; i < dTok.length && hit; i++) {
        if (!hasSimilarToken(plainPool, dTok[i])) hit = false;
      }
      if (hit && dRaw.length <= 40) dept = titleCase(dRaw);
    }
  }
  return { name: rawName, dept: dept, hospital: hospital, timings: timings, phone: findPhone(text) };
}

const ENTRIES_PROMPT =
  "You read numbered web-search snippets about doctors in Pakistan and list the doctors they mention.\n" +
  "Return ONLY a JSON array. Each element is an object with these keys:\n" +
  '"src": the number of the snippet the facts come from (an integer)\n' +
  '"name": the doctor\'s personal name without any title\n' +
  '"department": the doctor\'s specialty, or null\n' +
  '"hospital": the hospital or clinic where the doctor sees patients, or null\n' +
  '"timings": the days and hours the doctor is available, or null\n' +
  "Rules:\n" +
  "- Use only facts literally written in the snippet. Never guess or invent anything.\n" +
  "- One element per doctor; merge duplicates. Skip hospitals with no named doctor, questions, menus and ads.\n" +
  "- Use null when a fact is not stated. No phone numbers, ratings or opinions.\n" +
  "- If no doctor is named, return [].\n\nSnippets:\n";

async function entriesFromGemini(
  items: SerperItem[]
): Promise<{ ok: true; entries: Entry[] } | { ok: false; kind: GeminiFailKind }> {
  const numbered = items
    .map(function (it, i) {
      return "[" + (i + 1) + "] " + snippetText(it);
    })
    .join("\n");
  const out = await callGemini(ENTRIES_PROMPT + numbered, GEMINI_ENTRIES_TIMEOUT_MS);
  if (!out.ok) return { ok: false, kind: out.kind };
  const arr = parseJsonArray(out.text);
  if (!arr) return { ok: false, kind: "transient" };
  const entries: Entry[] = [];
  arr.forEach(function (o) {
    if (o && typeof o === "object") {
      const e = verifyEntry(o as Record<string, unknown>, items);
      if (e) entries.push(e);
    }
  });
  if (DEBUG) logger.info("[DoctorLookup] gemini entries", { raw: arr.length, verified: entries.length });
  return { ok: true, entries: entries };
}

// ─── Local (no AI) snippet parser ───────────────────────────────────────────

const DR_NAME_RE =
  /\b(?:Prof(?:essor)?\.?\s*(?:Dr\.?)?|Dr\.?|Doctor)\s*((?:[A-Z][A-Za-z'’\-]*\.?)(?:\s+(?:[A-Z][A-Za-z'’\-]*\.?|bin|ibn|ul|ur|ud|al|e))*)/g;

const NAME_TRAIL_STOP: { [k: string]: boolean } = {};
(
  "mbbs fcps frcs mrcp frcp mcps md phd mrcog frcog fcps consultant specialist surgeon physician professor prof assistant associate senior " +
  "best top hospital hospitals clinic clinics medical centre center institute doctor doctors profile reviews review appointment book online " +
  "view call contact timings timing fee fees experience years practicing practising available at in is the and with from for of"
)
  .split(" ")
  .forEach(function (w) {
    NAME_TRAIL_STOP[w] = true;
  });

function trimNameCandidate(candidate: string): string | null {
  const parts = candidate.split(/\s+/).filter(function (p) {
    return p.length > 0;
  });
  const kept: string[] = [];
  for (let i = 0; i < parts.length && kept.length < 5; i++) {
    const norm = parts[i].toLowerCase().replace(/[^a-z]/g, "");
    if (NAME_TRAIL_STOP[norm] || norm === "dr" || norm === "prof" || norm === "doctor") break;
    if (findSpecialty(parts[i], true)) break;
    if (canonicalCity(parts[i]) && canonicalCity(parts[i]) === titleCase(parts[i])) {
      // A known city word ends the name ("Dr. Ali Karachi").
      const cityHit = parseDoctorMessage(parts[i]).areaHint;
      if (cityHit) break;
    }
    kept.push(parts[i]);
    // A word ending in "." (longer than an initial like "A.") ends the sentence → ends the name.
    if (/[A-Za-z]{2,}\.$/.test(parts[i])) break;
  }
  const cleaned = cleanDoctorName(kept.join(" "));
  if (!cleaned) return null;
  const core = nameCore(cleaned);
  return core.length > 0 ? cleaned : null;
}

const HOSPITAL_RE =
  /((?:[A-Z][A-Za-z0-9.&'’\-]*\s+){0,4}(?:Hospitals?|Clinics?|Medical\s+(?:Centre|Center|Complex|Institute|College)|Healthcare|Health\s?Care|Institute|Centre|Center))\b/g;

const HOSPITAL_LEAD_STOP: { [k: string]: boolean } = {};
"at in the dr consultant visit book our and with from of senior best top view call".split(" ").forEach(function (w) {
  HOSPITAL_LEAD_STOP[w] = true;
});

function findHospital(scope: string, nameTokens: string[]): string | null {
  HOSPITAL_RE.lastIndex = 0;
  let m: RegExpExecArray | null = HOSPITAL_RE.exec(scope);
  while (m !== null) {
    const parts = m[1].split(/\s+/).filter(function (p) {
      return p.length > 0;
    });
    // Drop leading words that are not part of the hospital name.
    while (parts.length > 1) {
      const first = parts[0].toLowerCase().replace(/[^a-z]/g, "");
      const isName = hasSimilarToken(nameTokens, canonicalNameToken(first));
      if (HOSPITAL_LEAD_STOP[first] || NAME_TRAIL_STOP[first] || isName || findSpecialty(first, true)) parts.shift();
      else break;
    }
    if (parts.length >= 2) return parts.join(" ").replace(/[.,;:]+$/, "");
    m = HOSPITAL_RE.exec(scope);
  }
  return null;
}

const DAY_SRC = "(?:Mon(?:day)?|Tue(?:s(?:day)?)?|Wed(?:nesday)?|Thu(?:r(?:s(?:day)?)?)?|Fri(?:day)?|Sat(?:urday)?|Sun(?:day)?)";
const DAYS_SRC = DAY_SRC + "(?:\\s*(?:-|–|—|to|&|and|,)\\s*" + DAY_SRC + ")*";
const TIME_SRC = "\\d{1,2}(?::\\d{2})?\\s*(?:[ap]\\.?m\\.?)?";
const RANGE_SRC = TIME_SRC + "\\s*(?:-|–|—|to)\\s*\\d{1,2}(?::\\d{2})?\\s*[ap]\\.?m\\.?";
const TIMINGS_RE = new RegExp("(" + DAYS_SRC + ")?[^0-9A-Za-z]{0,12}(" + RANGE_SRC + ")", "i");

function findTimings(scope: string): string | null {
  const m = TIMINGS_RE.exec(scope);
  if (!m) return null;
  const days = m[1] ? m[1].replace(/\s+/g, " ").trim() : "";
  const range = m[2].replace(/\s+/g, " ").trim();
  return ((days ? days + " " : "") + range).replace(/[.;,\s]+$/, "");
}

function parseEntriesLocally(items: SerperItem[]): Entry[] {
  const out: Entry[] = [];
  items.forEach(function (it) {
    const text = snippetText(it);
    const found: Array<{ name: string; start: number; end: number }> = [];
    DR_NAME_RE.lastIndex = 0;
    let m: RegExpExecArray | null = DR_NAME_RE.exec(text);
    while (m !== null) {
      const name = trimNameCandidate(m[1]);
      if (name) found.push({ name: name, start: m.index, end: m.index + m[0].length });
      m = DR_NAME_RE.exec(text);
    }
    if (found.length === 0) return;
    const allSpecs = findAllFormalSpecialties(text);
    found.forEach(function (f, i) {
      const single = found.length === 1;
      const segEnd = i + 1 < found.length ? found[i + 1].start : text.length;
      const scope = single ? text : text.slice(f.end, Math.min(segEnd, f.end + 220));
      const nameTok = nameCore(f.name);
      const spec = findSpecialty(scope, true) || (allSpecs.length === 1 ? allSpecs[0] : null);
      out.push({
        name: f.name,
        dept: spec ? spec.canonical : null,
        hospital: findHospital(scope, nameTok),
        timings: findTimings(scope),
        phone: findPhone(scope),
      });
    });
  });
  return out;
}

// ─── Ranking / merging ──────────────────────────────────────────────────────

function completeness(e: Entry): number {
  return (e.hospital ? 1 : 0) + (e.timings ? 1 : 0) + (e.dept ? 1 : 0) + (e.phone ? 1 : 0);
}

function nameKey(name: string): string {
  return nameCore(name).sort().join(" ");
}

/** Same hospital, tolerating spelling differences ("Hamid" / "Hameed" Latif). */
function hospitalsSame(a: string | null, b: string | null): boolean {
  if (!a || !b) return false;
  let ta = significantTokens(a);
  let tb = significantTokens(b);
  if (ta.length === 0) ta = snippetNormTokens(a);
  if (tb.length === 0) tb = snippetNormTokens(b);
  if (ta.length === 0 || tb.length === 0) return false;
  const skeleton = function (w: string): string { return w.replace(/[aeiouy]/g, ""); };
  const same = function (x: string, y: string): boolean {
    if (tokensSimilar(x, y)) return true;
    return x.length >= 4 && y.length >= 4 && x.charAt(0) === y.charAt(0) && skeleton(x) === skeleton(y);
  };
  const covers = function (x: string[], y: string[]): boolean {
    for (let i = 0; i < x.length; i++) {
      let hit = false;
      for (let k = 0; k < y.length && !hit; k++) if (same(x[i], y[k])) hit = true;
      if (!hit) return false;
    }
    return true;
  };
  return covers(ta, tb) || covers(tb, ta);
}

/** Merge duplicates: same name at the same (or unknown) hospital become one entry. */
function mergeEntries(entries: Entry[]): Entry[] {
  const out: Entry[] = [];
  entries.forEach(function (e) {
    const k = nameKey(e.name);
    if (!k) return;
    for (let i = 0; i < out.length; i++) {
      const o = out[i];
      if (nameKey(o.name) !== k) continue;
      const deptOk = !o.dept || !e.dept || sameDept(o.dept, e.dept);
      if (deptOk && (!o.hospital || !e.hospital || hospitalsSame(o.hospital, e.hospital))) {
        o.hospital = o.hospital || e.hospital;
        o.timings = o.timings || e.timings;
        o.phone = o.phone || e.phone;
        o.dept = o.dept || e.dept;
        return;
      }
    }
    out.push({ name: e.name, dept: e.dept, hospital: e.hospital, timings: e.timings, phone: e.phone });
  });
  return out;
}

function sameDept(entryDept: string | null, wanted: string): boolean {
  if (!entryDept) return false;
  const a = entryDept.toLowerCase();
  const b = wanted.toLowerCase();
  if (a === b) return true;
  const ca = canonicalDepartment(entryDept);
  const cb = canonicalDepartment(wanted);
  if (ca && cb) return ca === cb;
  return a.indexOf(b) >= 0 || b.indexOf(a) >= 0;
}

function hospitalMatches(e: Entry, wanted: string | undefined): boolean {
  if (!wanted || !e.hospital) return false;
  const want = significantTokens(wanted);
  if (want.length === 0) return false;
  const have = significantTokens(e.hospital);
  for (let i = 0; i < want.length; i++) {
    if (!hasSimilarToken(have, want[i])) return false;
  }
  return true;
}

function sortEntries(list: Entry[], hospital: string | undefined): Entry[] {
  return list
    .map(function (e, i) {
      return { e: e, i: i };
    })
    .sort(function (a, b) {
      const ha = hospitalMatches(a.e, hospital) ? 1 : 0;
      const hb = hospitalMatches(b.e, hospital) ? 1 : 0;
      if (ha !== hb) return hb - ha;
      const ca = completeness(a.e);
      const cb = completeness(b.e);
      if (ca !== cb) return cb - ca;
      return a.i - b.i;
    })
    .map(function (x) {
      return x.e;
    });
}


/** Which entries a browse search ("best cardiologist in Lahore") will show, in order. */
function selectBrowse(entriesIn: Entry[], params: DoctorLookupParams, alreadyMerged?: boolean): Entry[] {
  const entries = alreadyMerged ? entriesIn : mergeEntries(entriesIn);
  const wanted = params.department;
  let list = entries;
  if (wanted) {
    const known = entries.filter(function (e) { return sameDept(e.dept, wanted); });
    const unknown = entries.filter(function (e) { return !e.dept; });
    list = known.length >= 3 ? known : known.concat(unknown.slice(0, 3 - known.length));
  }
  return sortEntries(list, params.hospitalName);
}

/**
 * Listing pages usually give only names. For the doctors we are about to show,
 * run one small search per doctor (like a name search) and fill in the missing
 * hospital / timings / specialty. Only facts found on pages that name this exact
 * doctor are used; existing values are never overwritten.
 */
async function enrichEntries(list: Entry[], params: DoctorLookupParams, apiKey: string): Promise<void> {
  const targets = list.slice(0, MAX_BROWSE).filter(function (e) { return !e.hospital || !e.timings || !e.phone; });
  if (targets.length === 0) return;
  await Promise.all(
    targets.map(async function (e) {
      try {
        const q = ('"Dr. ' + e.name + '" ' + (e.dept || params.department || "") + " " + params.areaHint + " hospital timings contact number")
          .replace(/\s+/g, " ").trim();
        const items = await serperSearch(q, apiKey, ENRICH_TIMEOUT_MS);
        const found = parseEntriesLocally(
          items.slice(0, 8)
        ).filter(function (r) {
          return compareNames(e.name, r.name) === "exact";
        });
        // Prefer pages that agree with what we already know.
        found.sort(function (a, b) {
          const ha = e.hospital && a.hospital && hospitalsSame(a.hospital, e.hospital) ? 0 : 1;
          const hb = e.hospital && b.hospital && hospitalsSame(b.hospital, e.hospital) ? 0 : 1;
          if (ha !== hb) return ha - hb;
          return completeness(b) - completeness(a);
        });
        for (let i = 0; i < found.length; i++) {
          const r = found[i];
          const sameHospital = !e.hospital || !r.hospital || hospitalsSame(e.hospital, r.hospital);
          if (!e.hospital && r.hospital) e.hospital = r.hospital;
          if (!e.timings && r.timings && (sameHospital || !r.hospital)) e.timings = r.timings;
          if (!e.phone && r.phone && sameHospital) e.phone = r.phone;
          if (!e.dept && r.dept && (!params.department || sameDept(r.dept, params.department))) e.dept = r.dept;
          if (e.hospital && e.timings && e.phone) break;
        }
      } catch (err) {
        /* enrichment is best effort */
      }
    })
  );
}

// ─── Formatting ─────────────────────────────────────────────────────────────

const MAX_EXACT = 5;
const MAX_CLOSE = 3;
const MAX_OTHER = 3;
const MAX_BROWSE = 5;

function formatEntry(e: Entry, lang: Lang): string {
  const m = messages(lang);
  const name = "Dr. " + (cleanDoctorName(e.name) || e.name);
  return (
    "- " +
    name +
    " | " +
    (e.dept || m.specialtyMissing()) +
    " | " +
    (e.hospital || m.hospitalMissing()) +
    " | " +
    (e.timings || m.timingsMissing()) +
    " | " +
    (e.phone ? phoneLabel(lang) + " " + e.phone : phoneMissing(lang))
  );
}

const PHONE_TEXT: { [k: string]: { label: string; missing: string } } = {
  en: { label: "Tel:", missing: "Phone not found" },
  roman: { label: "Phone:", missing: "Phone nahi mila" },
  ur: { label: "فون:", missing: "فون نمبر نہیں ملا" },
};
function phoneLabel(lang: Lang): string { return (PHONE_TEXT[lang] || PHONE_TEXT.en).label; }
function phoneMissing(lang: Lang): string { return (PHONE_TEXT[lang] || PHONE_TEXT.en).missing; }

interface NoteText { noHospital: string; noTimings: string; callTip: string; phoneNote: string }
const NOTE_TEXT: { [k: string]: NoteText } = {
  en: {
    noHospital: "Could not find the hospital for: ",
    noTimings: "Could not find the timings for: ",
    callTip: "Please call the hospital to confirm before visiting.",
    phoneNote: "Phone numbers are copied from the web page where they were found; the number may belong to the hospital, not directly to the doctor.",
  },
  roman: {
    noHospital: "In doctors ka hospital nahi mil saka: ",
    noTimings: "In doctors ki timings nahi mil saki: ",
    callTip: "Jane se pehle hospital ko call karke confirm kar lein.",
    phoneNote: "Phone number usi web page se liye gaye hain jahan likhe thay; ho sakta hai number hospital ka ho, seedha doctor ka nahi.",
  },
  ur: {
    noHospital: "ان ڈاکٹروں کا ہسپتال نہیں مل سکا: ",
    noTimings: "ان ڈاکٹروں کے اوقات نہیں مل سکے: ",
    callTip: "جانے سے پہلے ہسپتال کو کال کر کے تصدیق کر لیں۔",
    phoneNote: "فون نمبر اسی ویب صفحے سے لیے گئے ہیں جہاں لکھے تھے؛ ممکن ہے نمبر ہسپتال کا ہو، ڈاکٹر کا براہ راست نہیں۔",
  },
};

/** Closing notes naming exactly which doctors are missing hospital / timings. */
function buildNotes(shown: Entry[], lang: Lang): string[] {
  const t = NOTE_TEXT[lang] || NOTE_TEXT.en;
  const out: string[] = [];
  const nm = function (e: Entry): string { return "Dr. " + (cleanDoctorName(e.name) || e.name); };
  const noH = shown.filter(function (e) { return !e.hospital; }).map(nm);
  const noT = shown.filter(function (e) { return !e.timings; }).map(nm);
  if (noH.length > 0) out.push(t.noHospital + noH.join(", "));
  if (noT.length > 0) out.push(t.noTimings + noT.join(", "));
  if (noH.length > 0 || noT.length > 0) out.push(t.callTip);
  let anyPhone = false;
  shown.forEach(function (e) { if (e.phone) anyPhone = true; });
  if (anyPhone) out.push(t.phoneNote);
  return out;
}

/** A number printed next to several different doctors belongs to a site/hospital desk, not to them. */
function dropSharedPhones(list: Entry[]): void {
  const owners: { [phone: string]: string[] } = {};
  list.forEach(function (e) {
    if (!e.phone) return;
    const k = nameKey(e.name);
    const arr = owners[e.phone] || (owners[e.phone] = []);
    if (arr.indexOf(k) < 0) arr.push(k);
  });
  list.forEach(function (e) {
    if (e.phone && owners[e.phone].length > 1) e.phone = null;
  });
}

function assemble(entriesIn: Entry[], params: DoctorLookupParams, degraded: boolean): DoctorLookupResult {
  const lang: Lang = params.lang || "en";
  const m = messages(lang);
  const city = cityLabel(lang, params.areaHint);
  const entries = mergeEntries(entriesIn);
  dropSharedPhones(entries);
  const lines: string[] = [];
  const shownEntries: Entry[] = [];
  const fmt = function (e: Entry): string { shownEntries.push(e); return formatEntry(e, lang); };
  let found = false;
  let exactCount: number | undefined;
  let tip = false;

  if (params.doctorName) {
    const q = params.doctorName;
    const displayName = cleanDoctorName(q) || q;
    const wanted = params.department;
    const classified: Array<{ e: Entry; m: NameMatch }> = entries.map(function (e) {
      return { e: e, m: compareNames(q, e.name) };
    });
    let exact = classified.filter(function (x) { return x.m === "exact"; }).map(function (x) { return x.e; });
    let close = classified.filter(function (x) { return x.m === "close"; }).map(function (x) { return x.e; });
    let other: Entry[] = [];
    if (nameCore(q).length === 1) {
      exact = exact.concat(close);
      close = [];
    }
    if (wanted) {
      other = exact.filter(function (e) { return !!e.dept && !sameDept(e.dept, wanted); });
      exact = exact.filter(function (e) { return !e.dept || sameDept(e.dept, wanted); });
      close = close.filter(function (e) { return !e.dept || sameDept(e.dept, wanted); });
    }
    exact = sortEntries(exact, params.hospitalName);
    close = sortEntries(close, params.hospitalName);
    other = sortEntries(other, params.hospitalName);
    exactCount = exact.length;
    const wantedLabel = wanted ? (canonicalDepartment(wanted) || wanted) : undefined;
    const shownExact = exact.slice(0, MAX_EXACT);

    if (shownExact.length > 0) {
      lines.push(m.headerExact(exact.length, shownExact.length, displayName, city, lang === "en" ? wantedLabel : wantedLabel ? deptLabel(lang, wantedLabel) : undefined));
      shownExact.forEach(function (e) { lines.push(fmt(e)); });
      if (exact.length > shownExact.length) tip = true;
    } else if (close.length > 0 || other.length > 0) {
      lines.push(m.noneName(displayName, city));
    }
    if (close.length > 0) {
      lines.push("");
      lines.push(m.headerClose());
      close.slice(0, MAX_CLOSE).forEach(function (e) { lines.push(fmt(e)); });
    }
    if (other.length > 0) {
      lines.push("");
      lines.push(m.headerOtherSpecialty());
      other.slice(0, MAX_OTHER).forEach(function (e) { lines.push(fmt(e)); });
    }
    found = shownExact.length > 0 || close.length > 0 || other.length > 0;
    if (!found) lines.push(m.noneName(displayName, city));
  } else {
    const wanted = params.department;
    const list = selectBrowse(entries, params);
    const shown = list.slice(0, MAX_BROWSE);
    exactCount = shown.length;
    if (shown.length > 0) {
      lines.push(m.headerBrowse(wanted ? (canonicalDepartment(wanted) || wanted) : undefined, params.hospitalName, city));
      shown.forEach(function (e) { lines.push(fmt(e)); });
      found = true;
      if (list.length > shown.length) tip = true;
    } else {
      lines.push(m.noneBrowse(wanted ? (canonicalDepartment(wanted) || wanted) : undefined, city));
    }
  }

  if (found) {
    const notes = buildNotes(shownEntries, lang);
    if (notes.length > 0) {
      lines.push("");
      notes.forEach(function (n) { lines.push(n); });
    }
  }
  if (found && tip) {
    lines.push("");
    lines.push(m.tipNarrow());
  }
  if (found && degraded) {
    lines.push("");
    lines.push(m.degradedNote());
  }
  if (params.cityCarried) {
    lines.push("");
    lines.push(m.carriedCity(city));
  }
  return {
    found: found,
    summary_text: lines.join("\n"),
    disclaimer: disclaimerFor(lang),
    source: "serper_web_search",
    exact_match_count: exactCount,
    degraded: found ? degraded : undefined,
  };
}

// ─── Main entry point ───────────────────────────────────────────────────────

function failure(lang: Lang, text: string, source: "serper_web_search" | "unavailable"): DoctorLookupResult {
  return { found: false, summary_text: text, disclaimer: disclaimerFor(lang), source: source };
}

async function lookupOnce(params: DoctorLookupParams): Promise<DoctorLookupResult> {
  const lang: Lang = params.lang || "en";
  const m = messages(lang);
  const apiKey = process.env.SERPER_API_KEY;
  if (!apiKey) {
    logger.warn("[DoctorLookup] SERPER_API_KEY not set — feature unavailable");
    return failure(lang, m.unavailable(), "unavailable");
  }

  try {
    // 1) Web search — two queries in parallel, partial failure tolerated.
    const queries = buildQueries(params);
    const settled = await Promise.all(
      queries.map(function (q) {
        return serperSearch(q, apiKey, SERPER_TIMEOUT_MS).then(
          function (r) { return { ok: true as const, items: r }; },
          function (e) { return { ok: false as const, error: e }; }
        );
      })
    );
    const items: SerperItem[] = [];
    const seen: { [k: string]: boolean } = {};
    let anyOk = false;
    let lastError: unknown = null;
    settled.forEach(function (s) {
      if (!s.ok) {
        lastError = s.error;
        return;
      }
      anyOk = true;
      s.items.forEach(function (it) {
        const key = it.link || it.title;
        if (!key || seen[key]) return;
        seen[key] = true;
        if (it.title || it.snippet) items.push(it);
      });
    });
    if (!anyOk) {
      logger.error("[DoctorLookup] Serper failed", { error: lastError instanceof Error ? lastError.message : String(lastError) });
      return failure(lang, m.failed(), "unavailable");
    }
    const top = items.slice(0, MAX_SNIPPETS);
    if (top.length === 0) {
      return assemble([], params, false);
    }

    // 2) Snippets → entries (Gemini first, verified; local parser as the safety net).
    let entries: Entry[] = [];
    let degraded = false;
    let quotaHit = false;
    const g = await entriesFromGemini(top);
    if (g.ok) {
      entries = g.entries;
      if (entries.length === 0) {
        // The model may have been over-strict: try the local parser too.
        entries = parseEntriesLocally(top);
      }
    } else {
      quotaHit = g.kind === "quota";
      entries = parseEntriesLocally(top);
      degraded = true;
    }

    if (entries.length === 0 && quotaHit) {
      return failure(lang, m.quota(), "serper_web_search");
    }
    if (!params.doctorName && entries.length > 0) {
      const merged = mergeEntries(entries);
      const sel = selectBrowse(merged, params, true);
      await enrichEntries(sel, params, apiKey);
      entries = merged;
    }
    return assemble(entries, params, degraded);
  } catch (error) {
    logger.error("[DoctorLookup] lookup failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    return failure(lang, m.failed(), "unavailable");
  }
}

const RETRY_NOTE: { [k: string]: string } = {
  en: "No doctor with this name was found in that specialty. Here are the doctors with this name in any specialty:",
  roman: "Is field mein is naam ka doctor nahi mila. Neeche is naam ke doctors kisi bhi field mein:",
  ur: "اس شعبے میں اس نام کا ڈاکٹر نہیں ملا۔ نیچے اس نام کے ڈاکٹر کسی بھی شعبے میں:",
};

export async function lookupDoctors(params: DoctorLookupParams): Promise<DoctorLookupResult> {
  const first = await lookupOnce(params);
  // Name + specialty found nothing: the user may have the specialty wrong, so show the name on its own.
  if (!first.found && first.source === "serper_web_search" && params.doctorName && params.department && !params.anySpecialty) {
    const lang: Lang = params.lang || "en";
    const second = await lookupOnce({ doctorName: params.doctorName, areaHint: params.areaHint, hospitalName: params.hospitalName, anySpecialty: true, lang: lang, cityCarried: params.cityCarried });
    if (second.found) {
      second.summary_text = (RETRY_NOTE[lang] || RETRY_NOTE.en) + "\n" + second.summary_text;
      return second;
    }
  }
  return first;
}
