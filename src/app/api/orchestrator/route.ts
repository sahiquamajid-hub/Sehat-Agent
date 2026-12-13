/**
 * ─────────────────────────────────────────────────────────────────────────────
 * POST /api/orchestrator — Single entry point for the Sehat-Agent AI homepage.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * Priority order is NOT optional:
 *   1. Emergency detection — ALWAYS runs first, before intent classification,
 *      before consent check, before anything else. A person in crisis should
 *      never be blocked by a consent modal or misrouted by the keyword classifier.
 *   2. Intent classification — routes to the appropriate agent or chain.
 *   3. Fallback assistant — handles unmatched intents gracefully.
 *
 * This is a TEXT-ONLY endpoint. File uploads (drug photos, lab reports,
 * prescriptions) should be routed directly to the matching Track A endpoint
 * from the UI — they don't pass through this Orchestrator.
 */

import { NextRequest, NextResponse } from "next/server";
import {
  getOrCreateSession,
  updateSession,
  appendHistory,
} from "@/lib/orchestrator/sessionStore";
import { classifyIntent } from "@/lib/orchestrator/intentClassifier";
import type { Intent } from "@/lib/orchestrator/intentClassifier";
import {
  detectEmergency,
  executeEmergencyCheck,
} from "@/agents/track-b/emergencyEscalation";
import { generateFallbackResponse } from "@/lib/orchestrator/fallbackAssistant";
import {
  runDoctorTurn,
  getDoctorState,
  setDoctorState,
} from "@/agents/track-b/doctorConversation";
import {
  isDiagnosticRequest,
  DIAGNOSTIC_BOUNDARY_MESSAGE,
} from "@/lib/orchestrator/diagnosticRequestDetector";
import { handleTriageChain } from "@/lib/orchestrator/triageChain";
import { executeGeoLocate } from "@/agents/track-b/geoLocator";
import { detectLocationPreference } from "@/agents/track-b/triage";
import { findSpecialty } from "@/agents/track-b/doctorLookupText";
import {
  applyGuardrails,
  applyErrorGuardrail,
} from "@/lib/guardrails/disclaimer";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

// ─── Hospital-finder helpers ────────────────────────────────────────────────

type GeoStrategy = "nearest" | "best" | "balanced";

const CHOICE_NEAREST: Record<string, boolean> = {};
"2 nearest closest near qareeb qareebi nazdeek nazdik nazdiki distance door paas jaldi".split(" ").forEach((w) => { CHOICE_NEAREST[w] = true; });
const CHOICE_BEST: Record<string, boolean> = {};
"1 rating ratings best top behtareen behtar acha achaa highest review reviews".split(" ").forEach((w) => { CHOICE_BEST[w] = true; });
const CHOICE_BOTH: Record<string, boolean> = { dono: true, both: true, balanced: true };

/** Reads the user's answer to "rating or nearest?". Returns null if it is not an answer. */
function parseGeoChoice(text: string): GeoStrategy | null {
  const words = text.toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter((w) => w.length > 0);
  if (words.length === 0 || words.length > 6) return null;
  let near = false;
  let best = false;
  let both = false;
  for (const w of words) {
    if (CHOICE_NEAREST[w]) near = true;
    if (CHOICE_BEST[w]) best = true;
    if (CHOICE_BOTH[w]) both = true;
  }
  if (both || (near && best)) return "balanced";
  if (near) return "nearest";
  if (best) return "best";
  return null;
}

// ─── File-upload helpers ────────────────────────────────────────────────────
// The orchestrator never receives the file itself (the browser keeps it and
// forwards it to the right agent); it only needs to know WHICH agent.

