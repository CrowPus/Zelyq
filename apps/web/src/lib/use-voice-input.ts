import { useEffect, useRef, useState } from "react";
import { t } from "./i18n";
import { preferredRecordingMimeType } from "./voice";

export type VoiceState = "idle" | "requesting" | "recording" | "transcribing";

const MAX_RECORDING_MS = 2 * 60 * 1000;

/**
 * Speak instead of typing: record from the microphone, send the audio to be written out, and
 * hand back the text. The caller decides where the words go and which address transcribes them
 * (an app's, or the team's before there is an app).
 */
export function useVoiceInput({
  transcribe,
  onText,
}: {
  transcribe(input: { mimeType: string; data: string }): Promise<{ text: string }>;
  onText(text: string): void;
}) {
  const [state, setState] = useState<VoiceState>("idle");
  const [error, setError] = useState<string | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const timerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  // The latest callbacks, so a recording that ends after a re-render uses them.
  const callbacks = useRef({ transcribe, onText });
  callbacks.current = { transcribe, onText };

  function release() {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = null;
    for (const track of streamRef.current?.getTracks() ?? []) track.stop();
    streamRef.current = null;
    recorderRef.current = null;
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      const recorder = recorderRef.current;
      if (recorder) {
        recorder.ondataavailable = null;
        recorder.onstop = null;
        if (recorder.state === "recording") recorder.stop();
      }
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      for (const track of streamRef.current?.getTracks() ?? []) track.stop();
    };
  }, []);

  async function start() {
    setError(null);
    if (typeof window !== "undefined" && !window.isSecureContext) {
      setError(
        t(
          "Voice input needs a secure connection. Open Zelyq over HTTPS — browsers block the microphone on plain http:// addresses.",
        ),
      );
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      setError(t("Voice input is not supported by this browser."));
      return;
    }
    setState("requesting");
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (!mountedRef.current) {
        for (const track of stream.getTracks()) track.stop();
        return;
      }
      streamRef.current = stream;
      const mimeType = preferredRecordingMimeType();
      const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
      const chunks: Blob[] = [];
      recorderRef.current = recorder;
      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) chunks.push(event.data);
      };
      recorder.onerror = () => {
        recorder.onstop = null;
        release();
        if (!mountedRef.current) return;
        setState("idle");
        setError(t("The browser could not record from the microphone."));
      };
      recorder.onstop = () => {
        const type = recorder.mimeType || chunks[0]?.type || mimeType || "audio/webm";
        const audio = new Blob(chunks, { type });
        release();
        if (!mountedRef.current) return;
        if (audio.size === 0) {
          setState("idle");
          setError(t("No audio was recorded. Try again and speak after recording starts."));
          return;
        }
        setState("transcribing");
        void import("./base64")
          .then(({ fileToBase64 }) => fileToBase64(audio))
          .then((data) => callbacks.current.transcribe({ mimeType: type, data }))
          .then(({ text }) => {
            if (!mountedRef.current) return;
            setState("idle");
            if (text.trim()) callbacks.current.onText(text.trim());
          })
          .catch((caught: unknown) => {
            if (!mountedRef.current) return;
            setState("idle");
            setError(caught instanceof Error ? caught.message : t("Could not transcribe audio."));
          });
      };
      recorder.start(250);
      setState("recording");
      timerRef.current = window.setTimeout(() => {
        if (recorder.state === "recording") recorder.stop();
      }, MAX_RECORDING_MS);
    } catch (caught) {
      release();
      setState("idle");
      setError(
        caught instanceof DOMException && caught.name === "NotAllowedError"
          ? t("Microphone access was denied. Allow it in your browser settings and try again.")
          : t("Could not access the microphone."),
      );
    }
  }

  function stop() {
    if (recorderRef.current?.state === "recording") recorderRef.current.stop();
  }

  return { state, error, start, stop };
}
