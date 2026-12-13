/**
 * AgentChatShell.tsx — Reusable chat shell for all 7 agent screens.
 *
 * Extracts the chat logic (state, scroll-to-bottom, send handler, consent
 * gate, mic) into one component so all 7 chat screens (6 agents + orchestrator)
 * share it instead of duplicating it.
 *
 * Payload contract (matches the real API routes):
 *   - Direct agents (Track A): session_id, text, media_base64, image_base64
 *     (both media fields are sent; each route reads the one it expects)
 *   - Orchestrator: session_id, text, latitude, longitude, agent_hint
 *     (agent_hint lets the Orchestrator skip classification when the user
 *      tapped a specific tile instead of typing free text)
 *
 * Brand palette:
 *   - Kelly Green (#00ACB1) user bubbles + send button
 *   - Mint (#87E4DB) "Thinking..." state
 *   - G2 (#FAFCFC) shell background
 */

"use client";

import { useState, useRef, useEffect } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { ArrowLeft } from "lucide-react";
import { v4 as uuidv4 } from "uuid";
import { useConsentGate } from "@/lib/consent/useConsentGate";
import ConsentModal from "@/components/consent/ConsentModal";
import VoiceInputMic from "@/components/voice/VoiceInputMic";
import type { VoiceRecording } from "@/lib/voice/recorder";
import ChatFileUpload from "./ChatFileUpload";
import ResultRenderer from "@/components/results/ResultRenderer";
import type { AgentConfig } from "@/lib/agents/agentConfig";
import { useLanguage } from "@/lib/i18n/LanguageContext";
import { UI_STRINGS } from "@/lib/i18n/translations";

// ─── Types ──────────────────────────────────────────────────────────────────

interface FilePayload {
  base64: string;
  name: string;
  mimeType: string;
}

/** Key used to carry an uploaded file from the orchestrator screen to the agent screen. */
const PENDING_UPLOAD_KEY = "sehat_pending_upload";

interface Turn {
  type: "user" | "response";
  text?: string;
  fileName?: string;
  /** Short-lived status bubble (e.g. "Getting your location…") — removed on retry. */
  transient?: boolean;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  response?: any;
}

// ─── Disclaimer rendering ──────────────────────────────────────────────────

/**
 * The canonical guardrails disclaimer text already opens with a ⚕️ glyph —
 * strip it when rendering behind our own indicator so it isn't shown twice.
 */
function formatDisclaimerText(text: string): string {
  return text.replace(/^\u2695\uFE0F?\s*/, "");
}

// ─── Component ──────────────────────────────────────────────────────────────