const FILE_LAB: Record<string, boolean> = {};
"report reports lab labs cbc lft blood test tests result results rapot".split(" ").forEach((w) => { FILE_LAB[w] = true; });
const FILE_PHARMA: Record<string, boolean> = {};
"medicine medicines medicin dawai dawa dawaiyan tablet tablets syrup drug drugs goli pharma fake genuine original asli jaali box strip".split(" ").forEach((w) => { FILE_PHARMA[w] = true; });
const FILE_RX: Record<string, boolean> = {};
"prescription prescriptions nuskha nuskhe parchi rx reminder reminders schedule".split(" ").forEach((w) => { FILE_RX[w] = true; });

function detectFileIntent(text: string): Intent | null {
  const lower = text.toLowerCase();
  const trimmed = lower.trim();
  if (trimmed === "1") return "drug_verification";
  if (trimmed === "2") return "lab_report";
  if (trimmed === "3") return "prescription";
  if (lower.indexOf("\u0646\u0633\u062e") >= 0) return "prescription"; // نسخ
  if (lower.indexOf("\u0631\u067e\u0648\u0631\u0679") >= 0 || lower.indexOf("\u0631\u06cc\u067e\u0648\u0631\u0679") >= 0) return "lab_report"; // رپورٹ / ریپورٹ
  if (lower.indexOf("\u062f\u0648\u0627") >= 0) return "drug_verification"; // دوا
  const words = lower.replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter((w) => w.length > 0);
  if (words.some((w) => FILE_RX[w])) return "prescription";
  if (words.some((w) => FILE_LAB[w])) return "lab_report";
  if (words.some((w) => FILE_PHARMA[w])) return "drug_verification";
  return null;
}

const FILE_CHOICE_QUESTION =
  "Ye file kis liye hai? / What is this file?\n" +
  "1) Dawai ki photo (Pharma-Check)\n" +
  "2) Lab report (Lingo-Med)\n" +
  "3) Prescription / nuskha (Care-Sync)\n" +
  "Reply 1, 2 ya 3 (ya likhein: dawai / report / nuskha).";

const GEO_CHOICE_QUESTION =
  "Hospitals ko kis hisaab se dikhaun? / How should I sort the hospitals?\n" +
  "1) Rating ke hisaab se (best rated) / By rating\n" +
  "2) Sab se qareebi (distance) / Nearest first\n" +
  "Reply 1 ya 2 (ya likhein: rating / qareebi).";

// Map of routable intents to their hub tile IDs (frontend navigation targets).
// appointment_booking is NOT in this map — it resolves with its own answer
// directly in place, since the booking message is identical regardless of
// which screen it's shown on.
const INTENT_TO_AGENT_SCREEN: Record<string, string> = {
  symptom_triage: "triage",
  hospital_search: "geo-locator",
  drug_verification: "pharma-check",
  lab_report: "lingo-med",
  prescription: "care-sync",
  doctor_lookup: "doctor-lookup",
};

// ─── Main Handler ───────────────────────────────────────────────────────────

