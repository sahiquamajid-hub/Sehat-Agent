/**
 * doctorConversation.ts — the "talking" part of Doctor-Lookup.
 *
 * One call = one user message. The function reads the message, merges it with
 * what was said earlier in this conversation (state), and decides:
 *   - ask for the city,
 *   - ask for the specialty (name-only searches),
 *   - ask what the user wants, or
 *   - run the search.
 *
 * It is written for people who type Roman Urdu / Hinglish / Urdu script / poor
 * English: understanding is done by deterministic code first (doctorLookupText),
 * Gemini is only asked for help when the local parser cannot read the message.
 *
 * The state is a plain object, stored by the caller (sessionStore). If the
 * state is lost (server restart) the agent simply asks again — nothing breaks.
 */

import {
  Lang,
  canonicalCity,
  canonicalDepartment,
  cityLabel,
  cleanDoctorName,
  messages,
  parseDoctorMessage,
  titleCase,
} from "./doctorLookupText";
import { DoctorLookupResult, geminiExtractFields, lookupDoctors } from "./doctorLookup";

export type DoctorAwaiting = "city" | "specialty" | "what" | null;

export interface DoctorConvState {
  doctorName?: string;
  department?: string;
  hospitalName?: string;
  areaHint?: string;
  anySpecialty?: boolean;
  lang: Lang;
  awaiting: DoctorAwaiting;
  /** Number of exact-name matches in the last search (undefined = no search yet). */
  lastExactCount?: number;
  /** True once a search has been answered with this state. */
  searched?: boolean;
  updated_at: number;
}

export interface DoctorTurn {
  kind: "clarify" | "result";
  reply_text: string;
  result?: DoctorLookupResult;
  nextState: DoctorConvState;
}

const STATE_TTL_MS = 20 * 60 * 1000;
const CITY_CARRY_MS = 10 * 60 * 1000;

/** Words that are chat, not a doctor's name ("hello" must not become "Dr. Hello"). */
const CHAT_WORDS: { [k: string]: boolean } = {};
(
  "hi hello hey helo hii salam salaam assalam assalamualaikum aoa slam thanks thank shukriya shukria ok okay theek thik haan han ji jee yes no nahi nhi " +
  "help test testing menu start back cancel stop bye hmm hm what kya kaun kon kaise how why please plz pls doctor doctors dr dr. find search show dikhao batao bata do"
)
  .split(" ")
  .forEach(function (w) {
    CHAT_WORDS[w] = true;
  });

function isChatOnly(name: string): boolean {
  const parts = name.toLowerCase().split(/\s+/).filter(function (x) { return x.length > 0; });
  if (parts.length === 0) return true;
  for (let i = 0; i < parts.length; i++) {
    if (!CHAT_WORDS[parts[i].replace(/[^a-z]/g, "")]) return false;
  }
  return true;
}

function isFresh(s: DoctorConvState | null | undefined, now: number, ttl: number): s is DoctorConvState {
  return !!s && typeof s.updated_at === "number" && now - s.updated_at < ttl;
}

/** Plain-object copy of the fields we merge. */
interface Merged {
  doctorName?: string;
  department?: string;
  hospitalName?: string;
  areaHint?: string;
  anySpecialty: boolean;
}

/**
 * Handle one user message.
 *
 * @param text       the user's message
 * @param prevState  state saved after the previous turn (or null)
 * @param now        current time in ms (injectable for tests)
 */
