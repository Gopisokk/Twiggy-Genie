'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import {
  SUPPORTED_LANGUAGES,
  TERMINAL_ORDER_STATUSES,
  formatPlainChatMessage,
  type AgentState,
  type CartOutput,
  type OrderOutput,
  type OrderStatus,
  type PreferredLanguage,
  type PreviewOrderOutput,
} from '@twiggy/shared';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Globe,
  History,
  Loader2,
  Mic,
  MicOff,
  Minus,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Send,
  ShoppingBag,
  Square,
  Trash2,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import { useAuth } from '@/components/auth-context';
import { BrandLogo } from '@/components/brand-logo';
import { useVoiceMode } from '@/components/use-voice-mode';
import {
  Badge,
  Button,
  Card,
  DietMark,
  Input,
  formatAllergenList,
  formatDietLabel,
  formatOrderStatusLabel,
} from '@/components/ui/primitives';
import { API_BASE_URL, apiFetch, getStoredToken } from '@/lib/api';

interface ToolTrace {
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
  status: 'running' | 'success' | 'error' | 'blocked';
  phase?: string;
  durationMs: number;
  summary: string;
  error?: string;
}

interface ChatMessageItem {
  id: string;
  role: 'user' | 'assistant' | 'order_event';
  content: string;
  toolTraces?: ToolTrace[];
  state?: AgentState;
  order?: OrderOutput;
  isVoiceInput?: boolean;
}

interface ConversationListItem {
  id: string;
  title: string;
  state: string;
  updatedAt: string;
}

interface ContextualSnapshot {
  city: string;
  istTime: string;
  mealSlot: string;
  mealSlotLabel: string;
  contextualEnabled: boolean;
  weatherEnabled: boolean;
  weather: {
    available: boolean;
    isLive: boolean;
    observationType: 'current' | 'forecast' | 'unavailable';
    category: 'rainy' | 'hot' | 'cool' | 'mild' | null;
    temperatureC: number | null;
    conditionLabel: string;
    foodSuggestionPrompt: string | null;
  } | null;
  recommendations: Array<{
    dishId: string;
    dishName: string;
    restaurantId: string;
    restaurantName: string;
    cuisine: string;
    price: number;
    estimatedEtaMinutes: number;
    reasonTags: string[];
  }>;
}

const SAMPLE_PROMPTS = [
  'Order something spicy under ₹300 that arrives in 30 minutes',
  'Yaar, mujhe kuch teekha vegetarian khana chahiye 300 ke andar',
  'Get my usual order if it is open',
  'Show Jain-friendly meals nearby',
];

const ORDER_STATUS_TEXT: Record<OrderStatus, string> = {
  PLACED: 'Your order has been placed.',
  ACCEPTED: 'The kitchen confirmed your order.',
  PREPARING: 'The kitchen is preparing your food.',
  OUT_FOR_DELIVERY: 'Your food is on the way.',
  DELIVERED: 'Delivered. Enjoy your meal!',
  CANCELLED: 'This order was cancelled.',
};

const FRIENDLY_STATE: Record<string, string> = {
  IDLE: 'Ready to help',
  UNDERSTANDING_REQUEST: 'Reading your request',
  CLARIFYING: 'Checking a detail',
  SEARCHING: 'Searching kitchens',
  SELECTING: 'Reviewing menu',
  CART_EDITING: 'Updating your cart',
  PREVIEW_READY: 'Ready to review',
  AWAITING_CONFIRMATION: 'Waiting for your confirmation',
  AWAITING_HIGH_VALUE_APPROVAL: 'Needs your approval',
  ORDER_PLACED: 'Order placed',
  TRACKING: 'Tracking order',
};

const FRIENDLY_STEP: Record<string, string> = {
  search_restaurants: 'Searched nearby kitchens',
  get_menu: 'Checked menu & allergy details',
  add_to_cart: 'Added dish to cart',
  update_cart_item: 'Updated quantity',
  clear_cart: 'Cleared cart',
  view_cart: 'Checked cart',
  preview_order: 'Calculated total & delivery time',
  place_order: 'Placed order',
  track_order: 'Checked order status',
  cancel_order: 'Cancelled order',
  approve_high_value_order: 'Recorded approval',
  get_user_preferences: 'Checked saved preferences',
  update_user_preferences: 'Saved preference',
};

const ORDERED_LANGUAGE_CHOICES: PreferredLanguage[] = [
  'english',
  'hinglish',
  'hindi',
  'auto',
];

const LANG_LABELS: Record<PreferredLanguage, string> = {
  english: 'English',
  hinglish: 'Hinglish',
  hindi: 'Hindi',
  auto: 'Auto',
};

const LANGUAGE_STORAGE_KEY = 'twiggy_genie_language';
const VOICE_LOCALE_STORAGE_KEY = 'twiggy_genie_voice_locale';

