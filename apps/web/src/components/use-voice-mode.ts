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
  | 'server-stt'
  | null;

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export function useVoiceMode(
  speechLang: 'en-IN' | 'hi-IN' = 'en-IN',
  sttLanguage: PreferredLanguage = 'auto',
) {
  const [recognitionSupported, setRecognitionSupported] = useState(false);
  const [mediaRecorderSupported, setMediaRecorderSupported] = useState(false);
  const [ttsSupported, setTtsSupported] = useState(false);
  const [listening, setListening] = useState(false);
  const [serverRecording, setServerRecording] = useState(false);
  const [transcribingServer, setTranscribingServer] = useState(false);
  const [interimTranscript, setInterimTranscript] = useState('');
  const [editableTranscript, setEditableTranscript] = useState('');
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const [voiceErrorCode, setVoiceErrorCode] = useState<VoiceErrorCode>(null);
  const [ttsEnabled, setTtsEnabled] = useState(false);
  const [ttsStatus, setTtsStatus] = useState<TtsStatus>('idle');

  const recognitionRef = useRef<SpeechRecognitionInstance | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const w = window as unknown as {
      SpeechRecognition?: new () => SpeechRecognitionInstance;
      webkitSpeechRecognition?: new () => SpeechRecognitionInstance;
    };
    setRecognitionSupported(Boolean(w.SpeechRecognition || w.webkitSpeechRecognition));
    setMediaRecorderSupported(
      typeof MediaRecorder !== 'undefined' && Boolean(navigator.mediaDevices?.getUserMedia),
    );
    setTtsSupported('speechSynthesis' in window);
  }, []);

  const clearVoiceError = useCallback(() => {
    setVoiceError(null);
    setVoiceErrorCode(null);
  }, []);

  const releaseMicStream = useCallback(() => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
  }, []);

  const stopListening = useCallback(() => {
    if (recognitionRef.current) {
      try {
        recognitionRef.current.stop();
      } catch {
        // ignore stop errors
      }
      recognitionRef.current = null;
    }
    setListening(false);
    setInterimTranscript('');
  }, []);

  const startListening = useCallback(async () => {
    clearVoiceError();
    if (!recognitionSupported || typeof window === 'undefined') {
      setVoiceErrorCode('unsupported');
      setVoiceError(
        'Browser speech recognition is unavailable here. Use Google Chrome / Microsoft Edge for live dictation, try Server STT fallback below, or type your message directly.',
      );
      return;
    }

    if (navigator.mediaDevices?.getUserMedia) {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        stream.getTracks().forEach((t) => t.stop());
      } catch {
        setVoiceErrorCode('permission');
        setVoiceError(
          'Microphone access was denied or no microphone was found. Please grant mic permission in browser settings and retry.',
        );
        return;
      }
    }

    const w = window as unknown as {
      SpeechRecognition?: new () => SpeechRecognitionInstance;
      webkitSpeechRecognition?: new () => SpeechRecognitionInstance;
    };
    const Recognition = w.SpeechRecognition ?? w.webkitSpeechRecognition;
    if (!Recognition) return;

    const rec = new Recognition();
    rec.lang = speechLang;
    rec.interimResults = true;
    rec.continuous = false;
    recognitionRef.current = rec;
    setListening(true);
    setInterimTranscript('');

    rec.onresult = (event) => {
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
      if (code === 'not-allowed' || code === 'service-not-allowed') {
        setVoiceErrorCode('permission');
        setVoiceError(
          'Microphone permission denied. Allow microphone access in your browser site settings, then retry.',
        );
      } else if (code === 'network') {
        setVoiceErrorCode('network');
        setVoiceError(
          `Browser speech recognition (${speechLang}) could not reach the speech service (network error — common in embedded webviews, Brave, or restricted networks). Open http://localhost:3000/chat in Chrome/Edge, use Server STT fallback if configured, or type/edit Hindi/Hinglish/English below.`,
        );
      } else if (code === 'no-speech') {
        setVoiceErrorCode('no-speech');
        setVoiceError(
          'No speech detected. Speak clearly closer to the mic, retry, or type your request manually.',
        );
      } else if (code === 'audio-capture') {
        setVoiceErrorCode('audio');
        setVoiceError('No working microphone input device detected.');
      } else if (code === 'language-not-supported') {
        setVoiceErrorCode('unsupported');
        setVoiceError(
          `Selected voice locale (${speechLang}) is not supported by this browser. Try switching to en-IN or using manual text.`,
        );
      } else if (code !== 'aborted') {
        setVoiceErrorCode('audio');
        setVoiceError(`Speech recognition stopped (${code}). You can retry or edit text manually.`);
      }
      setListening(false);
    };

    rec.onend = () => {
      setListening(false);
      setInterimTranscript('');
      recognitionRef.current = null;
    };

    try {
      rec.start();
    } catch {
      setVoiceErrorCode('audio');
      setVoiceError('Could not start browser speech recognizer. Please retry or type manually.');
      setListening(false);
    }
  }, [clearVoiceError, recognitionSupported, speechLang]);

  // Optional MediaRecorder fallback -> POST /api/voice/transcribe (requires server STT_API_URL or opt-in Groq Whisper)
  const startServerRecording = useCallback(async () => {
    clearVoiceError();
    if (!mediaRecorderSupported) {
      setVoiceErrorCode('unsupported');
      setVoiceError('Audio recording is not supported in this browser. Type your request directly.');
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;
      audioChunksRef.current = [];

      const mimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
        ? 'audio/webm;codecs=opus'
        : MediaRecorder.isTypeSupported('audio/ogg')
          ? 'audio/ogg'
          : 'audio/webm';
      const recorder = new MediaRecorder(stream, { mimeType });
      recorderRef.current = recorder;

      recorder.ondataavailable = (ev) => {
        if (ev.data.size > 0) audioChunksRef.current.push(ev.data);
      };
      recorder.onstop = () => {
        setServerRecording(false);
        releaseMicStream();
        const blob = new Blob(audioChunksRef.current, { type: mimeType.split(';')[0] ?? 'audio/webm' });
        audioChunksRef.current = [];
        if (blob.size < 200) {
          setVoiceErrorCode('no-speech');
          setVoiceError('Recorded audio clip was too short. Try again or type manually.');
          return;
        }
        setTranscribingServer(true);
        void (async () => {
          try {
            const buf = await blob.arrayBuffer();
            const audioBase64 = arrayBufferToBase64(buf);
            const res = await apiFetch<{ transcript: string }>('/api/voice/transcribe', {
              method: 'POST',
              body: JSON.stringify({
                audioBase64,
                mimeType: blob.type || 'audio/webm',
                language: sttLanguage,
              }),
            });
            if (res.transcript.trim()) {
              setEditableTranscript((prev) =>
                prev ? `${prev} ${res.transcript.trim()}` : res.transcript.trim(),
              );
            } else {
              setVoiceErrorCode('no-speech');
              setVoiceError('No clear speech recognized in clip. Please retry or edit manually.');
            }
          } catch (err) {
            setVoiceErrorCode('server-stt');
            setVoiceError(
              err instanceof ApiClientError
                ? err.message
                : 'Server speech-to-text failed. Please type or edit your message manually.',
            );
          } finally {
            setTranscribingServer(false);
          }
        })();
      };

      recorder.start();
      setServerRecording(true);
    } catch {
      releaseMicStream();
      setVoiceErrorCode('permission');
      setVoiceError(
        'Microphone access was denied or unavailable. Grant mic permission to record audio.',
      );
    }
  }, [clearVoiceError, mediaRecorderSupported, releaseMicStream, sttLanguage]);

  const stopServerRecording = useCallback(() => {
    if (recorderRef.current && recorderRef.current.state !== 'inactive') {
      recorderRef.current.stop();
    }
    recorderRef.current = null;
  }, []);

  const speak = useCallback(
    (text: string, overrideLang?: 'en-IN' | 'hi-IN') => {
      if (!ttsSupported || !ttsEnabled || typeof window === 'undefined') return;
      const clean = text.replace(/[*#`]/g, '').trim().slice(0, 600);
      if (!clean) return;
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
    },
    [speechLang, ttsEnabled, ttsSupported],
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
    return () => {
      if (recognitionRef.current) {
        try {
          recognitionRef.current.abort();
        } catch {
          // ignore
        }
      }
      if (recorderRef.current && recorderRef.current.state !== 'inactive') {
        try {
          recorderRef.current.stop();
        } catch {
          // ignore
        }
      }
      releaseMicStream();
      if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
        window.speechSynthesis.cancel();
      }
    };
  }, [releaseMicStream]);

  return {
    recognitionSupported,
    mediaRecorderSupported,
    ttsSupported,
    listening,
    serverRecording,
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
    stopListening,
    startServerRecording,
    stopServerRecording,
    speak,
    pauseSpeech,
    resumeSpeech,
    stopSpeech,
  };
}
