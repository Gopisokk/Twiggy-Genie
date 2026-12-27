'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { PreferredLanguage } from '@twiggy/shared';
import { apiFetch, ApiClientError } from '@/lib/api';

interface SpeechRecognitionInstance {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  onresult: (event: {
    resultIndex: number;
    results: ArrayLike<{
      isFinal: boolean;
      [idx: number]: { transcript: string };
    }>;
  }) => void;
  onerror: (event: { error?: string }) => void;
  onend: () => void;
  start: () => void;
  stop: () => void;
  abort: () => void;
}

export type TtsStatus = 'idle' | 'speaking' | 'paused';
export type VoiceErrorCode =
  | 'permission'
  | 'network'
  | 'no-speech'
  | 'unsupported'
  | 'audio'
  | 'quota'
  | 'rate-limit'
  | 'duration'
  | 'size'
  | 'server-stt'
  | null;

interface VoiceStatusResponse {
  serverSttAvailable: boolean;
  primaryProvider?: string | null;
  provider: string | null;
  model?: string | null;
  fallbackAvailable?: boolean;
  fallbackProvider?: string | null;
  maxFileSizeBytes?: number;
  maxDurationSeconds?: number;
}

interface TranscribeResponse {
  transcript: string;
  provider: string;
  model?: string;
  fallbackUsed?: boolean;
  notice?: string | null;
}

const TTS_ENABLED_STORAGE_KEY = 'twiggy_genie_tts_enabled';

const PREFERRED_MEDIA_RECORDER_MIME_TYPES = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/ogg;codecs=opus',
  'audio/ogg',
  'audio/mp4',
] as const;

