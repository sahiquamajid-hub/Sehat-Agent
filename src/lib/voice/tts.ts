/**
 * ─────────────────────────────────────────────────────────────────────────────
 * tts.ts — Text-to-Speech spoken summary builder.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * Converts each Track A agent's structured result into a concise, naturally
 * phrased spoken sentence that can be read aloud by the browser's
 * `window.speechSynthesis` API (or any downstream TTS engine).
 *
 * Design decisions:
 *   - Server-side only (runs inside Next.js API routes / agents).
 *   - Produces plain text — no audio bytes.  Actual synthesis happens in the
 *     browser via VoiceResponsePlayer (Web Speech API) so there is zero cost
 *     and zero latency for audio generation.
 *   - `audio_url` is always null until a server-side TTS provider (e.g.
 *     OpenAI TTS, ElevenLabs) is plugged in; the field is reserved for
 *     that upgrade path.
 *   - Language is detected from the agent result context where possible;
 *     falls back to "en-US".
 *
 * Usage:
 *   import { buildAudioResponse } from "@/lib/voice/tts";
 *
 *   // Inside an agent's execute():
 *   const audioResponse = buildPharmaAudioResponse(result);
 *   return { ...result, audio_response: audioResponse };
 */

// ─── Shared Types ─────────────────────────────────────────────────────────────

export type TtsLanguage = "en-US" | "ur-PK";

/**
 * TTS metadata attached to every Track A agent result.
 * Consumed by VoiceResponsePlayer on the client.
 */
export interface AudioResponse {
  /**
   * Concise plain-text summary to be spoken aloud.
   * Phrased as natural speech (not JSON keys, not acronyms).
   */
  text_to_speak: string;
  /**
   * Pre-generated audio URL (e.g. from a server-side TTS API).
   * null means "synthesize in the browser via speechSynthesis".
   */
  audio_url: string | null;
  /** BCP 47 language tag of `text_to_speak` (the default choice). */
  language: TtsLanguage;
  /** English version of the spoken text (user can choose it in the player). */
  text_en?: string;
  /** Urdu version of the spoken text (user can choose it in the player). */
  text_ur?: string;
}

/** Pack both language versions; Urdu stays the default. */
function pack(en: string, ur: string): AudioResponse {
  return {
    text_to_speak: ur.trim(),
    audio_url: null,
    language: "ur-PK",
    text_en: en.trim(),
    text_ur: ur.trim(),
  };
}

// ─── Pharma-Check ─────────────────────────────────────────────────────────────

interface PharmaResultLike {
  authenticity_status: string;
  scanned_item?: string;
  recommended_action?: string;
  risk?: { level?: string };
  brand_name?: string;
  generic_name?: string;
  strength?: string;
  safety_warnings_en?: string[];
  safety_warnings_ur?: string[];
  summary_ur?: string;
  summary_en?: string;
}

/** Fixed English sentences for the same outcomes. */
const PHARMA_SPECIAL_EN: Record<string, string> = {
  "Invalid document":
    "This image does not look like medicine packaging. Please upload a clear photo of the medicine pack.",
  "Unreadable packaging":
    "The text on the packaging could not be read. Please upload a clearer image.",
  "No image":
    "No image was received. Please provide a photo of the medicine packaging.",
  "Analysis failed":
    "The analysis could not be completed right now. Please try again later or ask your pharmacist.",
};

/** Fixed Urdu sentences for the non-analysis outcomes (no image, unreadable...). */
const PHARMA_SPECIAL_UR: Record<string, string> = {
  "Invalid document":
    "یہ تصویر دوا کے پیکٹ کی نہیں لگتی۔ براہ کرم دوا کے پیکٹ کی صاف تصویر اپلوڈ کریں۔",
  "Unreadable packaging":
    "پیکٹ پر لکھائی پڑھی نہیں جا سکی۔ براہ کرم زیادہ صاف تصویر اپلوڈ کریں۔",
  "No image":
    "کوئی تصویر نہیں ملی۔ براہ کرم دوا کے پیکٹ کی تصویر دیں۔",
  "Analysis failed":
    "تجزیہ اس وقت ممکن نہیں ہو سکا۔ براہ کرم دوبارہ کوشش کریں یا اپنے فارماسسٹ سے پوچھیں۔",
};

