'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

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

export function useVoiceMode(speechLang: string = 'en-IN') {
  const [recognitionSupported, setRecognitionSupported] = useState(false);
  const [ttsSupported, setTtsSupported] = useState(false);
  const [listening, setListening] = useState(false);
  const [interimTranscript, setInterimTranscript] = useState('');
  const [editableTranscript, setEditableTranscript] = useState('');
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const [ttsEnabled, setTtsEnabled] = useState(false);
  const [ttsStatus, setTtsStatus] = useState<TtsStatus>('idle');

  const recognitionRef = useRef<SpeechRecognitionInstance | null>(null);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const w = window as unknown as {
      SpeechRecognition?: new () => SpeechRecognitionInstance;
      webkitSpeechRecognition?: new () => SpeechRecognitionInstance;
    };
    setRecognitionSupported(Boolean(w.SpeechRecognition || w.webkitSpeechRecognition));
    setTtsSupported('speechSynthesis' in window);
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
    setVoiceError(null);
    if (!recognitionSupported || typeof window === 'undefined') {
      setVoiceError(
        'Browser speech recognition is unavailable here. You can still type or paste voice text cleanly below.',
      );
      return;
    }

    // Check explicit microphone permission when browser exposes MediaDevices
    if (navigator.mediaDevices?.getUserMedia) {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        stream.getTracks().forEach((t) => t.stop());
      } catch {
        setVoiceError(
          'Microphone access was denied or no microphone was found. Please grant permission in your browser settings.',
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
        setEditableTranscript((prev) =>
          prev ? `${prev} ${finalChunk.trim()}` : finalChunk.trim(),
        );
      }
    };

    rec.onerror = (event) => {
      const code = event?.error ?? 'unknown';
      if (code === 'not-allowed' || code === 'service-not-allowed') {
        setVoiceError('Microphone permission denied. Enable microphone permissions to speak.');
      } else if (code === 'no-speech') {
        setVoiceError('No speech detected. Try speaking closer to your microphone or edit text manually.');
      } else if (code === 'audio-capture') {
        setVoiceError('No working audio input device detected.');
      } else if (code !== 'aborted') {
        setVoiceError(`Speech recognition stopped (${code}).`);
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
      setVoiceError('Could not start speech recognizer.');
      setListening(false);
    }
  }, [recognitionSupported, speechLang]);

  const speak = useCallback(
    (text: string, overrideLang?: string) => {
      if (!ttsSupported || !ttsEnabled || typeof window === 'undefined') return;
      const clean = text.replace(/[*#`]/g, '').trim().slice(0, 600);
      if (!clean) return;
      window.speechSynthesis.cancel();
      const utterance = new SpeechSynthesisUtterance(clean);
      utterance.lang = overrideLang ?? speechLang;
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
      if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
        window.speechSynthesis.cancel();
      }
    };
  }, []);

  return {
    recognitionSupported,
    ttsSupported,
    listening,
    interimTranscript,
    editableTranscript,
    setEditableTranscript,
    voiceError,
    setVoiceError,
    ttsEnabled,
    setTtsEnabled,
    ttsStatus,
    startListening,
    stopListening,
    speak,
    pauseSpeech,
    resumeSpeech,
    stopSpeech,
  };
}