export async function POST(req: NextRequest) {
  const startTime = Date.now();
  const requestId = crypto.randomUUID();

  try {
    const body = await req.json();
    const { session_id, text, latitude, longitude, province, agent_hint, has_file } = body;

    // ── Validation ──
    if (!session_id || !text) {
      return NextResponse.json(
        applyErrorGuardrail({
          request_id: requestId,
          agent_source: "orchestrator",
          error_code: "VALIDATION_ERROR",
          error_message: "session_id and text are required.",
          processing_time_ms: Date.now() - startTime,
        }),
        { status: 400 }
      );
    }

    const session = getOrCreateSession(session_id);
    console.log(`[Orchestrator] Incoming`, { requestId, text, agent_hint });
    appendHistory(session_id, "user", text);

    // ── PRIORITY 1: Emergency check — always runs first, never skipped ──
    if (detectEmergency(text)) {
      console.log(`[Orchestrator] Emergency detected`, { requestId, text });
      const emergencyResult = await executeEmergencyCheck(
        text,
        requestId,
        province
      );

      updateSession(session_id, { last_agent_used: "emergency-escalation", pending_geo_query: null });

      // Emergency: show the NEAREST hospitals right away (distance, never rating).
      // Without the user's location we say so honestly instead of pretending a
      // lookup is running.
      let nearestHospitals: unknown = null;
      const emergencyActions = [...emergencyResult.actions_taken];
      if (latitude != null && longitude != null) {
        try {
          nearestHospitals = await executeGeoLocate(latitude, longitude, "hospital", requestId, "nearest");
          emergencyActions.push("Nearest hospitals are listed below (closest first).");
        } catch (geoError) {
          console.error(`[Orchestrator] Emergency hospital lookup failed`, { requestId, geoError });
          emergencyActions.push("Could not load nearby hospitals right now — please call the emergency number above.");
        }
      } else {
        emergencyActions.push(
          "To see the nearest hospitals, tap \"Share location\" at the top and send your message again."
        );
      }
      const emergencyPayload = {
        ...emergencyResult,
        actions_taken: emergencyActions,
        ...(nearestHospitals ? { nearest_hospitals: nearestHospitals } : {}),
        // Tells the chat screen to fetch the location and re-send silently.
        ...(latitude == null || longitude == null ? { location_missing: true } : {}),
      } as unknown as typeof emergencyResult;

      return NextResponse.json(
        applyGuardrails({
          request_id: requestId,
          agent_source: "emergency-escalation",
          status: "success",
          result: emergencyPayload,
          confidence_score: emergencyResult.confidence,
          processing_time_ms: Date.now() - startTime,
        })
      );
    }

    // ── PRIORITY 1.5: Diagnostic-request boundary — checked before normal routing ──
    // Explicit diagnosis-seeking gets the assist-not-diagnose boundary message
    // in place, no navigation. Deliberately AFTER emergency detection.
    if (isDiagnosticRequest(text)) {
      console.log(`[Orchestrator] Diagnostic request detected`, { requestId, text });
      updateSession(session_id, { last_agent_used: "orchestrator" });
      return NextResponse.json(
        applyGuardrails({
          request_id: requestId,
          agent_source: "orchestrator",
          status: "success",
          result: {
            summary_text: DIAGNOSTIC_BOUNDARY_MESSAGE,
            source: "diagnostic_boundary",
          },
          confidence_score: 1,
          processing_time_ms: Date.now() - startTime,
        })
      );
    }

    // ── PRIORITY 2: Classify intent and route ──
    let intent: Intent = classifyIntent(text);

    // A file came with this message (own screen): the caption decides which
    // agent gets it. No clue → ask once, the browser keeps the file meanwhile.
    if (has_file === true && (!agent_hint || agent_hint === "orchestrator")) {
      const fileIntent = detectFileIntent(text);
      if (fileIntent) {
        intent = fileIntent;
      } else {
        updateSession(session_id, { last_agent_used: "orchestrator" });
        appendHistory(session_id, "assistant", FILE_CHOICE_QUESTION);
        return NextResponse.json(
          applyGuardrails({
            request_id: requestId,
            agent_source: "orchestrator",
            status: "success",
            result: { summary_text: FILE_CHOICE_QUESTION, needs_file_choice: true },
            confidence_score: 0.5,
            processing_time_ms: Date.now() - startTime,
          })
        );
      }
    }

    // agent_hint: when the user tapped a specific agent tile on the hub,
    // the chat shell pins the intent so free-text classification can't
    // misroute the conversation. "orchestrator" (free-text entry) keeps
    // the classified intent. Emergency detection above always wins.
    if (agent_hint && agent_hint !== "orchestrator") {
      const HINTED_INTENTS: Record<string, Intent> = {
        triage: "symptom_triage",
        "geo-locator": "hospital_search",
        "auto-booking": "appointment_booking",
        "doctor-lookup": "doctor_lookup",
        // Track A direct agents normally hit their own endpoints, but map
        // their hints too in case a client routes them through here.
        "pharma-check": "drug_verification",
        "lingo-med": "lab_report",
        "care-sync": "prescription",
      };
      const hinted = HINTED_INTENTS[agent_hint as string];
      if (hinted) intent = hinted;
    }

    console.log(`[Orchestrator] Routing decision`, { requestId, classifiedIntent: classifyIntent(text), agentHint: agent_hint, finalIntent: intent });

    // Own-screen navigation: when the user is on the Orchestrator's own
    // free-text screen (no specific tile hint) and the intent maps to a real
    // agent screen, return a navigation instruction instead of processing
    // in place. A specific tile's agent_hint (user already on the right
    // screen) keeps the current in-place behavior below.
    const isOwnScreen = !agent_hint || agent_hint === "orchestrator";
    const navigationTarget = INTENT_TO_AGENT_SCREEN[intent];
    if (isOwnScreen && navigationTarget) {
      console.log(`[Orchestrator] Navigating to agent screen`, { requestId, intent, navigationTarget });
      updateSession(session_id, { last_agent_used: "orchestrator" });
      return NextResponse.json(
        applyGuardrails({
          request_id: requestId,
          agent_source: "orchestrator",
          status: "success",
          result: {
            action: "navigate",
            target_agent_id: navigationTarget,
            carry_text: text,
            summary_text: "Let me take you there...",
          },
          confidence_score: 0.8,
          processing_time_ms: Date.now() - startTime,
        })
      );
    }

    switch (intent) {
      case "symptom_triage":
        // Symptom-based routing — always chains through Triage → GeoLocator.
        return await handleTriageChain(
          text,
          requestId,
          session_id,
          latitude,
          longitude,
          province,
          startTime
        );

      case "hospital_search": {
        if (agent_hint === "geo-locator") {
          console.log(`[Orchestrator] agent_hint=geo-locator — bypassing Triage`, { requestId, text });

          if (latitude == null || longitude == null) {
            return NextResponse.json(
              applyErrorGuardrail({
                request_id: requestId,
                agent_source: "geo-locator",
                error_code: "LOCATION_REQUIRED",
                error_message: "Please share your location to find nearby hospitals.",
                processing_time_ms: Date.now() - startTime,
              }),
              { status: 400 }
            );
          }

          // ── Decide HOW to sort ──
          //  • answer to our "rating or nearest?" question  → use that answer
          //  • heart / cardiology request                   → nearest (time-critical)
          //  • user already said nearest / best             → use it
          //  • otherwise                                    → ask the user
          const pending = getOrCreateSession(session_id).pending_geo_query;
          const answer = pending ? parseGeoChoice(text) : null;
          let rankingStrategy: GeoStrategy;
          let department: string | undefined;
          if (pending && answer) {
            rankingStrategy = answer;
            department = pending.department ?? undefined;
          } else {
            department = findSpecialty(text, false)?.canonical;
            const stated = detectLocationPreference(text);
            if (department === "Cardiology") {
              rankingStrategy = "nearest";
            } else if (stated !== "balanced") {
              rankingStrategy = stated;
            } else {
              updateSession(session_id, {
                last_agent_used: "geo-locator",
                pending_geo_query: { department: department ?? null, text },
              });
              appendHistory(session_id, "assistant", GEO_CHOICE_QUESTION);
              return NextResponse.json(
                applyGuardrails({
                  request_id: requestId,
                  agent_source: "geo-locator",
                  status: "success",
                  result: { summary_text: GEO_CHOICE_QUESTION },
                  confidence_score: 0.5,
                  processing_time_ms: Date.now() - startTime,
                })
              );
            }
          }
          const geoResult = await executeGeoLocate(latitude, longitude, "hospital", requestId, rankingStrategy, department);
          updateSession(session_id, { last_agent_used: "geo-locator", pending_geo_query: null });

          console.log(`[Orchestrator] GeoLocator direct result`, {
            requestId, rankingStrategy, department, facilitiesFound: geoResult.facilities?.length ?? 0,
          });

          return NextResponse.json(
            applyGuardrails({
              request_id: requestId,
              agent_source: "geo-locator",
              status: "success",
              result: geoResult,
              confidence_score: geoResult.confidence,
              processing_time_ms: Date.now() - startTime,
            })
          );
        }

        // Free-text hospital_search (no tile tap) still chains through Triage,
        // since the user may have typed an actual symptom.
        return await handleTriageChain(text, requestId, session_id, latitude, longitude, province, startTime);
      }

      case "appointment_booking": {
        console.log(`[Orchestrator] Appointment booking requested — not live yet`, { requestId, text });
        updateSession(session_id, { last_agent_used: "auto-booking" });
        return NextResponse.json(
          applyGuardrails({
            request_id: requestId,
            agent_source: "auto-booking",
            status: "success",
            result: {
              summary_text:
                "Appointment booking is currently under active development and testing. " +
                "For now, you can look up a doctor's hospital and timings, or find the " +
                "nearest open hospital and contact them directly.",
            },
            confidence_score: 1,
            processing_time_ms: Date.now() - startTime,
          })
        );
      }

      case "doctor_lookup": {
        console.log(`[Orchestrator] Doctor lookup requested`, { requestId, text });
        try {
          // Conversation + search run in-process (no extra HTTP hop, no second timeout).
          const turn = await runDoctorTurn(text, getDoctorState(session_id), Date.now());
          setDoctorState(session_id, turn.nextState);
          appendHistory(session_id, "assistant", turn.reply_text);
          updateSession(session_id, { last_agent_used: "doctor-lookup" });
          return NextResponse.json(
            applyGuardrails({
              request_id: requestId,
              agent_source: "doctor-lookup",
              status: "success",
              result:
                turn.kind === "result" && turn.result
                  ? turn.result
                  : { summary_text: turn.reply_text },
              confidence_score: turn.kind === "result" ? 0.8 : 0.3,
              processing_time_ms: Date.now() - startTime,
            })
          );
        } catch (error) {
          console.error(`[Orchestrator] Doctor lookup failed`, { requestId, error });
          return NextResponse.json(
            applyErrorGuardrail({
              request_id: requestId,
              agent_source: "doctor-lookup",
              error_code: "ROUTING_FAILED",
              error_message: "Could not complete the doctor search. Please try again.",
              processing_time_ms: Date.now() - startTime,
            }),
            { status: 500 }
          );
        }
      }

      case "drug_verification":
      case "lab_report":
      case "prescription":
        // These require an uploaded image/PDF, which this text-only entry point
        // doesn't carry. The real homepage (PDF 4) should route file uploads
        // directly to the matching Track A endpoint.
        return NextResponse.json(
          applyErrorGuardrail({
            request_id: requestId,
            agent_source: "orchestrator",
            error_code: "REQUIRES_FILE_UPLOAD",
            error_message: `This request needs an uploaded image or PDF. Please use the ${intent.replace("_", " ")} upload option.`,
            processing_time_ms: Date.now() - startTime,
          }),
          { status: 400 }
        );

      case "unknown":
      default: {
        // ── Fallback assistant (Section E) ──
        const fallback = await generateFallbackResponse(
          text,
          session.conversation_history
        );

        appendHistory(session_id, "assistant", fallback.summary_text);
        updateSession(session_id, { last_agent_used: "fallback-assistant" });

        return NextResponse.json(
          applyGuardrails({
            request_id: requestId,
            agent_source: "orchestrator",
            status: "success",
            result: fallback,
            confidence_score: 0.4,
            processing_time_ms: Date.now() - startTime,
          })
        );
      }
    }
  } catch (error) {
    return NextResponse.json(
      applyErrorGuardrail({
        request_id: requestId,
        agent_source: "orchestrator",
        error_code: "AGENT_ERROR",
        error_message: error instanceof Error ? error.message : "Unknown error",
        processing_time_ms: Date.now() - startTime,
      }),
      { status: 500 }
    );
  }
}