/**
 * Build a spoken summary (URDU) for a Pharma-Check analysis result.
 * The written result stays English; only the voice is Urdu.
 */
export function buildPharmaAudioResponse(result: PharmaResultLike): AudioResponse {
  const special = result.scanned_item ? PHARMA_SPECIAL_UR[result.scanned_item] : undefined;
  if (special) {
    return pack(PHARMA_SPECIAL_EN[result.scanned_item as string], special);
  }

  const item = result.scanned_item || "یہ دوا";
  const status = pharmaStatusUr(result.authenticity_status);
  const risk = result.risk?.level ? ` خطرے کی سطح ${humanizeRiskUr(result.risk.level)} ہے۔` : "";
  const summary = result.summary_ur ? ` ${endSentence(result.summary_ur)}` : "";

  const text =
    `دوا کا اسکین مکمل ہوا۔ ${item} ${status}۔${risk}${summary}` +
    ` براہ کرم استعمال سے پہلے اپنے فارماسسٹ یا ڈاکٹر سے تصدیق کریں۔`;

  const itemEn = result.scanned_item || "The scanned medicine";
  const riskEn = result.risk?.level ? ` Risk level is ${humanizeRiskEn(result.risk.level)}.` : "";
  const sumEn = result.summary_en ? ` ${endSentence(result.summary_en)}` : "";
  const textEn =
    `Medicine scan complete. ${itemEn} ${pharmaStatusEn(result.authenticity_status)}.${riskEn}${sumEn}` +
    ` Please confirm with your pharmacist or doctor before use.`;

  return pack(textEn, text);
}

// ─── Lingo-Med ────────────────────────────────────────────────────────────────

interface LingoMetric {
  test_name: string;
  severity: string;
}

interface LingoResultLike {
  summary?: string;
  summary_en?: string;
  summary_ur?: string;
  flagged_metrics?: LingoMetric[];
  patient_info?: { name?: string } | null;
}

/**
 * Build a spoken summary (URDU) for a Lingo-Med lab report result.
 * Uses the Urdu summary produced by the agent; falls back to a fixed Urdu
 * sentence built from the flagged metrics.
 */
export function buildLingoAudioResponse(result: LingoResultLike): AudioResponse {
  const patientClause = result.patient_info?.name
    ? ` مریض ${result.patient_info.name} کے لیے`
    : "";
  const closing = " یہ صرف معلومات کے لیے ہے۔ براہ کرم اپنے ڈاکٹر سے مشورہ کریں۔";

  const enName = result.patient_info?.name ? ` for ${result.patient_info.name}` : "";
  const enBase = result.summary_en ?? result.summary;
  let textEn: string;
  if (enBase) {
    textEn = `Lab report analysis complete${enName}. ${endSentence(enBase)} This is for information only. Please consult your doctor.`;
  } else if (result.flagged_metrics && result.flagged_metrics.length > 0) {
    const n = result.flagged_metrics.slice(0, 3).map((m) => m.test_name).join(", ");
    textEn = `Lab report analysis complete${enName}. ${result.flagged_metrics.length} result(s) need attention: ${n}. Please consult your doctor.`;
  } else {
    textEn = `Lab report analysis complete${enName}. All results appear to be within normal ranges. Please consult your doctor.`;
  }

  let text: string;
  if (result.summary_ur) {
    text = `لیب رپورٹ کا تجزیہ مکمل ہوا${patientClause}۔ ${endSentence(result.summary_ur)}${closing}`;
  } else if (result.flagged_metrics && result.flagged_metrics.length > 0) {
    const names = result.flagged_metrics
      .slice(0, 3)
      .map((m) => m.test_name)
      .join("، ");
    const more =
      result.flagged_metrics.length > 3
        ? ` اور ${result.flagged_metrics.length - 3} مزید`
        : "";
    text =
      `لیب رپورٹ کا تجزیہ مکمل ہوا${patientClause}۔ ` +
      `${result.flagged_metrics.length} نتائج توجہ طلب ہیں: ${names}${more}۔${closing}`;
  } else {
    text = `لیب رپورٹ کا تجزیہ مکمل ہوا${patientClause}۔ تمام نتائج نارمل حد میں نظر آ رہے ہیں۔${closing}`;
  }

  return pack(textEn, text);
}