export async function runDoctorTurn(
  text: string,
  prevState: DoctorConvState | null | undefined,
  now: number
): Promise<DoctorTurn> {
  text = String(text || "").slice(0, 300); // long input is never a real doctor query
  const S: DoctorConvState | null = isFresh(prevState, now, STATE_TTL_MS) ? prevState : null;
  const awaiting: DoctorAwaiting = S ? S.awaiting : null;
  const P = parseDoctorMessage(text);
  const lang: Lang = P.lang !== "en" ? P.lang : S ? S.lang : "en";

  // ── What did this message contain? ────────────────────────────────────────
  let msgName = P.doctorName;
  let msgDept = P.department;
  let msgHospital = P.hospitalName;
  let msgCity = P.areaHint;
  let nameIsGuess = P.nameIsGuess;

  // Leftover words are interpreted by what we just asked.
  if (awaiting === "city" && !msgCity && msgName && nameIsGuess && !msgDept && P.tokenCount <= 3) {
    msgCity = canonicalCity(msgName) || titleCase(msgName);
    msgName = undefined;
    nameIsGuess = false;
  }
  if (awaiting === "specialty" && !msgDept && msgName && nameIsGuess && !msgCity && P.tokenCount <= 3 && !P.dontKnow) {
    const canon = canonicalDepartment(msgName);
    msgDept = canon || titleCase(msgName);
    msgName = undefined;
    nameIsGuess = false;
  }
  // A guessed name (no "Dr") is still our best reading of a bare name like
  // "Ahmed Khan" — but greetings and filler words are not names.
  if (msgName && nameIsGuess && isChatOnly(msgName)) {
    msgName = undefined;
    nameIsGuess = false;
  }

  // "hospital Shifa lahore" — a guessed name next to the word hospital/clinic is a hospital.
  if (msgName && nameIsGuess && !msgHospital && !P.hasTitle && /hospital|clinic|aspatal|hospitel|ہسپتال|کلینک/i.test(text)) {
    msgHospital = msgName;
    msgName = undefined;
    nameIsGuess = false;
  }
  if (msgName && msgName.length > 60) msgName = msgName.slice(0, 60);

  // ── Ask Gemini only when the local parser could not read the message ──────
  let geminiQuota = false;
  const understoodSomething = !!(msgName || msgDept || msgHospital || msgCity || P.dontKnow);
  const needHelp = P.needsTranslit || (!understoodSomething && P.tokenCount >= 2);
  if (needHelp) {
    const g = await geminiExtractFields(text);
    if (g.ok) {
      const f = g.fields;
      if (f.doctorName && !msgName) {
        msgName = f.doctorName;
        nameIsGuess = false;
      } else if (f.doctorName && P.needsTranslit) {
        msgName = f.doctorName; // Urdu-script name → English spelling
      }
      if (!msgDept && f.department) msgDept = canonicalDepartment(f.department) || f.department;
      if (!msgHospital && f.hospitalName) msgHospital = f.hospitalName;
      if (!msgCity && f.areaHint) msgCity = f.areaHint;
    } else if (g.kind === "quota") {
      geminiQuota = true;
    }
  }
  const msgDontKnow = P.dontKnow;
  const msgM = messages(lang);

  // ── Merge with earlier conversation ───────────────────────────────────────
  const m: Merged = { anySpecialty: false };
  let cityCarried = false;
  const hasNewContent = !!(msgName || msgDept || msgHospital);

  if (S) {
    // Mid-clarification, or a follow-up to a finished search.
    if (awaiting) {
      m.doctorName = S.doctorName;
      m.department = S.department;
      m.hospitalName = S.hospitalName;
      m.areaHint = S.areaHint;
      m.anySpecialty = !!S.anySpecialty;
    } else if (S.searched) {
      if (!hasNewContent && msgCity) {
        // "Lahore" → same search, new city.
        m.doctorName = S.doctorName;
        m.department = S.department;
        m.hospitalName = S.hospitalName;
        m.anySpecialty = !!S.anySpecialty;
      } else if (msgDept && !msgName && S.doctorName && S.lastExactCount === 0) {
        // Last name search found nobody; the user is refining it with a specialty.
        m.doctorName = S.doctorName;
        m.hospitalName = S.hospitalName;
        m.areaHint = S.areaHint;
      } else if (msgHospital && !msgName && !msgDept && S.doctorName && S.lastExactCount === 0) {
        m.doctorName = S.doctorName;
        m.department = S.department;
        m.anySpecialty = !!S.anySpecialty;
        m.areaHint = S.areaHint;
      }
    }
  }

  // Apply the message on top.
  if (msgName) {
    if (m.doctorName && m.doctorName !== msgName) {
      // A different doctor: the old specialty/hospital belonged to the old one.
      m.department = undefined;
      m.hospitalName = undefined;
      m.anySpecialty = false;
    }
    m.doctorName = msgName;
  }
  if (msgDept) {
    m.department = msgDept;
    m.anySpecialty = false;
  }
  if (msgHospital) {
    m.hospitalName = msgHospital;
  }
  if (msgCity) m.areaHint = msgCity;
  if (msgDontKnow && awaiting === "specialty" && !msgDept && !msgHospital) {
    m.anySpecialty = true;
  }

  // Carry the city of a recent search ("now show cardiologists" without a city).
  if (!m.areaHint && S && S.areaHint && S.searched && !awaiting && isFresh(S, now, CITY_CARRY_MS) && hasNewContent) {
    m.areaHint = S.areaHint;
    cityCarried = true;
  }

  const baseState: DoctorConvState = {
    doctorName: m.doctorName,
    department: m.department,
    hospitalName: m.hospitalName,
    areaHint: m.areaHint,
    anySpecialty: m.anySpecialty,
    lang: lang,
    awaiting: null,
    lastExactCount: undefined,
    searched: false,
    updated_at: now,
  };
  const cleanName = m.doctorName ? cleanDoctorName(m.doctorName) || m.doctorName : undefined;
  if (cleanName) baseState.doctorName = cleanName;

  function clarify(kind: DoctorAwaiting, reply: string): DoctorTurn {
    baseState.awaiting = kind;
    return { kind: "clarify", reply_text: reply, nextState: baseState };
  }

  // ── Decide ────────────────────────────────────────────────────────────────
  if (!m.areaHint) {
    if (geminiQuota && !understoodSomething) return clarify(awaiting, msgM.quota());
    if (cleanName) return clarify("city", msgM.askCityForName(cleanName));
    if (m.department) return clarify("city", msgM.askCityForDept(m.department));
    if (m.hospitalName) return clarify("city", msgM.askCityGeneric());
    return clarify(awaiting === "city" ? "city" : "what", awaiting === "city" ? msgM.askCityGeneric() : msgM.askWhat(undefined));
  }
  if (cleanName && !m.department && !m.hospitalName && !m.anySpecialty) {
    return clarify("specialty", msgM.askSpecialty(cleanName, cityLabel(lang, m.areaHint)));
  }
  if (!cleanName && !m.department && !m.hospitalName) {
    if (geminiQuota && !understoodSomething) return clarify(awaiting, msgM.quota());
    return clarify("what", msgM.askWhat(cityLabel(lang, m.areaHint)));
  }

  // ── Search ────────────────────────────────────────────────────────────────
  const result = await lookupDoctors({
    doctorName: cleanName,
    department: m.department,
    hospitalName: m.hospitalName,
    areaHint: m.areaHint,
    anySpecialty: m.anySpecialty,
    lang: lang,
    cityCarried: cityCarried,
  });
  baseState.awaiting = null;
  baseState.searched = true;
  baseState.lastExactCount = result.found ? result.exact_match_count : 0;
  return { kind: "result", reply_text: result.summary_text, result: result, nextState: baseState };
}

// ─── Per-session storage (in memory) ────────────────────────────────────────
// Same lifetime as the rest of the session store: it is lost on a server
// restart / different serverless instance, in which case the agent simply
// asks its questions again. Stale entries are swept on every write.

const doctorStates: { [sessionId: string]: DoctorConvState } = {};

export function getDoctorState(sessionId: string): DoctorConvState | null {
  return doctorStates[sessionId] || null;
}

export function setDoctorState(sessionId: string, state: DoctorConvState): void {
  doctorStates[sessionId] = state;
  const cutoff = Date.now() - 2 * STATE_TTL_MS;
  Object.keys(doctorStates).forEach(function (k) {
    if (doctorStates[k].updated_at < cutoff) delete doctorStates[k];
  });
}