export default function GenieChatPage() {
  const {
    user,
    profile,
    cart,
    pendingConfirmation,
    refreshSession,
    refreshCart,
    loading: authLoading,
  } = useAuth();

  const [conversations, setConversations] = useState<ConversationListItem[]>([]);
  const [activeConvId, setActiveConvId] = useState<string | undefined>(undefined);
  const [messages, setMessages] = useState<ChatMessageItem[]>([]);
  const [agentState, setAgentState] = useState<AgentState>('IDLE');
  const [livePhase, setLivePhase] = useState<string | null>(null);
  const [providerNotice, setProviderNotice] = useState<string | null>(null);
  const [, setModelSwitches] = useState(0);
  const [localCart, setLocalCart] = useState<CartOutput | null>(null);
  const [localPreview, setLocalPreview] = useState<PreviewOrderOutput | null>(null);
  const [trackedOrders, setTrackedOrders] = useState<OrderOutput[]>([]);
  const [orderStreamLive, setOrderStreamLive] = useState(false);

  const [language, setLanguage] = useState<PreferredLanguage>('english');
  const [voiceLocale, setVoiceLocale] = useState<'en-IN' | 'hi-IN'>('en-IN');
  const [contextualData, setContextualData] = useState<ContextualSnapshot | null>(null);
  const [hasUsualHistory, setHasUsualHistory] = useState(false);

  const [input, setInput] = useState('');
  const [streaming, setStreaming] = useState(false);
  const [lastFailedTurn, setLastFailedTurn] = useState<{
    text: string;
    idempotencyKey: string;
    conversationId?: string;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [expandedMessages, setExpandedMessages] = useState<Record<string, boolean>>({});

  const abortRef = useRef<AbortController | null>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const seenOrderEventSeqRef = useRef<Set<string>>(new Set());

  const voice = useVoiceMode(voiceLocale, language);

  // Restore saved language & voice choices; default to English + English voice on first visit
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const savedVoice = window.localStorage.getItem(VOICE_LOCALE_STORAGE_KEY);
    if (savedVoice === 'en-IN' || savedVoice === 'hi-IN') {
      setVoiceLocale(savedVoice);
    }
    const savedLang = window.localStorage.getItem(LANGUAGE_STORAGE_KEY);
    if (
      savedLang &&
      (SUPPORTED_LANGUAGES as readonly string[]).includes(savedLang)
    ) {
      setLanguage(savedLang as PreferredLanguage);
    }
  }, []);

  useEffect(() => {
    setLocalCart(cart);
  }, [cart]);

  useEffect(() => {
    setLocalPreview(pendingConfirmation);
  }, [pendingConfirmation]);

  useEffect(() => {
    if (!profile?.preferredLanguage || typeof window === 'undefined') return;
    const savedLang = window.localStorage.getItem(LANGUAGE_STORAGE_KEY);
    if (savedLang) return;
    // Keep English preselected on first visit even for legacy accounts created with old 'auto' default
    if (profile.preferredLanguage !== 'auto') {
      setLanguage(profile.preferredLanguage);
    }
  }, [profile?.preferredLanguage]);

  const loadConversations = useCallback(async () => {
    if (!user) return;
    try {
      const data = await apiFetch<{ conversations: ConversationListItem[] }>(
        '/api/conversations',
      );
      setConversations(data.conversations);
    } catch {
      // ignore
    }
  }, [user]);

  const loadContextual = useCallback(async () => {
    if (!user) return;
    try {
      const res = await apiFetch<ContextualSnapshot>(
        '/api/recommendations/contextual?limit=3',
      );
      setContextualData(res);
    } catch {
      // optional
    }
  }, [user]);

  const loadUsualEligibility = useCallback(async () => {
    if (!user) {
      setHasUsualHistory(false);
      return;
    }
    try {
      const res = await apiFetch<{
        optedOut: boolean;
        hasSufficientHistory: boolean;
        totalOrdersAnalyzed: number;
        preferences: unknown[];
      }>('/api/preferences/memory');
      setHasUsualHistory(
        !res.optedOut &&
          (res.hasSufficientHistory ||
            res.totalOrdersAnalyzed > 0 ||
            res.preferences.length > 0),
      );
    } catch {
      setHasUsualHistory(false);
    }
  }, [user]);

  useEffect(() => {
    if (user) {
      void loadConversations();
      void loadContextual();
      void loadUsualEligibility();
    }
  }, [user, loadConversations, loadContextual, loadUsualEligibility]);

  // Live order status updates pushed into the chat feed
  useEffect(() => {
    if (!user) {
      setTrackedOrders([]);
      setOrderStreamLive(false);
      return;
    }

    const controller = new AbortController();
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let lastEventSeq = '';
    let attempt = 0;

    async function connectOrderUpdates() {
      const token = getStoredToken();
      if (!token || controller.signal.aborted) return;

      try {
        const res = await fetch(`${API_BASE_URL}/api/orders/stream`, {
          headers: {
            Authorization: `Bearer ${token}`,
            ...(lastEventSeq ? { 'Last-Event-ID': lastEventSeq } : {}),
          },
          signal: controller.signal,
        });
        if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
        setOrderStreamLive(true);
        attempt = 0;

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        while (!controller.signal.aborted) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const frames = buffer.split(/\r?\n\r?\n/);
          buffer = frames.pop() ?? '';

          for (const frame of frames) {
            const lines = frame.split(/\r?\n/);
            let evt = 'message';
            let evtId = '';
            const dataLines: string[] = [];
            for (const line of lines) {
              if (line.startsWith('id:')) evtId = line.slice(3).trim();
              if (line.startsWith('event:')) evt = line.slice(6).trim();
              if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
            }
            if (evtId) lastEventSeq = evtId;
            if (dataLines.length === 0) continue;

            const payload = JSON.parse(dataLines.join('\n')) as {
              orders?: OrderOutput[];
              order?: OrderOutput;
              seq?: number;
            };

            if (evt === 'snapshot' && payload.orders) {
              setTrackedOrders(payload.orders);
              for (const o of payload.orders) {
                for (const h of o.history) {
                  seenOrderEventSeqRef.current.add(
                    `${o.orderId}:${h.status}:${h.seq ?? h.timestamp}`,
                  );
                }
              }
            } else if (evt === 'order_update' && payload.order) {
              const ord = payload.order;
              setTrackedOrders((prev) => {
                const idx = prev.findIndex((o) => o.orderId === ord.orderId);
                if (idx === -1) return [ord, ...prev];
                const next = [...prev];
                next[idx] = ord;
                return next;
              });

              const latestEvt = ord.history[ord.history.length - 1];
              const dedupKey = `${ord.orderId}:${ord.status}:${latestEvt?.seq ?? payload.seq ?? ord.updatedAt}`;
              if (!seenOrderEventSeqRef.current.has(dedupKey)) {
                seenOrderEventSeqRef.current.add(dedupKey);
                setMessages((prev) => [
                  ...prev,
                  {
                    id: `ord_evt_${dedupKey}`,
                    role: 'order_event',
                    content: `${ORDER_STATUS_TEXT[ord.status]} · ${ord.restaurantName}`,
                    order: ord,
                  },
                ]);
              }
            }
          }
        }
      } catch {
        setOrderStreamLive(false);
        if (!controller.signal.aborted) {
          const delay = Math.min(10000, 1500 * 2 ** Math.min(attempt, 3));
          attempt += 1;
          reconnectTimer = setTimeout(() => {
            void connectOrderUpdates();
          }, delay);
        }
      }
    }

    void connectOrderUpdates();
    return () => {
      controller.abort();
      if (reconnectTimer) clearTimeout(reconnectTimer);
      setOrderStreamLive(false);
    };
  }, [user]);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, streaming, livePhase]);

  const handleLanguageChange = async (nextLang: PreferredLanguage) => {
    setLanguage(nextLang);
    if (typeof window !== 'undefined') {
      window.localStorage.setItem(LANGUAGE_STORAGE_KEY, nextLang);
    }
    if (nextLang === 'hindi' || nextLang === 'hinglish') {
      setVoiceLocale('hi-IN');
      if (typeof window !== 'undefined') {
        window.localStorage.setItem(VOICE_LOCALE_STORAGE_KEY, 'hi-IN');
      }
    } else if (nextLang === 'english') {
      setVoiceLocale('en-IN');
      if (typeof window !== 'undefined') {
        window.localStorage.setItem(VOICE_LOCALE_STORAGE_KEY, 'en-IN');
      }
    }
    try {
      await apiFetch('/api/preferences/settings', {
        method: 'PATCH',
        body: JSON.stringify({ preferredLanguage: nextLang }),
      });
      await refreshSession();
    } catch {
      // ignore
    }
  };

  const handleVoiceLocaleChange = (nextLocale: 'en-IN' | 'hi-IN') => {
    setVoiceLocale(nextLocale);
    if (typeof window !== 'undefined') {
      window.localStorage.setItem(VOICE_LOCALE_STORAGE_KEY, nextLocale);
    }
  };

  const selectConversation = async (id: string) => {
    setError(null);
    try {
      const data = await apiFetch<{
        conversation: {
          id: string;
          state: AgentState;
          messages: Array<{
            id: string;
            role: string;
            content: string;
            metadata?: { toolTraces?: ToolTrace[]; state?: AgentState } | null;
          }>;
        };
        cart: CartOutput;
        pendingConfirmation: PreviewOrderOutput | null;
      }>(`/api/conversations/${id}`);
      setActiveConvId(data.conversation.id);
      setAgentState(data.conversation.state);
      setMessages(
        data.conversation.messages
          .filter((m) => m.role === 'user' || m.role === 'assistant')
          .map((m) => ({
            id: m.id,
            role: m.role as 'user' | 'assistant',
            content: m.content,
            toolTraces: m.metadata?.toolTraces,
            state: m.metadata?.state,
          })),
      );
      setLocalCart(data.cart);
      setLocalPreview(data.pendingConfirmation);
    } catch {
      setError('Could not load that conversation.');
    }
  };

  const startNewConversation = () => {
    if (streaming) abortRef.current?.abort();
    setActiveConvId(undefined);
    setMessages([]);
    setAgentState('IDLE');
    setLivePhase(null);
    setError(null);
    setLastFailedTurn(null);
  };

  const sendMessage = async (
    text: string,
    action?: 'CONFIRM_ORDER' | 'APPROVE_HIGH_VALUE' | 'CANCEL_PREVIEW',
    options?: { idempotencyKey?: string; fromVoice?: boolean; conversationId?: string },
  ) => {
    if ((!text.trim() && !action) || streaming) return;
    setError(null);
    setProviderNotice(null);
    setLastFailedTurn(null);
    setStreaming(true);
    setLivePhase('Reading your request');

    const turnIdemKey =
      options?.idempotencyKey ??
      `turn_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    let streamConversationId: string | undefined =
      options?.conversationId ?? activeConvId;

    const displayUserText =
      text.trim() ||
      (action === 'APPROVE_HIGH_VALUE'
        ? 'Approve high-value order'
        : action === 'CONFIRM_ORDER'
          ? 'Confirm and place order'
          : 'Hold this order');

    const userMsgId = `u_${Date.now()}`;
    const assistantMsgId = `a_${Date.now()}`;

    setMessages((prev) => [
      ...prev,
      {
        id: userMsgId,
        role: 'user',
        content: displayUserText,
        isVoiceInput: Boolean(options?.fromVoice),
      },
      { id: assistantMsgId, role: 'assistant', content: '', toolTraces: [] },
    ]);
    if (!action && !options?.fromVoice) {
      setInput('');
    }

    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const token = getStoredToken();
      const res = await fetch(`${API_BASE_URL}/api/chat`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        signal: controller.signal,
        body: JSON.stringify({
          conversationId: streamConversationId,
          message: text.trim(),
          ...(action ? { action } : {}),
          idempotencyKey: turnIdemKey,
          stream: true,
        }),
      });

      if (!res.ok || !res.body) {
        const errText = await res.text();
        let cleanMsg = 'Something went wrong while contacting Genie.';
        try {
          const parsed = JSON.parse(errText) as { message?: string };
          if (typeof parsed.message === 'string' && parsed.message.trim()) {
            cleanMsg = parsed.message;
          }
        } catch {
          if (errText && errText.length < 300) cleanMsg = errText;
        }
        throw new Error(cleanMsg);
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let accumulatedText = '';
      const traceMap = new Map<string, ToolTrace>();

      const syncTracesToAssistant = () => {
        const list = [...traceMap.values()];
        setMessages((prev) =>
          prev.map((m) => (m.id === assistantMsgId ? { ...m, toolTraces: list } : m)),
        );
      };

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        const frames = buffer.split(/\r?\n\r?\n/);
        buffer = frames.pop() ?? '';

        for (const frame of frames) {
          const lines = frame.split(/\r?\n/);
          let eventName = 'message';
          const dataLines: string[] = [];
          for (const line of lines) {
            if (line.startsWith('event:')) eventName = line.slice(6).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
          }
          if (dataLines.length === 0) continue;
          const payload = JSON.parse(dataLines.join('\n')) as Record<string, unknown>;

          if (eventName === 'conversation' && typeof payload.conversationId === 'string') {
            streamConversationId = payload.conversationId;
            setActiveConvId(payload.conversationId);
          } else if (eventName === 'phase' && typeof payload.label === 'string') {
            setLivePhase(payload.label);
          } else if (eventName === 'state' && typeof payload.state === 'string') {
            setAgentState(payload.state as AgentState);
          } else if (eventName === 'text_reset') {
            accumulatedText = '';
            setMessages((prev) =>
              prev.map((m) => (m.id === assistantMsgId ? { ...m, content: '' } : m)),
            );
          } else if (eventName === 'provider_switch') {
            if (typeof payload.userMessage === 'string') {
              setProviderNotice(payload.userMessage);
            }
            if (typeof payload.switchCount === 'number') {
              setModelSwitches((prev) => prev + 1);
            }
          } else if (eventName === 'text_delta' && typeof payload.delta === 'string') {
            accumulatedText += payload.delta;
            setMessages((prev) =>
              prev.map((m) =>
                m.id === assistantMsgId ? { ...m, content: accumulatedText } : m,
              ),
            );
          } else if (
            (eventName === 'tool_start' || eventName === 'tool_trace') &&
            payload.trace
          ) {
            const trace = payload.trace as ToolTrace;
            traceMap.set(trace.toolCallId, trace);
            syncTracesToAssistant();
          } else if (eventName === 'cart' && payload.cart) {
            setLocalCart(payload.cart as CartOutput);
          } else if (eventName === 'preview') {
            setLocalPreview((payload.preview as PreviewOrderOutput | null) ?? null);
          } else if (eventName === 'order' && payload.order) {
            const placed = payload.order as OrderOutput;
            setTrackedOrders((prev) => [
              placed,
              ...prev.filter((o) => o.orderId !== placed.orderId),
            ]);
          } else if (eventName === 'cancelled') {
            accumulatedText = accumulatedText || 'Stopped.';
          } else if (eventName === 'error') {
            throw new Error(
              typeof payload.message === 'string'
                ? payload.message
                : 'Could not complete your request.',
            );
          } else if (eventName === 'done') {
            if (typeof payload.conversationId === 'string') {
              streamConversationId = payload.conversationId;
              setActiveConvId(payload.conversationId);
            }
            if (typeof payload.state === 'string') {
              setAgentState(payload.state as AgentState);
            }
            if (typeof payload.modelSwitches === 'number') {
              setModelSwitches(payload.modelSwitches);
            }
            if (typeof payload.reply === 'string' && !accumulatedText) {
              accumulatedText = payload.reply;
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === assistantMsgId ? { ...m, content: accumulatedText } : m,
                ),
              );
            }
            if (payload.cart) setLocalCart(payload.cart as CartOutput);
            setLocalPreview(
              (payload.pendingPreview as PreviewOrderOutput | null) ?? null,
            );
            voice.speak(formatPlainChatMessage(accumulatedText));
          }
        }
      }

      await refreshCart();
      await loadConversations();
    } catch (err) {
      const aborted = controller.signal.aborted;
      const msg = aborted
        ? 'Stopped.'
        : err instanceof Error
          ? err.message
          : 'Genie ran into a temporary issue.';
      if (!aborted) {
        setError(msg);
        if (!action && text.trim()) {
          setLastFailedTurn({
            text: text.trim(),
            idempotencyKey: turnIdemKey,
            conversationId: streamConversationId,
          });
        }
      }
      setMessages((prev) =>
        prev.map((m) =>
          m.id === assistantMsgId && !m.content
            ? { ...m, content: aborted ? 'Stopped.' : msg }
            : m,
        ),
      );
    } finally {
      setStreaming(false);
      setLivePhase(null);
      abortRef.current = null;
    }
  };

  const handleSendVoiceTranscript = async () => {
    const clean = voice.editableTranscript.trim();
    if (!clean || streaming) return;
    if (
      localPreview &&
      (agentState === 'AWAITING_CONFIRMATION' ||
        agentState === 'AWAITING_HIGH_VALUE_APPROVAL')
    ) {
      try {
        const safety = await apiFetch<{
          approvalSafety: {
            isExplicitApproval: boolean;
            isCancellation: boolean;
          };
        }>('/api/voice/normalize', {
          method: 'POST',
          body: JSON.stringify({ transcript: clean }),
        });
        if (
          !safety.approvalSafety.isExplicitApproval &&
          !safety.approvalSafety.isCancellation
        ) {
          voice.setEditableTranscript('');
          await sendMessage(clean, undefined, { fromVoice: true });
          return;
        }
      } catch {
        // Server enforces identical approval checks
      }
    }
    voice.setEditableTranscript('');
    await sendMessage(clean, undefined, { fromVoice: true });
  };

  const updateCartQty = async (dishId: string, nextQty: number) => {
    try {
      const res = await apiFetch<{ cart: CartOutput }>(
        `/api/cart/items/${encodeURIComponent(dishId)}`,
        {
          method: 'PATCH',
          body: JSON.stringify({ quantity: nextQty }),
        },
      );
      setLocalCart(res.cart);
      await refreshCart();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'Could not update your cart.',
      );
    }
  };

  const requestManualPreview = async () => {
    try {
      const res = await apiFetch<{ preview: PreviewOrderOutput }>(
        '/api/orders/preview',
        {
          method: 'POST',
          body: JSON.stringify({ enforceBudget: true }),
        },
      );
      setLocalPreview(res.preview);
      setAgentState(
        res.preview.requiresHighValueApproval
          ? 'AWAITING_HIGH_VALUE_APPROVAL'
          : 'AWAITING_CONFIRMATION',
      );
      await refreshCart();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'Could not prepare checkout preview.',
      );
    }
  };

  if (!authLoading && !user) {
    return (
      <div className="mx-auto max-w-md px-4 py-20 text-center">
        <Card className="p-8">
          <div className="mb-4 flex justify-center">
            <BrandLogo markOnly size="lg" />
          </div>
          <h1 className="text-xl font-bold text-ink-900">Sign in to order with Genie</h1>
          <p className="mt-2 text-sm text-ink-500">
            Save your diet, allergies, favorite dishes, and delivery address in one place.
          </p>
          <div className="mt-6 flex justify-center gap-3">
            <Link href="/login">
              <Button>Sign in</Button>
            </Link>
            <Link href="/signup">
              <Button variant="outline">Create account</Button>
            </Link>
          </div>
        </Card>
      </div>
    );
  }

  const activeOrders = trackedOrders.filter((o) => !TERMINAL_ORDER_STATUSES.has(o.status));
  const showMyUsual =
    !profile?.memoryOptOut &&
    (hasUsualHistory || trackedOrders.some((o) => o.status !== 'CANCELLED'));
  const quickPickItems = contextualData?.recommendations.slice(0, 2) ?? [];

  return (
    <div className="mx-auto grid w-full max-w-7xl gap-5 px-4 py-4 sm:px-6 sm:py-6 lg:grid-cols-12">
      {/* Left Rail: Recent Chats & Saved Guardrails */}
      <aside className="hidden min-w-0 space-y-4 lg:col-span-3 lg:block">
        <Card className="flex max-h-[26rem] flex-col p-4">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-ink-900">Recent chats</h2>
            <Button size="sm" variant="ghost" onClick={startNewConversation}>
              New chat
            </Button>
          </div>
          <div className="mt-3 flex-1 space-y-1 overflow-y-auto">
            {conversations.length === 0 ? (
              <p className="py-6 text-center text-xs text-ink-400">
                Your past conversations will show here.
              </p>
            ) : (
              conversations.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  onClick={() => void selectConversation(c.id)}
                  className={`w-full rounded-xl px-3 py-2 text-left text-xs transition-colors ${
                    activeConvId === c.id
                      ? 'bg-brand-50 font-semibold text-brand-700'
                      : 'text-ink-700 hover:bg-linen'
                  }`}
                >
                  <p className="truncate">{c.title}</p>
                </button>
              ))
            )}
          </div>

          {profile && (
            <div className="mt-3 border-t border-line pt-3 text-xs text-ink-500">
              <div className="flex items-center justify-between">
                <span className="font-medium text-ink-700">Your profile</span>
                <Link
                  href="/profile"
                  className="text-brand-600 hover:underline"
                >
                  Edit
                </Link>
              </div>
              <p className="mt-1">
                {profile.city} · {formatDietLabel(profile.diet)}
              </p>
              {profile.allergens.length > 0 && (
                <p className="mt-0.5 truncate">
                  Avoid: {formatAllergenList(profile.allergens)}
                </p>
              )}
            </div>
          )}
        </Card>

        {trackedOrders.length > 0 && (
          <Card className="p-4">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-semibold text-ink-700">Recent orders</h3>
              <span className="inline-flex items-center gap-1 text-[11px] text-ink-400">
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    orderStreamLive ? 'bg-herb-600' : 'bg-ink-300'
                  }`}
                />
                {orderStreamLive ? 'Live' : 'Saved'}
              </span>
            </div>
            <div className="mt-3 space-y-2">
              {trackedOrders.slice(0, 3).map((ord) => (
                <Link
                  key={ord.orderId}
                  href="/orders"
                  className="block rounded-xl border border-line bg-canvas p-2.5 text-xs transition-colors hover:bg-linen"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate font-medium text-ink-900">
                      {ord.restaurantName}
                    </span>
                    <Badge
                      tone={
                        ord.status === 'DELIVERED'
                          ? 'emerald'
                          : ord.status === 'CANCELLED'
                            ? 'rose'
                            : 'brand'
                      }
                    >
                      {formatOrderStatusLabel(ord.status)}
                    </Badge>
                  </div>
                  <p className="tabular-nums mt-0.5 text-[11px] font-semibold text-ink-900">
                    ₹{ord.totalPayable ?? ord.subtotal + (ord.deliveryFee ?? 0) + (ord.taxAmount ?? 0)}
                    <span className="font-normal text-ink-500">
                      {' '}
                      (₹{ord.subtotal} + ₹{ord.deliveryFee ?? 0} + ₹{ord.taxAmount ?? 0} GST)
                    </span>
                  </p>
                </Link>
              ))}
            </div>
          </Card>
        )}
      </aside>

      {/* Center: Clean Conversational Canvas */}
      <section className="min-w-0 lg:col-span-5">
        <Card className="flex h-[calc(100svh-10.5rem)] min-h-[26rem] flex-col overflow-hidden md:h-[calc(100vh-7.5rem)]">
          {/* Calm Header */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-3">
            <div className="flex items-center gap-2.5">
              <BrandLogo markOnly size="sm" />
              <div>
                <h1 className="text-sm font-semibold text-ink-900">Genie</h1>
                <p className="text-[11px] text-ink-500">
                  {livePhase ? (
                    <span className="inline-flex items-center gap-1 text-brand-700">
                      <Loader2 className="h-3 w-3 animate-spin" />
                      {livePhase}
                    </span>
                  ) : (
                    FRIENDLY_STATE[agentState] ?? 'Ready to help'
                  )}
                </p>
              </div>
            </div>

            <div className="flex items-center gap-1.5">
              <label className="inline-flex items-center gap-1 rounded-lg border border-line bg-canvas px-2 py-1 text-[11px] font-medium text-ink-700">
                <Globe className="h-3 w-3 text-ink-400" />
                <select
                  aria-label="Response language"
                  value={language}
                  onChange={(e) =>
                    void handleLanguageChange(e.target.value as PreferredLanguage)
                  }
                  className="bg-transparent outline-none"
                >
                  {ORDERED_LANGUAGE_CHOICES.map((lang) => (
                    <option key={lang} value={lang}>
                      {LANG_LABELS[lang]}
                    </option>
                  ))}
                </select>
              </label>

              <label
                className="hidden items-center gap-1 rounded-lg border border-line bg-canvas px-2 py-1 text-[11px] font-medium text-ink-700 sm:inline-flex"
                title="Voice input language"
              >
                <Mic className="h-3 w-3 text-ink-400" />
                <select
                  aria-label="Voice input language"
                  value={voiceLocale}
                  onChange={(e) =>
                    handleVoiceLocaleChange(e.target.value as 'en-IN' | 'hi-IN')
                  }
                  className="bg-transparent outline-none"
                >
                  <option value="en-IN">English voice</option>
                  <option value="hi-IN">Hindi / Hinglish voice</option>
                </select>
              </label>

              {voice.ttsSupported && (
                <div className="flex items-center gap-0.5">
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    className="h-8 w-8"
                    onClick={() => voice.setTtsEnabled((v) => !v)}
                    title={voice.ttsEnabled ? 'Mute replies' : 'Read replies aloud'}
                    aria-label={voice.ttsEnabled ? 'Mute replies' : 'Read replies aloud'}
                  >
                    {voice.ttsEnabled ? (
                      <Volume2 className="h-4 w-4 text-brand-600" />
                    ) : (
                      <VolumeX className="h-4 w-4 text-ink-400" />
                    )}
                  </Button>
                  {voice.ttsStatus === 'speaking' && (
                    <Button
                      type="button"
                      size="icon"
                      variant="ghost"
                      className="h-8 w-8"
                      onClick={voice.pauseSpeech}
                      title="Pause voice"
                    >
                      <Pause className="h-3.5 w-3.5" />
                    </Button>
                  )}
                  {voice.ttsStatus === 'paused' && (
                    <Button
                      type="button"
                      size="icon"
                      variant="ghost"
                      className="h-8 w-8"
                      onClick={voice.resumeSpeech}
                      title="Resume voice"
                    >
                      <Play className="h-3.5 w-3.5" />
                    </Button>
                  )}
                  {voice.ttsStatus !== 'idle' && (
                    <Button
                      type="button"
                      size="icon"
                      variant="ghost"
                      className="h-8 w-8"
                      onClick={voice.stopSpeech}
                      title="Stop voice"
                    >
                      <Square className="h-3 w-3 text-rose-600" />
                    </Button>
                  )}
                </div>
              )}

              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="lg:hidden"
                onClick={startNewConversation}
              >
                New
              </Button>
            </div>
          </div>

          {/* Quiet Quick Shortcuts */}
          {(showMyUsual || quickPickItems.length > 0) && (
            <div className="no-scrollbar flex items-center gap-1.5 overflow-x-auto border-b border-line bg-canvas px-4 py-2">
              {showMyUsual && (
                <button
                  type="button"
                  disabled={streaming}
                  onClick={() => void sendMessage('Order my usual')}
                  className="inline-flex shrink-0 items-center gap-1 rounded-full border border-line bg-surface px-3 py-1 text-xs font-medium text-ink-700 hover:bg-linen"
                >
                  <History className="h-3 w-3 text-ink-400" />
                  My usual
                </button>
              )}
              {!showMyUsual && quickPickItems.length > 0 && (
                <span className="shrink-0 pr-0.5 text-[11px] font-medium text-ink-400">
                  Quick picks
                </span>
              )}
              {quickPickItems.map((rec) => (
                <button
                  key={rec.dishId}
                  type="button"
                  disabled={streaming}
                  onClick={() =>
                    void sendMessage(
                      `Order 1 ${rec.dishName} from ${rec.restaurantName}`,
                    )
                  }
                  className="tabular-nums shrink-0 rounded-full border border-line bg-surface px-3 py-1 text-xs font-medium text-ink-700 hover:bg-linen"
                >
                  {rec.dishName} · ₹{rec.price}
                </button>
              ))}
            </div>
          )}

          {/* Chat Feed */}
          <div className="flex-1 space-y-4 overflow-y-auto bg-canvas/50 p-4">
            {messages.length === 0 && (
              <div className="mx-auto max-w-sm py-3 text-center sm:py-8">
                <h2 className="text-lg font-semibold tracking-[-0.015em] text-ink-900">
                  What sounds good in {profile?.city ?? 'your city'}?
                </h2>
                <p className="mt-1.5 text-sm text-ink-500">
                  Type or speak in English, Hindi, or Hinglish. You always review your total before placing an order.
                </p>
                {contextualData?.weather?.available &&
                  contextualData.weather.foodSuggestionPrompt && (
                    <p className="mt-3 rounded-xl bg-linen px-3.5 py-2 text-xs text-ink-700">
                      {contextualData.weather.foodSuggestionPrompt}
                    </p>
                  )}
                <div className="mt-5 grid gap-2 text-left">
                  {SAMPLE_PROMPTS.map((sample) => (
                    <button
                      key={sample}
                      type="button"
                      onClick={() => void sendMessage(sample)}
                      className="rounded-xl border border-line bg-surface px-3.5 py-2.5 text-xs font-medium text-ink-700 transition-colors hover:border-brand-200 hover:bg-brand-50/60"
                    >
                      {sample}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {messages.map((msg) => {
              if (msg.role === 'order_event' && msg.order) {
                return (
                  <div
                    key={msg.id}
                    className="rounded-2xl border border-herb-200 bg-herb-50 px-4 py-3 text-xs text-ink-900"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1.5 font-semibold text-herb-700">
                        <CheckCircle2 className="h-4 w-4" />
                        Order update
                      </span>
                      <Badge tone="emerald">
                        {formatOrderStatusLabel(msg.order.status)}
                      </Badge>
                    </div>
                    <p className="mt-1 text-ink-700">{msg.content}</p>
                    <p className="mt-1 text-[11px] text-ink-500">
                      Simulated delivery progress
                    </p>
                  </div>
                );
              }

              const traces = msg.toolTraces ?? [];
              const expanded = expandedMessages[msg.id] ?? false;

              return (
                <div
                  key={msg.id}
                  className={`flex flex-col ${
                    msg.role === 'user' ? 'items-end' : 'items-start'
                  }`}
                >
                  <div
                    className={`max-w-[88%] whitespace-pre-wrap rounded-2xl px-4 py-3 text-sm leading-relaxed ${
                      msg.role === 'user'
                        ? 'bg-ink-900 text-white'
                        : 'border border-line bg-surface text-ink-900'
                    }`}
                  >
                    {msg.isVoiceInput && (
                      <span className="mb-1.5 inline-flex items-center gap-1 text-[10px] font-medium opacity-75">
                        <Mic className="h-3 w-3" /> Spoken request
                      </span>
                    )}
                    <div>
                      {msg.content ? (
                        msg.role === 'assistant'
                          ? formatPlainChatMessage(msg.content)
                          : msg.content
                      ) : (
                        <span className="inline-flex items-center gap-1.5 text-xs text-ink-400">
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          {livePhase ?? 'Checking menus...'}
                        </span>
                      )}
                    </div>
                  </div>

                  {/* Subtle Collapsible Activity Summary */}
                  {msg.role === 'assistant' && traces.length > 0 && (
                    <div className="mt-1.5 max-w-[88%]">
                      <button
                        type="button"
                        onClick={() =>
                          setExpandedMessages((prev) => ({
                            ...prev,
                            [msg.id]: !expanded,
                          }))
                        }
                        className="inline-flex items-center gap-1 text-[11px] font-medium text-ink-400 hover:text-ink-700"
                      >
                        {expanded ? (
                          <ChevronDown className="h-3 w-3" />
                        ) : (
                          <ChevronRight className="h-3 w-3" />
                        )}
                        {traces.some((t) => t.status === 'running')
                          ? 'Working on your request...'
                          : `Completed ${traces.length} ${traces.length === 1 ? 'check' : 'checks'}`}
                      </button>

                      {expanded && (
                        <ul className="mt-1.5 space-y-1 rounded-xl border border-line bg-surface p-2.5 text-[11px] text-ink-600">
                          {traces.map((t) => (
                            <li
                              key={t.toolCallId}
                              className="flex items-start justify-between gap-3"
                            >
                              <span>
                                <strong className="font-medium text-ink-900">
                                  {FRIENDLY_STEP[t.toolName] ?? 'Checked details'}
                                </strong>
                                {t.error ? ` — ${t.error}` : ''}
                              </span>
                              <span
                                className={
                                  t.status === 'success'
                                    ? 'text-herb-700'
                                    : t.status === 'running'
                                      ? 'text-brand-600'
                                      : 'text-rose-700'
                                }
                              >
                                {t.status === 'running'
                                  ? 'Now'
                                  : t.status === 'success'
                                    ? 'Done'
                                    : 'Blocked'}
                              </span>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
            <div ref={messagesEndRef} />
          </div>

          {providerNotice && (
            <div className="mx-3 mb-2 flex items-center justify-between gap-2 rounded-xl border border-line bg-linen px-3 py-2 text-xs text-ink-700">
              <span>{providerNotice}</span>
              <button
                type="button"
                onClick={() => setProviderNotice(null)}
                className="text-ink-500 hover:text-ink-900"
                aria-label="Dismiss notice"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          {error && (
            <div className="mx-3 mb-2 flex flex-col gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2.5 text-xs text-rose-700 sm:flex-row sm:items-center sm:justify-between">
              <span className="break-words">{error}</span>
              {lastFailedTurn && !streaming && (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() =>
                    void sendMessage(lastFailedTurn.text, undefined, {
                      idempotencyKey: lastFailedTurn.idempotencyKey,
                      conversationId: lastFailedTurn.conversationId,
                    })
                  }
                >
                  <RefreshCw className="h-3 w-3" />
                  Retry safely
                </Button>
              )}
            </div>
          )}

          {voice.voiceError && (
            <div className="mx-3 mb-2 flex flex-col gap-2 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2.5 text-xs text-amber-900 sm:flex-row sm:items-center sm:justify-between">
              <span className="break-words">{voice.voiceError}</span>
              <div className="flex shrink-0 flex-wrap gap-1.5">
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => void voice.startListening()}
                >
                  Try again
                </Button>
                {voice.recognitionSupported &&
                  voice.serverSttAvailable &&
                  voice.voiceErrorCode !== 'network' && (
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => void voice.startBrowserDictation()}
                    >
                      Use browser mic
                    </Button>
                  )}
                {voice.mediaRecorderSupported &&
                  voice.voiceErrorCode === 'network' &&
                  voice.serverSttAvailable && (
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => void voice.startServerRecording()}
                    >
                      Use voice upload
                    </Button>
                  )}
              </div>
            </div>
          )}

          {/* Voice Recording & Editable Transcript Bar */}
          {(voice.listening ||
            voice.serverRecording ||
            voice.transcribingServer ||
            voice.editableTranscript ||
            voice.voiceModeNotice) && (
            <div className="mx-3 mb-2 rounded-xl border border-line bg-linen/80 p-3">
              <div className="flex items-center justify-between gap-2 text-xs font-medium text-ink-900">
                <span className="inline-flex min-w-0 items-center gap-1.5">
                  {voice.listening ? (
                    <>
                      <span className="h-2 w-2 shrink-0 rounded-full bg-brand-500 animate-pulse" />
                      <span className="truncate">Listening... review before sending</span>
                    </>
                  ) : voice.serverRecording ? (
                    <>
                      <span className="h-2 w-2 shrink-0 rounded-full bg-brand-500 animate-pulse" />
                      <span className="tabular-nums truncate">
                        Recording {Math.floor(voice.recordingSeconds / 60)}:
                        {String(voice.recordingSeconds % 60).padStart(2, '0')}
                      </span>
                    </>
                  ) : voice.transcribingServer ? (
                    <>
                      <Loader2 className="h-3.5 w-3.5 animate-spin text-brand-500" />
                      <span>Converting speech to text...</span>
                    </>
                  ) : (
                    <span>Review your message before sending</span>
                  )}
                </span>
                <button
                  type="button"
                  onClick={() => voice.discardVoice()}
                  className="shrink-0 text-xs text-ink-500 hover:text-ink-900"
                >
                  Discard
                </button>
              </div>

              {voice.serverRecording && (
                <div className="mt-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="danger"
                    onClick={voice.stopServerRecording}
                  >
                    <MicOff className="h-3.5 w-3.5" />
                    Stop &amp; Transcribe
                  </Button>
                </div>
              )}

              {voice.interimTranscript && (
                <p className="mt-1.5 text-xs italic text-ink-500">
                  “{voice.interimTranscript}”
                </p>
              )}

              <div className="mt-2 flex gap-2">
                <Input
                  value={voice.editableTranscript}
                  onChange={(e) => voice.setEditableTranscript(e.target.value)}
                  placeholder="Edit recognized speech before sending..."
                  className="h-9 bg-surface text-xs"
                />
                <Button
                  type="button"
                  size="sm"
                  disabled={!voice.editableTranscript.trim() || streaming}
                  onClick={() => void handleSendVoiceTranscript()}
                >
                  Send
                </Button>
              </div>
            </div>
          )}

          {/* Composer */}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void sendMessage(input);
            }}
            className="flex items-center gap-2 border-t border-line bg-surface p-3"
          >
            <Button
              type="button"
              size="icon"
              variant={voice.listening || voice.serverRecording ? 'danger' : 'outline'}
              disabled={voice.transcribingServer}
              onClick={() =>
                voice.listening
                  ? voice.stopListening()
                  : voice.serverRecording
                    ? voice.stopServerRecording()
                    : void voice.startListening()
              }
              title={
                voice.serverRecording
                  ? 'Stop recording'
                  : voice.listening
                    ? 'Stop listening'
                    : 'Voice ordering'
              }
              aria-label="Voice ordering"
            >
              {voice.transcribingServer ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : voice.listening || voice.serverRecording ? (
                <MicOff className="h-4 w-4" />
              ) : (
                <Mic className="h-4 w-4" />
              )}
            </Button>

            <Input
              placeholder={
                language === 'hinglish'
                  ? 'Kya mangwana hai? e.g. spicy veg 300 ke andar'
                  : 'Ask for a dish, cuisine, or budget...'
              }
              value={input}
              disabled={streaming}
              onChange={(e) => setInput(e.target.value)}
            />

            {streaming ? (
              <Button
                type="button"
                variant="outline"
                size="icon"
                onClick={() => abortRef.current?.abort()}
                title="Stop"
                aria-label="Stop response"
              >
                <Square className="h-3.5 w-3.5 fill-current" />
              </Button>
            ) : (
              <Button type="submit" size="icon" disabled={!input.trim()} aria-label="Send">
                <Send className="h-4 w-4" />
              </Button>
            )}
          </form>
        </Card>
      </section>

      {/* Right Rail: Live Cart & Order Confirmation Sheet */}
      <aside className="min-w-0 space-y-4 lg:col-span-4">
        <Card className="p-5">
          <div className="flex items-center justify-between">
            <h2 className="flex items-center gap-2 text-base font-semibold text-ink-900">
              <ShoppingBag className="h-4 w-4 text-brand-500" />
              Your cart
            </h2>
            {localCart && localCart.itemCount > 0 && (
              <span className="text-xs text-ink-500">
                {localCart.itemCount} {localCart.itemCount === 1 ? 'item' : 'items'}
              </span>
            )}
          </div>

          {!localCart || localCart.items.length === 0 ? (
            <div className="py-8 text-center">
              <p className="text-sm text-ink-500">Your cart is empty.</p>
              <p className="mt-1 text-xs text-ink-400">
                Dishes Genie adds will appear here right away.
              </p>
            </div>
          ) : (
            <div className="mt-4 space-y-3">
              <div className="flex items-center justify-between text-xs text-ink-500">
                <span className="font-medium text-ink-900">
                  {localCart.restaurantName}
                </span>
                {localCart.estimatedEtaMinutes && (
                  <span className="tabular-nums inline-flex items-center gap-1">
                    <Clock className="h-3 w-3 text-ink-400" />
                    {localCart.estimatedEtaMinutes} min
                  </span>
                )}
              </div>

              <div className="divide-y divide-line border-t border-line">
                {localCart.items.map((item) => (
                  <div
                    key={item.dishId}
                    className="flex items-center justify-between gap-2 py-3"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <DietMark type={item.vegType} />
                        <p className="truncate text-sm font-medium text-ink-900">
                          {item.dishName}
                        </p>
                      </div>
                      <p className="tabular-nums pl-[20px] text-xs text-ink-500">
                        ₹{item.unitPrice} × {item.quantity} = ₹{item.lineTotal}
                      </p>
                    </div>
                    <div className="inline-flex shrink-0 items-center rounded-lg border border-line bg-surface">
                      <button
                        type="button"
                        onClick={() =>
                          void updateCartQty(item.dishId, item.quantity - 1)
                        }
                        className="flex h-7 w-7 items-center justify-center text-ink-700 hover:bg-linen"
                        aria-label={`Decrease quantity of ${item.dishName}`}
                      >
                        {item.quantity === 1 ? (
                          <Trash2 className="h-3 w-3 text-rose-600" />
                        ) : (
                          <Minus className="h-3 w-3" />
                        )}
                      </button>
                      <span className="tabular-nums w-6 text-center text-xs font-semibold">
                        {item.quantity}
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          void updateCartQty(item.dishId, item.quantity + 1)
                        }
                        className="flex h-7 w-7 items-center justify-center text-ink-700 hover:bg-linen"
                        aria-label={`Increase quantity of ${item.dishName}`}
                      >
                        <Plus className="h-3 w-3" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>

              <div className="space-y-1.5 border-t border-line pt-3 text-xs text-ink-500">
                <div className="flex items-center justify-between">
                  <span>Subtotal</span>
                  <span className="tabular-nums text-ink-900">
                    ₹{localCart.subtotal}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span>Delivery fee</span>
                  <span className="tabular-nums text-ink-900">
                    ₹{localCart.deliveryFee ?? 0}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span>GST ({localCart.taxRatePercent ?? 5}%)</span>
                  <span className="tabular-nums text-ink-900">
                    ₹{localCart.taxAmount ?? 0}
                  </span>
                </div>
                <div className="flex items-center justify-between border-t border-line pt-2 text-sm font-bold text-ink-900">
                  <span>Total payable</span>
                  <span className="tabular-nums">
                    ₹
                    {localCart.totalPayable ??
                      localCart.subtotal +
                        (localCart.deliveryFee ?? 0) +
                        (localCart.taxAmount ?? 0)}
                  </span>
                </div>
                {localCart.exceedsBudget && (
                  <p className="pt-1 text-xs font-medium text-rose-700">
                    Exceeds your budget of ₹{localCart.budgetLimit}.
                  </p>
                )}
              </div>

              {!localPreview && (
                <Button
                  variant="outline"
                  className="w-full"
                  onClick={() => void requestManualPreview()}
                >
                  Review checkout total
                </Button>
              )}
            </div>
          )}
        </Card>

        {localPreview &&
          (() => {
            const previewDeliveryFee = localPreview.deliveryFee ?? 0;
            const previewTaxRate = localPreview.taxRatePercent ?? 5;
            const previewTaxAmount = localPreview.taxAmount ?? 0;
            const previewTotalPayable =
              localPreview.totalPayable ??
              localPreview.subtotal + previewDeliveryFee + previewTaxAmount;

            return (
              <Card className="border-ink-900/15 p-5 shadow-soft">
                <h2 className="text-base font-bold text-ink-900">
                  Order Confirmation Required
                </h2>
                <p className="mt-1 text-xs text-ink-500">
                  {localPreview.restaurantName} ·{' '}
                  {localPreview.estimatedEtaMinutes} min estimate
                </p>
                <p className="mt-1 text-xs text-ink-500">
                  Deliver to:{' '}
                  {localPreview.deliveryAddress ??
                    `${localPreview.deliveryCity} (approximate city centre)`}
                </p>

                <div className="mt-3 space-y-1.5 rounded-xl bg-canvas p-3 text-xs text-ink-700">
                  <div className="flex items-center justify-between">
                    <span>Subtotal</span>
                    <span className="tabular-nums">₹{localPreview.subtotal}</span>
                  </div>
                  <div className="flex items-center justify-between">
                    <span>Delivery fee</span>
                    <span className="tabular-nums">₹{previewDeliveryFee}</span>
                  </div>
                  <div className="flex items-center justify-between">
                    <span>GST ({previewTaxRate}%)</span>
                    <span className="tabular-nums">₹{previewTaxAmount}</span>
                  </div>
                  <div className="flex items-center justify-between border-t border-line pt-1.5 text-sm font-bold text-ink-900">
                    <span>Total payable</span>
                    <span className="tabular-nums">₹{previewTotalPayable}</span>
                  </div>
                </div>

                <p className="mt-3 rounded-xl bg-linen px-3 py-2 text-[11px] leading-relaxed text-ink-500">
                  Allergy details come from restaurant listings. Cross-contact may occur during preparation.
                </p>

                {localPreview.requiresHighValueApproval &&
                !localPreview.highValueApproved ? (
                  <div className="mt-4 space-y-2.5 rounded-xl border border-amber-200 bg-amber-50 p-3.5">
                    <p className="flex items-start gap-2 text-xs font-medium leading-relaxed text-amber-900">
                      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                      <span>
                        Total payable ₹{previewTotalPayable} exceeds ₹
                        {localPreview.highValueThresholdInr} (subtotal ₹
                        {localPreview.subtotal} + ₹{previewDeliveryFee} delivery + ₹
                        {previewTaxAmount} GST). Please confirm once more before placing.
                      </span>
                    </p>
                    <div className="flex gap-2">
                      <Button
                        variant="danger"
                        className="flex-1"
                        disabled={streaming}
                        onClick={() => void sendMessage('', 'APPROVE_HIGH_VALUE')}
                      >
                        Approve High-Value Order (₹{previewTotalPayable})
                      </Button>
                      <Button
                        variant="outline"
                        disabled={streaming}
                        onClick={() => void sendMessage('', 'CANCEL_PREVIEW')}
                      >
                        Cancel
                      </Button>
                    </div>
                  </div>
                ) : (
                  <div className="mt-4 flex gap-2">
                    <Button
                      variant="emerald"
                      className="flex-1"
                      disabled={streaming}
                      onClick={() => void sendMessage('', 'CONFIRM_ORDER')}
                    >
                      Confirm &amp; Place Order (₹{previewTotalPayable})
                    </Button>
                    <Button
                      variant="outline"
                      disabled={streaming}
                      onClick={() => void sendMessage('', 'CANCEL_PREVIEW')}
                    >
                      Hold
                    </Button>
                  </div>
                )}
              </Card>
            );
          })()}

        {activeOrders.length > 0 && (
          <Card className="p-4">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-ink-900">
                Active {activeOrders.length === 1 ? 'order' : 'orders'}
              </span>
              <Link
                href="/orders"
                className="text-xs font-medium text-brand-600 hover:underline"
              >
                Track all
              </Link>
            </div>
            <div className="mt-2.5 space-y-2">
              {activeOrders.map((ord) => (
                <div
                  key={ord.orderId}
                  className="rounded-xl border border-line bg-canvas p-3 text-xs"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium text-ink-900">
                      {ord.restaurantName}
                    </span>
                    <Badge tone="brand">
                      {formatOrderStatusLabel(ord.status)}
                    </Badge>
                  </div>
                  <p className="mt-1 text-[11px] text-ink-500">
                    {ord.history[ord.history.length - 1]?.note}
                  </p>
                </div>
              ))}
            </div>
          </Card>
        )}
      </aside>
    </div>
  );
}