// ─── Care-Sync ────────────────────────────────────────────────────────────────

interface CareMedicine {
  name: string;
  frequency?: string | null;
  duration?: string | null;
}

interface CareResultLike {
  medicines?: CareMedicine[];
  doctor_info?: { name?: string } | null;
  prescription_id?: string | null;
  summary_en?: string;
  summary_ur?: string;
}

/**
 * Build a spoken summary (URDU) for a Care-Sync prescription parse result.
 */
export function buildCareAudioResponse(result: CareResultLike): AudioResponse {
  const meds = result.medicines ?? [];
  const closing = " دوا ہمیشہ ڈاکٹر کی ہدایت کے مطابق ہی لیں۔";

  const enList = meds.slice(0, 3).map((m) => m.name).join(", ");
  let textEn: string;
  if (result.summary_en) {
    textEn = `Prescription read. ${endSentence(result.summary_en)}${meds.length > 0 ? " Always take medicines as directed by your doctor." : ""}`;
  } else if (meds.length === 0) {
    textEn = "No medicines could be identified. Please upload a clearer image of the prescription.";
  } else {
    textEn = `Prescription read. It contains ${meds.length} medicine(s): ${enList}. Always take medicines as directed by your doctor.`;
  }

  let text: string;
  if (result.summary_ur) {
    text = `نسخہ پڑھ لیا گیا۔ ${endSentence(result.summary_ur)}${meds.length > 0 ? closing : ""}`;
  } else if (meds.length === 0) {
    text = "کوئی دوا شناخت نہیں ہو سکی۔ براہ کرم نسخے کی زیادہ صاف تصویر اپلوڈ کریں۔";
  } else {
    const names = meds.slice(0, 3).map((m) => m.name).join("، ");
    const more = meds.length > 3 ? ` اور ${meds.length - 3} مزید` : "";
    text = `نسخہ پڑھ لیا گیا۔ اس میں ${meds.length} دوائیں ہیں: ${names}${more}۔${closing}`;
  }

  return pack(textEn, text);
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** Add a full stop (۔) unless the text already ends with sentence punctuation. */
function endSentence(text: string): string {
  const t = text.trim();
  if (!t) return t;
  const last = t.charAt(t.length - 1);
  if ("۔.!?؟".indexOf(last) >= 0) return t;
  const isUrdu = /[\u0600-\u06FF]/.test(t);
  return t + (isUrdu ? "۔" : ".");
}

/** Machine status -> spoken Urdu phrase. */
function pharmaStatusUr(status: string): string {
  switch (status?.toUpperCase()) {
    case "VERIFIED":
      return "ڈریپ رجسٹری میں تصدیق شدہ ہے";
    case "WARNING":
      return "ڈریپ رجسٹری سے مکمل طور پر نہیں ملتی، براہ کرم تصدیق کریں";
    case "COULD NOT BE VERIFIED":
    default:
      return "ڈریپ رجسٹری میں نہیں مل سکی";
  }
}

/** Risk level code -> spoken Urdu word. */
function humanizeRiskUr(level: string): string {
  switch (level?.toUpperCase()) {
    case "SAFE":        return "محفوظ";
    case "LOW_RISK":    return "کم";
    case "MEDIUM_RISK": return "درمیانی";
    case "HIGH_RISK":   return "زیادہ";
    case "CRITICAL":    return "بہت زیادہ";
    default:            return level.toLowerCase();
  }
}

function pharmaStatusEn(status: string): string {
  switch (status?.toUpperCase()) {
    case "VERIFIED":
      return "is verified in the DRAP registry";
    case "WARNING":
      return "only partially matches the DRAP registry, please verify";
    case "COULD NOT BE VERIFIED":
    default:
      return "was not found in the DRAP registry";
  }
}

function humanizeRiskEn(level: string): string {
  switch (level?.toUpperCase()) {
    case "SAFE":        return "safe";
    case "LOW_RISK":    return "low";
    case "MEDIUM_RISK": return "moderate";
    case "HIGH_RISK":   return "high";
    case "CRITICAL":    return "critical";
    default:            return level.toLowerCase();
  }
}