export default function AgentChatShell({ agent }: { agent: AgentConfig }) {
  const router = useRouter();
  const { lang } = useLanguage();
  const t = UI_STRINGS[lang];
  const micConsent = useConsentGate("microphone");
  const locationConsent = useConsentGate("location");

  const [sessionId] = useState(() => uuidv4());
  const [inputText, setInputText] = useState("");
  const [isLoading, setIsLoading] = useState(false);
  const [turns, setTurns] = useState<Turn[]>([]);
  const [coords, setCoords] = useState<{
    latitude: number;
    longitude: number;
  } | null>(null);
  const [showMic, setShowMic] = useState(false);
  const [locationError, setLocationError] = useState<string | null>(null);
  // File chosen but not sent yet — the user can add a message first (like WhatsApp).
  const [pendingFile, setPendingFile] = useState<FilePayload | null>(null);
  // A message that needs the user's location: re-sent automatically once it arrives.
  const retryRef = useRef<{ text: string } | null>(null);

  const scrollRef = useRef<HTMLDivElement>(null);
  const Icon = agent.icon;

  // ── Auto-scroll to bottom on new turns ──
  useEffect(() => {
    scrollRef.current?.scrollTo({
      top: scrollRef.current.scrollHeight,
      behavior: "smooth",
    });
  }, [turns, isLoading]);

  // ── Prefill auto-send (navigated here from the Orchestrator with ?prefill=) ──
  // The ref guard makes the send idempotent — React StrictMode mounts effects
  // twice in development, which would otherwise send the message twice.
  const searchParams = useSearchParams();
  const prefillSentRef = useRef(false);

  useEffect(() => {
    const prefill = searchParams.get("prefill");
    if (prefill && !prefillSentRef.current) {
      prefillSentRef.current = true;
      // A file picked on the orchestrator screen travels with the user to this agent.
      let stash: (FilePayload & { text?: string }) | null = null;
      try {
        const raw = sessionStorage.getItem(PENDING_UPLOAD_KEY);
        if (raw) {
          stash = JSON.parse(raw);
          sessionStorage.removeItem(PENDING_UPLOAD_KEY);
        }
      } catch {
        stash = null;
      }
      if (stash && stash.base64 && agent.acceptsUpload) {
        handleSend(stash.text || prefill, {
          base64: stash.base64,
          name: stash.name,
          mimeType: stash.mimeType,
        });
      } else {
        handleSend(prefill);
      }
      // Clear the query param so refreshing the page doesn't re-send it.
      router.replace(`/agent/${agent.id}`);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ── Send message ──
  async function handleSend(
    text: string,
    file?: { base64: string; name: string; mimeType: string },
    isRetry = false
  ) {
    if (!text.trim() && !file) return;

    if (isRetry) {
      // Silent re-send (after the location arrived): no second user bubble.
      setTurns((t) => t.filter((x) => !x.transient));
    } else {
      setTurns((t) => [...t, { type: "user", text, fileName: file?.name }]);
    }
    setInputText("");
    setPendingFile(null);
    setShowMic(false);
    setIsLoading(true);

    try {
      const endpoint =
        agent.endpointMode === "direct"
          ? agent.directEndpoint!
          : "/api/orchestrator";

      // Direct agents (Track A) read media_base64; some consumers expect
      // image_base64 — send both so each route finds the field it wants.
      // Orchestrator is text-only but accepts agent_hint + coordinates.
      const body =
        agent.endpointMode === "direct"
          ? {
              session_id: sessionId,
              text,
              media_base64: file?.base64,
              image_base64: file?.base64,
            }
          : {
              session_id: sessionId,
              text,
              latitude: coords?.latitude,
              longitude: coords?.longitude,
              // Lets the Orchestrator skip classification when the user
              // tapped a specific tile instead of typing free text.
              agent_hint: agent.id,
              // The file itself stays in the browser; the server only needs
              // to know one is attached so it can pick the right agent.
              has_file: !!file,
            };

      const res = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await res.json();

      // The message needs the user's location, which has not arrived yet
      // (typical right after navigating here): wait for it, then re-send.
      const errCode = data?.error?.code ?? data?.error_code;
      if (errCode === "LOCATION_REQUIRED" && !coords) {
        retryRef.current = { text };
        setTurns((t) => [
          ...t.filter((x) => !x.transient),
          {
            type: "response",
            transient: true,
            response: {
              status: "success",
              agent_source: "orchestrator",
              result: { summary_text: "Getting your location…" },
            },
          },
        ]);
        setIsLoading(false);
        requestLocation();
        setTimeout(() => {
          if (retryRef.current) {
            // Location never arrived — show the original message so the user knows what to do.
            retryRef.current = null;
            setTurns((t) => [...t.filter((x) => !x.transient), { type: "response", response: data }]);
          }
        }, 12000);
        return;
      }

      // Emergency answered without hospitals because we had no location:
      // keep the banner on screen, fetch the location and re-send quietly.
      if (
        data?.agent_source === "emergency-escalation" &&
        data?.result?.location_missing &&
        !coords
      ) {
        retryRef.current = { text };
        requestLocation();
      }

      // Orchestrator navigation instruction — show a brief transitional
      // bubble, then route to the target agent's screen with the original
      // message carried over as ?prefill (auto-sent on arrival below).
      if (data?.result?.action === "navigate" && data.result.target_agent_id) {
        // Carry an attached file to the next screen (it is sent there with the message).
        if (file) {
          try {
            sessionStorage.setItem(
              PENDING_UPLOAD_KEY,
              JSON.stringify({
                base64: file.base64,
                name: file.name,
                mimeType: file.mimeType,
                text: data.result.carry_text,
              })
            );
          } catch {
            // Storage full/blocked — the user will have to attach it again there.
          }
        }
        setTurns((t) => [
          ...t,
          {
            type: "response",
            response: {
              status: "success",
              agent_source: "orchestrator",
              result: { summary_text: "Taking you there..." },
            },
          },
        ]);
        setIsLoading(false);
        setTimeout(() => {
          router.push(
            `/agent/${data.result.target_agent_id}?prefill=${encodeURIComponent(
              data.result.carry_text
            )}`
          );
        }, 500);
        return;
      }

      // The orchestrator could not tell which agent should get the file and asked:
      // keep the file so the user's answer (1 / 2 / 3) is sent together with it.
      if (file && data?.result?.needs_file_choice) {
        setPendingFile(file);
      }

      setTurns((t) => [...t, { type: "response", response: data }]);
    } catch {
      setTurns((t) => [
        ...t,
        {
          type: "response",
          response: {
            status: "error",
            error: { message: "Something went wrong. Please try again." },
          },
        },
      ]);
    } finally {
      setIsLoading(false);
    }
  }

  // ── Re-send a waiting message as soon as the location is available ──
  useEffect(() => {
    if (coords && retryRef.current) {
      const waiting = retryRef.current;
      retryRef.current = null;
      handleSend(waiting.text, undefined, true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [coords]);

  // ── Send what is typed (plus the attached file, if any) ──
  function sendCurrent() {
    const f = pendingFile ?? undefined;
    handleSend(inputText || (f ? `Sent ${f.name}` : ""), f);
  }

  // ── Geolocation error — shared by requestLocation and the auto-fire effect ──
  function handleLocationError(err: GeolocationPositionError) {
    console.log(`[Location] getCurrentPosition failed`, { code: err.code, message: err.message });
    setCoords(null);
    setLocationError(
      err.code === err.PERMISSION_DENIED
        ? "Location access is blocked. Check your browser's site settings and allow location, then try again."
        : "Couldn't get your location. Please try again."
    );
  }

  // ── Geolocation request — routed through consent layer ──
  function requestLocation() {
    if (!locationConsent.granted) {
      locationConsent.requestAccess();
      return;
    }
    if (!navigator.geolocation) return;
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setCoords({
          latitude: pos.coords.latitude,
          longitude: pos.coords.longitude,
        });
        setLocationError(null);
      },
      handleLocationError
    );
  }

  // ── Auto-fire geolocation once consent is granted ──
  useEffect(() => {
    if (locationConsent.granted && !coords) {
      navigator.geolocation?.getCurrentPosition(
        (pos) => {
          setCoords({
            latitude: pos.coords.latitude,
            longitude: pos.coords.longitude,
          });
          setLocationError(null);
        },
        handleLocationError
      );
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [locationConsent.granted]);

  // ── Voice recording handler ──
  // Track A (direct) agents keep the existing browser-transcript path — the
  // Gemini audio-understanding upgrade only applies to the Orchestrator's
  // own voice input path (endpointMode "orchestrator").
  async function handleRecordingReady(recording: VoiceRecording) {
    setShowMic(false);

    if (agent.endpointMode === "direct") {
      // Track A: unchanged — reuse the browser's own transcription as text.
      if (recording.transcriptText) {
        setInputText(recording.transcriptText);
        handleSend(recording.transcriptText);
      }
      return;
    }

    // Orchestrator: send the actual audio (not the browser's guess) to
    // /api/orchestrator/voice, which transcribes + translates it via Gemini
    // and relays the English text to the existing intent pipeline.
    setIsLoading(true);
    setTurns((t) => [...t, { type: "user", text: "🎙 Voice message" }]);
    try {
      const res = await fetch("/api/orchestrator/voice", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          session_id: sessionId,
          audio_base64: recording.audioBase64,
          audio_mime_type: recording.audioMimeType,
          latitude: coords?.latitude,
          longitude: coords?.longitude,
          agent_hint: agent.id,
        }),
      });
      const data = await res.json();

      // Same navigation handling as the text path — voice input on the
      // Orchestrator's own screen can still yield a navigate instruction.
      if (data?.result?.action === "navigate" && data.result.target_agent_id) {
        setTurns((t) => [
          ...t,
          {
            type: "response",
            response: {
              status: "success",
              agent_source: "orchestrator",
              result: { summary_text: "Taking you there..." },
            },
          },
        ]);
        setIsLoading(false);
        setTimeout(() => {
          router.push(
            `/agent/${data.result.target_agent_id}?prefill=${encodeURIComponent(
              data.result.carry_text
            )}`
          );
        }, 500);
        return;
      }

      setTurns((t) => [...t, { type: "response", response: data }]);
    } catch {
      setTurns((t) => [
        ...t,
        {
          type: "response",
          response: {
            status: "error",
            error: { message: "Something went wrong. Please try again." },
          },
        },
      ]);
    } finally {
      setIsLoading(false);
    }
  }

  return (
    <div className="flex flex-col h-[100dvh] bg-brand-g2">
      {/* ── Header — back button + agent icon + name ── */}
      <header
        className="flex-none bg-white border-b border-brand-g16 px-3 pb-3 flex items-center gap-2"
        style={{ paddingTop: "calc(env(safe-area-inset-top) + 12px)" }}
      >
        <button
          onClick={() => router.push("/")}
          aria-label="Back"
          className="min-w-[44px] min-h-[44px] flex items-center justify-center"
        >
          <ArrowLeft size={20} color="#015D67" />
        </button>
        <span
          className="w-8 h-8 rounded-lg flex items-center justify-center"
          style={{ backgroundColor: "#CAF0C1" }}
        >
          <Icon size={16} color="#015D67" />
        </span>
        <h1 className="text-base font-semibold text-brand-forest flex-1">
          {agent.name}
        </h1>
        {agent.endpointMode === "orchestrator" && !coords && (
          <button
            onClick={requestLocation}
            className="text-xs font-medium text-brand-kelly min-h-[44px] px-2"
          >
            {t.shareLocation}
          </button>
        )}
        {locationError && (
          <p className="text-xs text-red-600 mt-1">{locationError}</p>
        )}
      </header>

      {/* ── Scrollable conversation area ── */}
      <div ref={scrollRef} className="flex-1 overflow-y-auto px-4 py-4 space-y-3">
        {turns.length === 0 && (
          <div className="flex flex-col items-center justify-center mt-10 gap-4 px-4">
            <Icon size={72} color="#CAF0C1" strokeWidth={1.5} />
            <p
              className="text-sm text-brand-g40 text-center"
              dir={lang === "ur" ? "rtl" : "ltr"}
            >
              {lang === "ur" && agent.taglineUr ? agent.taglineUr : agent.tagline}
            </p>
            {agent.examplePrompts && agent.examplePrompts.length > 0 && (
              <div className="flex flex-wrap gap-2 justify-center">
                {(lang === "ur" && agent.examplePromptsUr ? agent.examplePromptsUr : agent.examplePrompts).map(
                  (prompt, i) => (
                    <button
                      key={i}
                      onClick={() => handleSend(prompt)}
                      dir={lang === "ur" ? "rtl" : "ltr"}
                      className="px-3 py-1.5 rounded-full text-xs font-medium border transition-colors"
                      style={{ borderColor: "#015D67", color: "#015D67" }}
                    >
                      {prompt}
                    </button>
                  )
                )}
              </div>
            )}
          </div>
        )}
        {turns.map((turn, i) =>
          turn.type === "user" ? (
            <div key={i} className="flex justify-end">
              <div
                className="text-white rounded-2xl rounded-tr-sm px-4 py-2 max-w-[85%] text-sm"
                style={{ backgroundColor: "#00ACB1" }}
              >
                {turn.fileName && (
                  <p className="text-xs opacity-80 mb-1">📎 {turn.fileName}</p>
                )}
                {turn.text}
              </div>
            </div>
          ) : (
            <div key={i} className="flex items-start gap-2">
              <span
                className="w-8 h-8 rounded-full flex items-center justify-center flex-shrink-0"
                style={{ backgroundColor: "#CAF0C1" }}
              >
                <Icon size={16} color="#015D67" />
              </span>
              <div className="max-w-[85%]">
                {turn.response?.result?.heard_text && (
                  <p className="text-xs text-brand-g56 italic mb-1">
                    Heard: "{turn.response.result.heard_text}"
                  </p>
                )}
                <ResultRenderer response={turn.response} />
                {/* Mandatory guardrails disclaimer — sits under every bot bubble */}
                {turn.response?.guardrails?.disclaimer_text && (
                  <p
                    dir="ltr"
                    className="mt-1.5 flex items-start gap-1.5 text-[11px] leading-snug text-brand-g56"
                  >
                    <span aria-hidden="true" className="flex-shrink-0">
                      ⚕️
                    </span>
                    <span>
                      {formatDisclaimerText(
                        turn.response.guardrails.disclaimer_text
                      )}
                    </span>
                  </p>
                )}
              </div>
            </div>
          )
        )}
        {isLoading && (
          <div className="flex justify-start">
            <div className="bg-white border border-brand-g16 rounded-2xl rounded-bl-sm px-4 py-3 flex items-center gap-1.5">
              <span className="w-2 h-2 rounded-full animate-bounce inline-block" style={{ backgroundColor: "#015D67", animationDelay: "0ms" }} />
              <span className="w-2 h-2 rounded-full animate-bounce inline-block" style={{ backgroundColor: "#015D67", animationDelay: "150ms" }} />
              <span className="w-2 h-2 rounded-full animate-bounce inline-block" style={{ backgroundColor: "#015D67", animationDelay: "300ms" }} />
            </div>
          </div>
        )}
      </div>

      {/* ── Voice input overlay (shown when mic is active) ── */}
      {showMic && micConsent.granted && (
        <div className="flex-none px-4 pb-2">
          <VoiceInputMic
            onRecordingReady={handleRecordingReady}
            onClear={() => setShowMic(false)}
            accentClass="bg-brand-kelly hover:bg-brand-forest"
            disabled={isLoading}
          />
        </div>
      )}

      {/* Microphone consent modal */}
      <ConsentModal
        feature="microphone"
        open={micConsent.modalOpen}
        onAccept={micConsent.onAccept}
        onDecline={micConsent.onDecline}
      />

      {/* Location consent modal */}
      <ConsentModal
        feature="location"
        open={locationConsent.modalOpen}
        onAccept={locationConsent.onAccept}
        onDecline={locationConsent.onDecline}
      />

      {/* ── Attached file chip — add a message, then press send ── */}
      {pendingFile && (
        <div className="flex-none bg-white border-t border-brand-g16 px-3 pt-2 flex items-center gap-2 text-xs text-brand-forest">
          {pendingFile.mimeType.startsWith("image/") && (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={`data:${pendingFile.mimeType};base64,${pendingFile.base64}`}
              alt=""
              className="w-10 h-10 rounded object-cover"
            />
          )}
          <span className="flex-1 min-w-0 truncate">📎 {pendingFile.name} — add a message, then press send</span>
          <button
            onClick={() => setPendingFile(null)}
            aria-label="Remove file"
            className="min-w-[32px] min-h-[32px] flex items-center justify-center text-base"
          >
            ✕
          </button>
        </div>
      )}

      {/* ── Sticky bottom input bar ── */}
      <div
        className="flex-none bg-white border-t border-brand-g16 px-3 pt-2 flex items-center gap-2"
        style={{ paddingBottom: "calc(env(safe-area-inset-bottom) + 8px)" }}
      >
        {agent.acceptsUpload && (
          <ChatFileUpload onFile={(f) => setPendingFile(f)} />
        )}
        <input
          value={inputText}
          onChange={(e) => setInputText(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && sendCurrent()}
          placeholder={
            pendingFile
              ? "Add a message about this file…"
              : lang === "ur" && agent.placeholderUr
              ? agent.placeholderUr
              : agent.placeholder
          }
          dir={lang === "ur" ? "rtl" : "ltr"}
          className="flex-1 min-w-0 border border-brand-g24 rounded-full px-4 min-h-[44px] text-sm"
        />
        {/* Mic toggle button */}
        <button
          onClick={() => {
            if (!micConsent.granted) {
              micConsent.requestAccess();
            } else {
              setShowMic(!showMic);
            }
          }}
          aria-label="Voice input"
          className={`rounded-full min-w-[44px] min-h-[44px] flex items-center justify-center text-lg transition-colors ${
            showMic
              ? "bg-brand-forest text-white"
              : "bg-brand-g8 text-brand-g72 hover:bg-brand-g16"
          }`}
        >
          🎤
        </button>
        {/* Send button */}
        <button
          onClick={() => sendCurrent()}
          disabled={isLoading}
          aria-label="Send"
          className="text-white rounded-full min-w-[44px] min-h-[44px] flex items-center justify-center disabled:opacity-50"
          style={{ backgroundColor: "#00ACB1" }}
        >
          →
        </button>
      </div>
    </div>
  );
}