export function selectSupportedMediaRecorderMimeType(
  mediaRecorderCtor?: { isTypeSupported?: (mime: string) => boolean },
): string | undefined {
  const ctor =
    mediaRecorderCtor ??
    (typeof MediaRecorder !== 'undefined' ? MediaRecorder : undefined);
  if (!ctor || typeof ctor.isTypeSupported !== 'function') {
    return undefined;
  }
  for (const candidate of PREFERRED_MEDIA_RECORDER_MIME_TYPES) {
    try {
      if (ctor.isTypeSupported(candidate)) {
        return candidate;
      }
    } catch {
      // ignore unsupported query errors
    }
  }
  return undefined;
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

/**
 * Strictly free voice capture priority:
 *   1) Groq Free API (whisper-large-v3-turbo) via authenticated /api/voice/transcribe
 *   2) Self-hosted Faster-Whisper via STT_API_URL (automatic backend fallback on Groq 429/outage)
 *   3) Browser Web Speech API (client-side fallback when server STT is absent/unavailable)
 * Never calls paid OpenAI/Google/Sarvam STT and never bypasses explicit order confirmation.
 */
export function useVoiceMode(
  speechLang: 'en-IN' | 'hi-IN' = 'en-IN',
  sttLanguage: PreferredLanguage = 'english',
) {
  const [recognitionSupported, setRecognitionSupported] = useState(false);
  const [mediaRecorderSupported, setMediaRecorderSupported] = useState(false);
  const [serverSttAvailable, setServerSttAvailable] = useState(false);
  const [serverSttProvider, setServerSttProvider] = useState<string | null>(null);
  const [serverSttModel, setServerSttModel] = useState<string | null>(null);
  const [serverFallbackAvailable, setServerFallbackAvailable] = useState(false);
  const [maxFileSizeBytes, setMaxFileSizeBytes] = useState(5 * 1024 * 1024);
  const [maxDurationSeconds, setMaxDurationSeconds] = useState(60);
  const [lastUsedProvider, setLastUsedProvider] = useState<string | null>(null);
  const [voiceModeNotice, setVoiceModeNotice] = useState<string | null>(null);
  const [ttsSupported, setTtsSupported] = useState(false);
  const [listening, setListening] = useState(false);
  const [serverRecording, setServerRecording] = useState(false);
  const [recordingSeconds, setRecordingSeconds] = useState(0);
  const [transcribingServer, setTranscribingServer] = useState(false);
  const [interimTranscript, setInterimTranscript] = useState('');
  const [editableTranscript, setEditableTranscript] = useState('');
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const [voiceErrorCode, setVoiceErrorCode] = useState<VoiceErrorCode>(null);
  const [ttsEnabled, setTtsEnabledState] = useState(true);
  const [ttsStatus, setTtsStatus] = useState<TtsStatus>('idle');

  const ttsEnabledRef = useRef(true);
  const recognitionRef = useRef<SpeechRecognitionInstance | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  const recordingStartRef = useRef<number>(0);
  const recordingTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const sttAbortRef = useRef<AbortController | null>(null);
  const micStartLockRef = useRef(false);
  const discardRequestedRef = useRef(false);
  const unmountedRef = useRef(false);
  const recordingSessionIdRef = useRef(0);
  const transcribingServerRef = useRef(false);
  const serverSttAvailableRef = useRef(false);
  const mediaRecorderSupportedRef = useRef(false);
  const maxFileSizeRef = useRef(5 * 1024 * 1024);
  const maxDurationRef = useRef(60);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const w = window as unknown as {
      SpeechRecognition?: new () => SpeechRecognitionInstance;
      webkitSpeechRecognition?: new () => SpeechRecognitionInstance;
    };
    const recOk = Boolean(w.SpeechRecognition || w.webkitSpeechRecognition);
    const mrOk =
      typeof MediaRecorder !== 'undefined' && Boolean(navigator.mediaDevices?.getUserMedia);
    setRecognitionSupported(recOk);
    setMediaRecorderSupported(mrOk);
    mediaRecorderSupportedRef.current = mrOk;
    setTtsSupported('speechSynthesis' in window);
    try {
      const savedTts = window.localStorage.getItem(TTS_ENABLED_STORAGE_KEY);
      if (savedTts === 'false') {
        ttsEnabledRef.current = false;
        setTtsEnabledState(false);
      } else if (savedTts === 'true') {
        ttsEnabledRef.current = true;
        setTtsEnabledState(true);
      }
    } catch {
      // ignore storage access errors in restricted webviews
    }

    // Probe authenticated-free backend STT status so priority order matches Groq -> Faster-Whisper -> Browser
    void apiFetch<VoiceStatusResponse>('/api/voice/status')
      .then((res) => {
        const available = Boolean(res.serverSttAvailable);
        setServerSttAvailable(available);
        serverSttAvailableRef.current = available;
        setServerSttProvider(res.provider ?? res.primaryProvider ?? null);
        setServerSttModel(res.model ?? null);
        setServerFallbackAvailable(Boolean(res.fallbackAvailable));
        if (typeof res.maxFileSizeBytes === 'number' && res.maxFileSizeBytes > 0) {
          setMaxFileSizeBytes(res.maxFileSizeBytes);
          maxFileSizeRef.current = res.maxFileSizeBytes;
        }
        if (typeof res.maxDurationSeconds === 'number' && res.maxDurationSeconds > 0) {
          setMaxDurationSeconds(res.maxDurationSeconds);
          maxDurationRef.current = res.maxDurationSeconds;
        }
      })
      .catch(() => {
        setServerSttAvailable(false);
        serverSttAvailableRef.current = false;
      });
  }, []);

  const clearVoiceError = useCallback(() => {
    setVoiceError(null);
    setVoiceErrorCode(null);
  }, []);

  const clearRecordingTimer = useCallback(() => {
    if (recordingTimerRef.current) {
      clearInterval(recordingTimerRef.current);
      recordingTimerRef.current = null;
    }
  }, []);

  const releaseMicStream = useCallback(() => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
  }, []);

  const stopListening = useCallback(() => {
    if (recognitionRef.current) {
      const rec = recognitionRef.current;
      recognitionRef.current = null;
      try {
        rec.stop();
      } catch {
        // ignore stop errors
      }
    }
    micStartLockRef.current = false;
    setListening(false);
    setInterimTranscript('');
  }, []);

  const stopServerRecording = useCallback(() => {
    clearRecordingTimer();
    const rec = recorderRef.current;
    if (!rec) return;
    discardRequestedRef.current = false;
    recorderRef.current = null;
    if (rec.state !== 'inactive') {
      try {
        rec.stop();
      } catch {
        releaseMicStream();
        setServerRecording(false);
      }
    }
  }, [clearRecordingTimer, releaseMicStream]);

  // Discard cancels active capture AND aborts any pending STT upload without ever transcribing
  const discardVoice = useCallback(() => {
    discardRequestedRef.current = true;
    recordingSessionIdRef.current += 1;
    clearRecordingTimer();

    if (sttAbortRef.current) {
      const activeAbort = sttAbortRef.current;
      sttAbortRef.current = null;
      activeAbort.abort();
    }

    if (recognitionRef.current) {
      const recog = recognitionRef.current;
      recognitionRef.current = null;
      recog.onresult = () => {};
      recog.onerror = () => {};
      recog.onend = () => {};
      try {
        recog.abort();
      } catch {
        // ignore abort errors
      }
    }

    if (recorderRef.current) {
      const rec = recorderRef.current;
      recorderRef.current = null;
      rec.ondataavailable = null;
      rec.onstop = null;
      if (rec.state !== 'inactive') {
        try {
          rec.stop();
        } catch {
          // ignore stop errors
        }
      }
    }

    audioChunksRef.current = [];
    releaseMicStream();
    micStartLockRef.current = false;
    transcribingServerRef.current = false;

    if (!unmountedRef.current) {
      setListening(false);
      setServerRecording(false);
      setTranscribingServer(false);
      setRecordingSeconds(0);
      setInterimTranscript('');
      setEditableTranscript('');
      setVoiceModeNotice(null);
      clearVoiceError();
    }
  }, [clearRecordingTimer, clearVoiceError, releaseMicStream]);

  // Primary MediaRecorder capture -> POST /api/voice/transcribe (Groq Free -> Faster-Whisper fallback)
  const startServerRecording = useCallback(async () => {
    // Synchronous re-entrancy guard prevents concurrent getUserMedia / MediaRecorder starts
    if (
      unmountedRef.current ||
      micStartLockRef.current ||
      recorderRef.current ||
      recognitionRef.current ||
      transcribingServerRef.current
    ) {
      return;
    }
    micStartLockRef.current = true;
    discardRequestedRef.current = false;
    const sessionId = ++recordingSessionIdRef.current;
    clearVoiceError();

    if (!mediaRecorderSupportedRef.current) {
      micStartLockRef.current = false;
      setVoiceErrorCode('unsupported');
      setVoiceError(
        'Audio recording (MediaRecorder) is not supported in this browser. Type your request directly.',
      );
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (
        unmountedRef.current ||
        discardRequestedRef.current ||
        sessionId !== recordingSessionIdRef.current
      ) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }

      streamRef.current = stream;
      audioChunksRef.current = [];

      const preferredMimeType = selectSupportedMediaRecorderMimeType();
      const recorder = preferredMimeType
        ? new MediaRecorder(stream, { mimeType: preferredMimeType })
        : new MediaRecorder(stream);
      recorderRef.current = recorder;
      recordingStartRef.current = Date.now();
      setRecordingSeconds(0);

      recorder.ondataavailable = (ev) => {
        if (
          discardRequestedRef.current ||
          unmountedRef.current ||
          sessionId !== recordingSessionIdRef.current
        ) {
          return;
        }
        if (ev.data.size > 0) audioChunksRef.current.push(ev.data);
      };

      recorder.onstop = () => {
        clearRecordingTimer();
        releaseMicStream();
        if (recorderRef.current === recorder) {
          recorderRef.current = null;
        }
        micStartLockRef.current = false;

        const chunks = audioChunksRef.current;
        audioChunksRef.current = [];

        if (
          discardRequestedRef.current ||
          unmountedRef.current ||
          sessionId !== recordingSessionIdRef.current
        ) {
          if (!unmountedRef.current) {
            setServerRecording(false);
            setRecordingSeconds(0);
          }
          return;
        }

        setServerRecording(false);
        const durationMs = Math.max(0, Date.now() - recordingStartRef.current);
        const resolvedMime =
          (recorder.mimeType || chunks[0]?.type || preferredMimeType || '')
            .split(';')[0]
            ?.trim() || 'audio/webm';
        const blob = new Blob(chunks, { type: resolvedMime });

        if (blob.size < 200) {
          setVoiceErrorCode('no-speech');
          setVoiceError(
            'Recorded audio clip was empty or too short. Hold/speak clearly and try again.',
          );
          return;
        }
        if (blob.size > maxFileSizeRef.current) {
          setVoiceErrorCode('size');
          setVoiceError(
            `Recording exceeded the ${Math.round(maxFileSizeRef.current / (1024 * 1024))} MB limit. Record a shorter message.`,
          );
          return;
        }

        const abortController = new AbortController();
        sttAbortRef.current = abortController;
        transcribingServerRef.current = true;
        setTranscribingServer(true);

        void (async () => {
          try {
            const buf = await blob.arrayBuffer();
            if (
              unmountedRef.current ||
              discardRequestedRef.current ||
              abortController.signal.aborted ||
              sessionId !== recordingSessionIdRef.current
            ) {
              return;
            }
            const audioBase64 = arrayBufferToBase64(buf);
            const res = await apiFetch<TranscribeResponse>('/api/voice/transcribe', {
              method: 'POST',
              signal: abortController.signal,
              body: JSON.stringify({
                audioBase64,
                mimeType: blob.type || resolvedMime,
                language: sttLanguage,
                durationMs,
              }),
            });
            if (
              unmountedRef.current ||
              discardRequestedRef.current ||
              abortController.signal.aborted ||
              sessionId !== recordingSessionIdRef.current
            ) {
              return;
            }
            setLastUsedProvider(
              res.model ? `${res.provider} (${res.model})` : res.provider,
            );
            setVoiceModeNotice(res.notice ?? null);
            if (res.transcript.trim()) {
              setEditableTranscript((prev) =>
                prev ? `${prev} ${res.transcript.trim()}` : res.transcript.trim(),
              );
            } else {
              setVoiceErrorCode('no-speech');
              setVoiceError(
                'No clear speech recognized (silent or noisy audio). Please retry or edit text manually.',
              );
            }
          } catch (err) {
            if (
              unmountedRef.current ||
              discardRequestedRef.current ||
              abortController.signal.aborted ||
              sessionId !== recordingSessionIdRef.current ||
              (err instanceof DOMException && err.name === 'AbortError')
            ) {
              return;
            }
            if (err instanceof ApiClientError) {
              if (err.code === 'STT_QUOTA_EXCEEDED') {
                setVoiceErrorCode('quota');
              } else if (err.code === 'STT_RATE_LIMITED') {
                setVoiceErrorCode('rate-limit');
              } else if (err.code === 'STT_DURATION_EXCEEDED') {
                setVoiceErrorCode('duration');
              } else if (err.code === 'STT_INVALID_AUDIO_SIZE') {
                setVoiceErrorCode('size');
              } else if (err.code === 'STT_EMPTY_AUDIO') {
                setVoiceErrorCode('no-speech');
              } else {
                setVoiceErrorCode('server-stt');
              }
              setVoiceError(err.message);
            } else {
              setVoiceErrorCode('server-stt');
              setVoiceError(
                'Voice transcription failed (separate from Genie LLM chat). Your cart and chat are preserved.',
              );
            }
          } finally {
            if (sttAbortRef.current === abortController) {
              sttAbortRef.current = null;
            }
            if (sessionId === recordingSessionIdRef.current) {
              transcribingServerRef.current = false;
              if (!unmountedRef.current) {
                setTranscribingServer(false);
              }
            }
          }
        })();
      };

      recorder.start();
      setServerRecording(true);
      setVoiceModeNotice(
        `Recording via ${serverSttProvider ?? 'server STT'}${serverSttModel ? ` (${serverSttModel})` : ''} for ${speechLang} — max ${maxDurationRef.current}s.`,
      );

      recordingTimerRef.current = setInterval(() => {
        const elapsed = Math.floor((Date.now() - recordingStartRef.current) / 1000);
        setRecordingSeconds(elapsed);
        if (elapsed >= maxDurationRef.current) {
          setVoiceModeNotice(
            `Reached ${maxDurationRef.current}s recording cap — stopping and transcribing automatically.`,
          );
          stopServerRecording();
        }
      }, 250);
    } catch {
      clearRecordingTimer();
      releaseMicStream();
      recorderRef.current = null;
      if (sessionId === recordingSessionIdRef.current) {
        micStartLockRef.current = false;
      }
      if (!unmountedRef.current && !discardRequestedRef.current) {
        setVoiceErrorCode('permission');
        setVoiceError(
          'Microphone access was denied or unavailable. Grant mic permission in browser settings, then retry.',
        );
      }
    }
  }, [
    clearRecordingTimer,
    clearVoiceError,
    releaseMicStream,
    serverSttModel,
    serverSttProvider,
    speechLang,
    stopServerRecording,
    sttLanguage,
  ]);

  // Fallback #3: Browser Web Speech API (used when server STT is absent/exhausted or explicitly selected)
  const startBrowserDictation = useCallback(async () => {
    if (
      unmountedRef.current ||
      micStartLockRef.current ||
      recorderRef.current ||
      recognitionRef.current ||
      transcribingServerRef.current
    ) {
      return;
    }
    micStartLockRef.current = true;
    discardRequestedRef.current = false;
    const sessionId = ++recordingSessionIdRef.current;
    clearVoiceError();

    if (!recognitionSupported || typeof window === 'undefined') {
      micStartLockRef.current = false;
      setVoiceErrorCode('unsupported');
      setVoiceError(
        'Browser speech recognition is unavailable here. Use Google Chrome / Microsoft Edge, configure Groq Free or Faster-Whisper STT on the server, or type manually.',
      );
      return;
    }

    if (navigator.mediaDevices?.getUserMedia) {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        stream.getTracks().forEach((t) => t.stop());
      } catch {
        if (sessionId === recordingSessionIdRef.current) {
          micStartLockRef.current = false;
        }
        if (!unmountedRef.current && !discardRequestedRef.current) {
          setVoiceErrorCode('permission');
          setVoiceError(
            'Microphone access was denied or no microphone was found. Please grant mic permission and retry.',
          );
        }
        return;
      }
    }

    if (
      unmountedRef.current ||
      discardRequestedRef.current ||
      sessionId !== recordingSessionIdRef.current
    ) {
      return;
    }

    const w = window as unknown as {
      SpeechRecognition?: new () => SpeechRecognitionInstance;
      webkitSpeechRecognition?: new () => SpeechRecognitionInstance;
    };
    const Recognition = w.SpeechRecognition ?? w.webkitSpeechRecognition;
    if (!Recognition) {
      micStartLockRef.current = false;
      return;
    }

    const rec = new Recognition();
    rec.lang = speechLang;
    rec.interimResults = true;
    rec.continuous = false;
    recognitionRef.current = rec;
    setListening(true);
    setLastUsedProvider(`browser-speech (${speechLang})`);
    setInterimTranscript('');

    rec.onresult = (event) => {
      if (
        discardRequestedRef.current ||
        unmountedRef.current ||
        sessionId !== recordingSessionIdRef.current
      ) {
        return;
      }
      let interim = '';
      let finalChunk = '';
      for (let i = event.resultIndex; i < event.results.length; i += 1) {
        const res = event.results[i];
        const txt = res?.[0]?.transcript ?? '';
        if (res?.isFinal) {
          finalChunk += txt;
        } else {
          interim += txt;
        }
      }
      setInterimTranscript(interim.trim());
      if (finalChunk.trim()) {
        // Preserve spoken Hindi/Devanagari or Hinglish verbatim without forced translation
        setEditableTranscript((prev) =>
          prev ? `${prev} ${finalChunk.trim()}` : finalChunk.trim(),
        );
      }
    };

    rec.onerror = (event) => {
      const code = event?.error ?? 'unknown';
      if (sessionId === recordingSessionIdRef.current) {
        micStartLockRef.current = false;
      }
      if (unmountedRef.current || discardRequestedRef.current) return;
      setListening(false);
      if (code === 'network') {
        setVoiceErrorCode('network');
        setVoiceError(
          `Browser speech recognition (${speechLang}) could not reach its speech service (network error — common in embedded webviews or Brave). Configure free Groq Whisper (GROQ_API_KEY) or Faster-Whisper (scripts/local-stt-server.py), or type/edit below.`,
        );
      } else if (code === 'not-allowed' || code === 'service-not-allowed') {
        setVoiceErrorCode('permission');
        setVoiceError(
          'Microphone permission denied. Allow microphone access in browser site settings, then retry.',
        );
      } else if (code === 'no-speech') {
        setVoiceErrorCode('no-speech');
        setVoiceError(
          'No speech detected. Speak clearly closer to the mic, retry, or type manually.',
        );
      } else if (code === 'audio-capture') {
        setVoiceErrorCode('audio');
        setVoiceError('No working microphone input device detected.');
      } else if (code === 'language-not-supported') {
        setVoiceErrorCode('unsupported');
        setVoiceError(
          `Selected browser voice locale (${speechLang}) is unsupported. Switch to server STT or en-IN.`,
        );
      } else if (code !== 'aborted') {
        setVoiceErrorCode('audio');
        setVoiceError(`Browser speech recognition stopped (${code}). Retry or edit manually.`);
      }
    };

    rec.onend = () => {
      if (recognitionRef.current === rec) {
        recognitionRef.current = null;
      }
      if (sessionId === recordingSessionIdRef.current) {
        micStartLockRef.current = false;
      }
      if (!unmountedRef.current) {
        setListening(false);
        setInterimTranscript('');
      }
    };

    try {
      rec.start();
    } catch {
      recognitionRef.current = null;
      if (sessionId === recordingSessionIdRef.current) {
        micStartLockRef.current = false;
      }
      if (!unmountedRef.current) {
        setListening(false);
        setVoiceErrorCode('audio');
        setVoiceError('Could not start browser speech recognizer. Retry or type manually.');
      }
    }
  }, [clearVoiceError, recognitionSupported, speechLang]);

  // Unified entry point following strict free priority:
  //   Groq Free -> Faster-Whisper (server /api/voice/transcribe) -> Browser Web Speech API
  const startListening = useCallback(async () => {
    clearVoiceError();
    setVoiceModeNotice(null);
    if (serverSttAvailableRef.current && mediaRecorderSupportedRef.current) {
      await startServerRecording();
      return;
    }
    await startBrowserDictation();
  }, [clearVoiceError, startBrowserDictation, startServerRecording]);

  const setTtsEnabled = useCallback((value: boolean | ((prev: boolean) => boolean)) => {
    const next = typeof value === 'function' ? value(ttsEnabledRef.current) : value;
    ttsEnabledRef.current = next;
    setTtsEnabledState(next);
    if (typeof window !== 'undefined') {
      try {
        window.localStorage.setItem(TTS_ENABLED_STORAGE_KEY, String(next));
      } catch {
        // ignore storage access errors in restricted webviews
      }
      if (!next && 'speechSynthesis' in window) {
        try {
          window.speechSynthesis.cancel();
        } catch {
          // ignore speech cancellation errors
        }
        setTtsStatus('idle');
      }
    }
  }, []);

  const speak = useCallback(
    (text: string, overrideLang?: 'en-IN' | 'hi-IN') => {
      if (!ttsSupported || !ttsEnabledRef.current || typeof window === 'undefined') return;
      const clean = text.replace(/[*#`]/g, '').trim().slice(0, 600);
      if (!clean) return;
      try {
        window.speechSynthesis.cancel();
        const utterance = new SpeechSynthesisUtterance(clean);
        const hasDevanagari = /[\u0900-\u097F]/.test(clean);
        utterance.lang = overrideLang ?? (hasDevanagari ? 'hi-IN' : speechLang);
        utterance.onstart = () => setTtsStatus('speaking');
        utterance.onpause = () => setTtsStatus('paused');
        utterance.onresume = () => setTtsStatus('speaking');
        utterance.onend = () => setTtsStatus('idle');
        utterance.onerror = () => setTtsStatus('idle');
        window.speechSynthesis.speak(utterance);
        setTtsStatus('speaking');
      } catch {
        setTtsStatus('idle');
      }
    },
    [speechLang, ttsSupported],
  );

  const pauseSpeech = useCallback(() => {
    if (!ttsSupported || typeof window === 'undefined') return;
    window.speechSynthesis.pause();
    setTtsStatus('paused');
  }, [ttsSupported]);

  const resumeSpeech = useCallback(() => {
    if (!ttsSupported || typeof window === 'undefined') return;
    window.speechSynthesis.resume();
    setTtsStatus('speaking');
  }, [ttsSupported]);

  const stopSpeech = useCallback(() => {
    if (!ttsSupported || typeof window === 'undefined') return;
    window.speechSynthesis.cancel();
    setTtsStatus('idle');
  }, [ttsSupported]);

  useEffect(() => {
    unmountedRef.current = false;
    const handlePageHide = () => {
      unmountedRef.current = true;
      discardVoice();
      if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
        window.speechSynthesis.cancel();
      }
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('pagehide', handlePageHide);
    }
    return () => {
      if (typeof window !== 'undefined') {
        window.removeEventListener('pagehide', handlePageHide);
      }
      handlePageHide();
    };
  }, [discardVoice]);

  return {
    recognitionSupported,
    mediaRecorderSupported,
    serverSttAvailable,
    serverSttProvider,
    serverSttModel,
    serverFallbackAvailable,
    maxFileSizeBytes,
    maxDurationSeconds,
    lastUsedProvider,
    voiceModeNotice,
    setVoiceModeNotice,
    ttsSupported,
    listening,
    serverRecording,
    recordingSeconds,
    transcribingServer,
    interimTranscript,
    editableTranscript,
    setEditableTranscript,
    voiceError,
    voiceErrorCode,
    clearVoiceError,
    setVoiceError,
    ttsEnabled,
    setTtsEnabled,
    ttsStatus,
    startListening,
    startBrowserDictation,
    stopListening,
    startServerRecording,
    stopServerRecording,
    discardVoice,
    speak,
    pauseSpeech,
    resumeSpeech,
    stopSpeech,
  };
}
