'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import {
  SUPPORTED_LANGUAGES,
  TERMINAL_ORDER_STATUSES,
  type AgentState,
  type CartOutput,
  type OrderOutput,
  type OrderStatus,
  type PreferredLanguage,
  type PreviewOrderOutput,
} from '@twiggy/shared';
import {
  AlertTriangle,
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  CloudRain,
  CloudSun,
  Globe2,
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
  ShieldAlert,
  ShieldCheck,
  ShoppingBag,
  Sparkles,
  Square,
  Sun,
  Trash2,
  Users,
  Volume2,
  VolumeX,
  Wrench,
  XCircle,
} from 'lucide-react';
import { useAuth } from '@/components/auth-context';
import { useVoiceMode } from '@/components/use-voice-mode';
import { Badge, Button, Card, Input } from '@/components/ui/primitives';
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
  PLACED: 'Your order has been placed (simulated lifecycle started).',
  ACCEPTED: 'Order accepted by restaurant.',
  PREPARING: 'Restaurant is actively preparing your food.',
  OUT_FOR_DELIVERY: 'Your food is out for delivery (simulated).',
  DELIVERED: 'Your food has been delivered. Enjoy your meal!',
  CANCELLED: 'Your order was cancelled.',
};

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
  const [modelSwitches, setModelSwitches] = useState(0);
  const [localCart, setLocalCart] = useState<CartOutput | null>(null);
  const [localPreview, setLocalPreview] = useState<PreviewOrderOutput | null>(null);
  const [trackedOrders, setTrackedOrders] = useState<OrderOutput[]>([]);
  const [orderStreamLive, setOrderStreamLive] = useState(false);

  const [language, setLanguage] = useState<PreferredLanguage>('auto');
  const [voiceLocale, setVoiceLocale] = useState<'en-IN' | 'hi-IN'>('en-IN');
  const [contextualData, setContextualData] = useState<ContextualSnapshot | null>(null);
  const [showQuickContext, setShowQuickContext] = useState(true);

  const [input, setInput] = useState('');
  const [streaming, setStreaming] = useState(false);
  const [lastFailedTurn, setLastFailedTurn] = useState<{
    text: string;
    idempotencyKey: string;
    conversationId?: string;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [expandedTraces, setExpandedTraces] = useState<Record<string, boolean>>({});

  const abortRef = useRef<AbortController | null>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const seenOrderEventSeqRef = useRef<Set<string>>(new Set());

  const speechLocale = voiceLocale;
  const voice = useVoiceMode(speechLocale, language);

  useEffect(() => {
    if (language === 'hindi' || language === 'hinglish') {
      setVoiceLocale('hi-IN');
    } else if (language === 'english') {
      setVoiceLocale('en-IN');
    }
  }, [language]);

  useEffect(() => {
    setLocalCart(cart);
  }, [cart]);

  useEffect(() => {
    setLocalPreview(pendingConfirmation);
  }, [pendingConfirmation]);

  useEffect(() => {
    if (profile?.preferredLanguage) {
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
      // Ignore sidebar fetch error
    }
  }, [user]);

  const loadContextual = useCallback(async () => {
    if (!user) return;
    try {
      const res = await apiFetch<ContextualSnapshot>(
        '/api/recommendations/contextual?limit=4',
      );
      setContextualData(res);
    } catch {
      // Contextual is optional
    }
  }, [user]);

  useEffect(() => {
    if (user) {
      void loadConversations();
      void loadContextual();
    }
  }, [user, loadConversations, loadContextual]);

  // G3: Live SSE order tracking pushed directly into the Genie chat timeline (with Last-Event-ID recovery)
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

    async function connectOrdersSse() {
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
        if (!res.ok || !res.body) {
          throw new Error(`Order stream HTTP ${res.status}`);
        }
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
              // Seed seen events from snapshot so history doesn't spam chat on initial open
              for (const o of payload.orders) {
                for (const h of o.history) {
                  seenOrderEventSeqRef.current.add(`${o.orderId}:${h.status}:${h.seq ?? h.timestamp}`);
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
                const statusMsg = `${ORDER_STATUS_TEXT[ord.status]} (${ord.orderId} • ${ord.restaurantName})`;
                setMessages((prev) => [
                  ...prev,
                  {
                    id: `ord_evt_${dedupKey}`,
                    role: 'order_event',
                    content: statusMsg,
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
            void connectOrdersSse();
          }, delay);
        }
      }
    }

    void connectOrdersSse();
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
    try {
      await apiFetch('/api/preferences/settings', {
        method: 'PATCH',
        body: JSON.stringify({ preferredLanguage: nextLang }),
      });
      await refreshSession();
    } catch {
      // ignore setting sync error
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
      setError('Could not load conversation history.');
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
    setLivePhase('Understanding your request');

    const turnIdemKey =
      options?.idempotencyKey ??
      `turn_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    let streamConversationId: string | undefined =
      options?.conversationId ?? activeConvId;

    const displayUserText =
      text.trim() ||
      (action === 'APPROVE_HIGH_VALUE'
        ? 'Approve high-value order (> ₹2,000)'
        : action === 'CONFIRM_ORDER'
          ? 'Confirm & place order'
          : 'Cancel order preview');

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
        let cleanMsg = `Chat error (${res.status})`;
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
            accumulatedText = accumulatedText || 'Generation cancelled.';
          } else if (eventName === 'error') {
            throw new Error(
              typeof payload.message === 'string' ? payload.message : 'Stream error',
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
            voice.speak(accumulatedText);
          }
        }
      }

      await refreshCart();
      await loadConversations();
    } catch (err) {
      const aborted = controller.signal.aborted;
      const msg = aborted
        ? 'Response cancelled cleanly.'
        : err instanceof Error
          ? err.message
          : 'Genie encountered an error.';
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
            ? { ...m, content: aborted ? '_Cancelled._' : `Error: ${msg}` }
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
    // Check spoken confirmation safety first when preview confirmation is pending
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
            reason: string;
          };
        }>('/api/voice/normalize', {
          method: 'POST',
          body: JSON.stringify({ transcript: clean }),
        });
        if (!safety.approvalSafety.isExplicitApproval && !safety.approvalSafety.isCancellation) {
          // Send as ordinary message rather than letting ambiguous speech trigger approval
          voice.setEditableTranscript('');
          await sendMessage(clean, undefined, { fromVoice: true });
          return;
        }
      } catch {
        // Backend orchestrator still enforces identical explicit check deterministically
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
      setError(err instanceof Error ? err.message : 'Failed to update cart item.');
    }
  };

  const requestManualPreview = async () => {
    try {
      const res = await apiFetch<{ preview: PreviewOrderOutput }>('/api/orders/preview', {
        method: 'POST',
        body: JSON.stringify({ enforceBudget: true }),
      });
      setLocalPreview(res.preview);
      setAgentState(
        res.preview.requiresHighValueApproval
          ? 'AWAITING_HIGH_VALUE_APPROVAL'
          : 'AWAITING_CONFIRMATION',
      );
      await refreshCart();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Preview failed.');
    }
  };

  if (!authLoading && !user) {
    return (
      <div className="mx-auto max-w-2xl px-4 py-16 text-center">
        <Card className="p-8">
          <Sparkles className="mx-auto h-10 w-10 text-brand-500" />
          <h1 className="mt-3 text-2xl font-bold">Sign in to chat with Genie</h1>
          <p className="mt-2 text-sm text-ink-500">
            Genie binds every MCP tool execution, preference memory, voice order, and live order stream to your authenticated account.
          </p>
          <div className="mt-6 flex justify-center gap-3">
            <Link href="/login">
              <Button>Log In / Eval Session</Button>
            </Link>
            <Link href="/signup">
              <Button variant="outline">Create Account</Button>
            </Link>
          </div>
        </Card>
      </div>
    );
  }

  const activeOrders = trackedOrders.filter((o) => !TERMINAL_ORDER_STATUSES.has(o.status));

  return (
    <div className="mx-auto grid w-full max-w-7xl min-w-0 gap-5 px-3 py-4 sm:px-6 sm:py-6 lg:grid-cols-12">
      {/* Left Sidebar: Conversations, Memory & Active Order Cards */}
      <aside className="hidden min-w-0 space-y-4 lg:col-span-3 lg:block">
        <Card className="flex max-h-[28rem] flex-col p-4">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-bold text-ink-900">Conversations</h2>
            <Button size="sm" variant="outline" onClick={startNewConversation}>
              + New
            </Button>
          </div>
          <div className="mt-3 flex-1 space-y-1.5 overflow-y-auto">
            {conversations.length === 0 ? (
              <p className="py-6 text-center text-xs text-ink-400">
                No previous chats yet.
              </p>
            ) : (
              conversations.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  onClick={() => selectConversation(c.id)}
                  className={`w-full rounded-xl px-3 py-2 text-left text-xs transition ${
                    activeConvId === c.id
                      ? 'bg-brand-50 font-semibold text-brand-700'
                      : 'text-ink-700 hover:bg-stone-100'
                  }`}
                >
                  <p className="truncate">{c.title}</p>
                  <p className="mt-0.5 text-[10px] uppercase text-ink-400">
                    {c.state}
                  </p>
                </button>
              ))
            )}
          </div>

          <div className="mt-3 border-t border-stone-100 pt-3 text-[11px] text-ink-500">
            <div className="flex items-center justify-between">
              <span className="font-semibold text-ink-700">Active Guardrails</span>
              <Link href="/profile" className="text-brand-600 hover:underline">
                Settings
              </Link>
            </div>
            <p className="mt-1">
              Diet: <strong>{profile?.diet}</strong>
            </p>
            <p>
              Allergens:{' '}
              {profile?.allergens.length ? profile.allergens.join(', ') : 'none'}
            </p>
            <p>
              Memory:{' '}
              {profile?.memoryOptOut ? 'Opted out' : 'Enabled'}
            </p>
          </div>
        </Card>

        {/* G3 Quick Multi-Order Status Summary */}
        <Card className="p-4">
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-bold uppercase tracking-wide text-ink-700">
              Live Order Stream (Simulator)
            </h3>
            <Badge tone={orderStreamLive ? 'emerald' : 'neutral'}>
              {orderStreamLive ? 'SSE Live' : 'Offline'}
            </Badge>
          </div>
          {trackedOrders.length === 0 ? (
            <p className="mt-2 text-xs text-ink-400">
              No active orders yet. Status updates appear directly inside chat.
            </p>
          ) : (
            <div className="mt-3 space-y-2">
              {trackedOrders.slice(0, 3).map((ord) => (
                <div
                  key={ord.orderId}
                  className="rounded-xl border border-stone-200 bg-stone-50 p-2.5 text-xs"
                >
                  <div className="flex items-center justify-between gap-1">
                    <span className="font-mono font-bold text-ink-900">
                      {ord.orderId}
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
                      {ord.status}
                    </Badge>
                  </div>
                  <p className="mt-0.5 truncate text-[11px] text-ink-600">
                    {ord.restaurantName} • ₹{ord.totalPayable ?? ord.subtotal}
                  </p>
                </div>
              ))}
            </div>
          )}
        </Card>
      </aside>

      {/* Center: Genie Streaming Chat, Voice, Hinglish, Live Traces & In-Chat Tracking */}
      <section className="min-w-0 lg:col-span-5">
        <Card className="flex h-[calc(100vh-8rem)] min-h-[28rem] min-w-0 flex-col overflow-hidden">
          {/* Header Bar */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-stone-100 px-4 py-3">
            <div className="flex items-center gap-2">
              <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-brand-500 text-white">
                <Bot className="h-4 w-4" />
              </div>
              <div>
                <h1 className="text-sm font-bold text-ink-900">Twiggy Genie</h1>
                <p className="text-[11px] text-ink-500">
                  {livePhase ? (
                    <span className="inline-flex items-center gap-1 font-medium text-brand-700">
                      <Loader2 className="h-3 w-3 animate-spin" />
                      {livePhase}
                    </span>
                  ) : (
                    <>
                      State:{' '}
                      <span className="font-mono font-semibold text-brand-700">
                        {agentState}
                      </span>
                    </>
                  )}
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              {/* Bonus 2: Language selector */}
              <label className="inline-flex items-center gap-1 rounded-lg border border-stone-200 bg-stone-50 px-2 py-1 text-[11px] font-semibold text-ink-700">
                <Globe2 className="h-3.5 w-3.5 text-brand-600" />
                <select
                  aria-label="Response language"
                  value={language}
                  onChange={(e) =>
                    void handleLanguageChange(e.target.value as PreferredLanguage)
                  }
                  className="bg-transparent text-[11px] font-semibold capitalize outline-none"
                >
                  {SUPPORTED_LANGUAGES.map((lang) => (
                    <option key={lang} value={lang}>
                      {lang}
                    </option>
                  ))}
                </select>
              </label>

              {/* Explicit Voice STT Locale Selector */}
              <label
                className="inline-flex items-center gap-1 rounded-lg border border-stone-200 bg-stone-50 px-2 py-1 text-[11px] font-semibold text-ink-700"
                title="Microphone speech-to-text locale"
              >
                <Mic className="h-3.5 w-3.5 text-brand-600" />
                <select
                  aria-label="Voice input locale"
                  value={voiceLocale}
                  onChange={(e) => setVoiceLocale(e.target.value as 'en-IN' | 'hi-IN')}
                  className="bg-transparent text-[11px] font-semibold outline-none"
                >
                  <option value="en-IN">en-IN</option>
                  <option value="hi-IN">hi-IN (Hindi/Hinglish)</option>
                </select>
              </label>

              {/* Bonus 1: Spoken TTS Toggle + Pause/Resume/Stop */}
              {voice.ttsSupported && (
                <div className="flex items-center gap-1">
                  <Button
                    type="button"
                    size="icon"
                    variant={voice.ttsEnabled ? 'outline' : 'ghost'}
                    onClick={() => voice.setTtsEnabled((v) => !v)}
                    title={voice.ttsEnabled ? 'Disable spoken replies' : 'Speak Genie replies'}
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
                      variant="outline"
                      onClick={voice.pauseSpeech}
                      title="Pause speech"
                    >
                      <Pause className="h-3.5 w-3.5" />
                    </Button>
                  )}
                  {voice.ttsStatus === 'paused' && (
                    <Button
                      type="button"
                      size="icon"
                      variant="outline"
                      onClick={voice.resumeSpeech}
                      title="Resume speech"
                    >
                      <Play className="h-3.5 w-3.5" />
                    </Button>
                  )}
                  {voice.ttsStatus !== 'idle' && (
                    <Button
                      type="button"
                      size="icon"
                      variant="ghost"
                      onClick={voice.stopSpeech}
                      title="Stop speech"
                    >
                      <Square className="h-3.5 w-3.5 text-rose-600" />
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

          {/* Contextual Bar: Time-of-Day + Weather + Usual + Group Order */}
          <div className="border-b border-stone-100 bg-stone-50/80 px-4 py-2">
            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
              <div className="flex flex-wrap items-center gap-1.5">
                {contextualData?.contextualEnabled && (
                  <Badge tone="neutral" className="gap-1">
                    <Sun className="h-3 w-3 text-amber-500" />
                    {contextualData.istTime} IST ({contextualData.mealSlot})
                  </Badge>
                )}
                {contextualData?.weatherEnabled && contextualData.weather && (
                  <Badge
                    tone={contextualData.weather.available ? 'brand' : 'neutral'}
                    className="gap-1"
                  >
                    {contextualData.weather.category === 'rainy' ? (
                      <CloudRain className="h-3 w-3" />
                    ) : (
                      <CloudSun className="h-3 w-3" />
                    )}
                    {contextualData.weather.available
                      ? `${contextualData.weather.temperatureC ?? ''}°C • ${contextualData.weather.observationType === 'forecast' ? 'Forecast' : 'Live'}`
                      : 'Weather unavailable'}
                  </Badge>
                )}
              </div>

              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setShowQuickContext((v) => !v)}
                  className="font-semibold text-brand-700 hover:underline"
                >
                  {showQuickContext ? 'Hide shortcuts' : 'Quick actions'}
                </button>
              </div>
            </div>

            {showQuickContext && (
              <div className="mt-2 flex flex-wrap gap-1.5">
                {!profile?.memoryOptOut && (
                  <button
                    type="button"
                    disabled={streaming}
                    onClick={() => void sendMessage('Order my usual')}
                    className="inline-flex items-center gap-1 rounded-full border border-stone-200 bg-white px-2.5 py-1 text-[11px] font-semibold text-ink-700 hover:border-brand-300 hover:text-brand-700"
                  >
                    <History className="h-3 w-3" />
                    Order My Usual
                  </button>
                )}
                <Link
                  href="/group"
                  className="inline-flex items-center gap-1 rounded-full border border-stone-200 bg-white px-2.5 py-1 text-[11px] font-semibold text-ink-700 hover:border-brand-300 hover:text-brand-700"
                >
                  <Users className="h-3 w-3" />
                  Group Link Order
                </Link>
                {contextualData?.recommendations.slice(0, 2).map((rec) => (
                  <button
                    key={rec.dishId}
                    type="button"
                    disabled={streaming}
                    onClick={() =>
                      void sendMessage(
                        `Order 1 ${rec.dishName} (${rec.dishId}) from ${rec.restaurantName}`,
                      )
                    }
                    className="inline-flex items-center gap-1 rounded-full border border-brand-200 bg-brand-50/70 px-2.5 py-1 text-[11px] font-semibold text-brand-800 hover:bg-brand-100"
                  >
                    {rec.dishName} • ₹{rec.price}
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* Main Chat Feed */}
          <div className="flex-1 space-y-4 overflow-y-auto p-4">
            {messages.length === 0 && (
              <div className="py-6 text-center">
                <Sparkles className="mx-auto h-9 w-9 text-brand-500" />
                <h2 className="mt-3 text-base font-bold text-ink-900">
                  What are you craving in {profile?.city ?? 'your city'}?
                </h2>
                <p className="mt-1 text-xs text-ink-500">
                  Ask by text or voice in English, Hinglish, or Hindi. Genie verifies policies, previews, waits for explicit approval, and pushes simulated live order updates right here.
                </p>
                {contextualData?.weather?.available &&
                  contextualData.weather.foodSuggestionPrompt && (
                    <p className="mx-auto mt-2 max-w-sm rounded-xl bg-brand-50/70 px-3 py-2 text-xs text-brand-800">
                      {contextualData.weather.foodSuggestionPrompt}
                    </p>
                  )}
                <div className="mt-4 flex flex-wrap justify-center gap-2">
                  {SAMPLE_PROMPTS.map((sample) => (
                    <button
                      key={sample}
                      type="button"
                      onClick={() => void sendMessage(sample)}
                      className="rounded-xl border border-stone-200 bg-stone-50 px-3 py-2 text-left text-xs font-medium text-ink-700 hover:border-brand-300 hover:bg-brand-50"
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
                    className="rounded-2xl border border-emerald-200 bg-emerald-50/70 p-3 text-xs text-emerald-950"
                  >
                    <div className="flex items-center justify-between">
                      <span className="inline-flex items-center gap-1.5 font-bold">
                        <CheckCircle2 className="h-4 w-4 text-emerald-600" />
                        Live Update • {msg.order.orderId}
                      </span>
                      <Badge tone="emerald">{msg.order.status}</Badge>
                    </div>
                    <p className="mt-1 font-medium">{msg.content}</p>
                    <p className="mt-1 text-[10px] text-emerald-700">
                      Simulated delivery lifecycle (not a live physical courier)
                    </p>
                  </div>
                );
              }

              return (
                <div
                  key={msg.id}
                  className={`flex flex-col ${
                    msg.role === 'user' ? 'items-end' : 'items-start'
                  }`}
                >
                  {msg.role === 'assistant' &&
                    msg.toolTraces &&
                    msg.toolTraces.length > 0 && (
                      <div className="mb-2 w-full max-w-[94%] space-y-1.5">
                        {msg.toolTraces.map((trace) => {
                          const open = expandedTraces[trace.toolCallId] ?? false;
                          return (
                            <div
                              key={trace.toolCallId}
                              className="rounded-xl border border-stone-200 bg-stone-50 px-3 py-2 text-xs"
                            >
                              <button
                                type="button"
                                onClick={() =>
                                  setExpandedTraces((prev) => ({
                                    ...prev,
                                    [trace.toolCallId]: !open,
                                  }))
                                }
                                className="flex w-full items-center justify-between gap-2 text-left"
                              >
                                <span className="flex items-center gap-1.5 font-mono font-semibold text-ink-800">
                                  {trace.status === 'running' ? (
                                    <Loader2 className="h-3.5 w-3.5 animate-spin text-brand-600" />
                                  ) : (
                                    <Wrench className="h-3.5 w-3.5 text-brand-600" />
                                  )}
                                  {trace.toolName}
                                </span>
                                <span className="flex items-center gap-2">
                                  <Badge
                                    tone={
                                      trace.status === 'running'
                                        ? 'brand'
                                        : trace.status === 'success'
                                          ? 'emerald'
                                          : trace.status === 'blocked'
                                            ? 'amber'
                                            : 'rose'
                                    }
                                  >
                                    {trace.status === 'running'
                                      ? 'running'
                                      : `${trace.status} • ${trace.durationMs}ms`}
                                  </Badge>
                                  {open ? (
                                    <ChevronDown className="h-3.5 w-3.5" />
                                  ) : (
                                    <ChevronRight className="h-3.5 w-3.5" />
                                  )}
                                </span>
                              </button>
                              <p className="mt-1 text-[11px] text-ink-600">
                                {trace.summary}
                              </p>
                              {trace.error && (
                                <p className="mt-1 text-[11px] font-medium text-rose-700">
                                  {trace.error}
                                </p>
                              )}
                              {open && (
                                <pre className="mt-2 overflow-x-auto rounded-lg bg-stone-900 p-2 font-mono text-[10px] text-stone-100">
                                  {JSON.stringify(trace.args, null, 2)}
                                </pre>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}

                  <div
                    className={`max-w-[90%] whitespace-pre-wrap rounded-2xl px-4 py-3 text-sm leading-relaxed ${
                      msg.role === 'user'
                        ? 'bg-stone-900 text-white'
                        : 'border border-stone-200 bg-white text-ink-900 shadow-sm'
                    }`}
                  >
                    {msg.isVoiceInput && (
                      <span className="mb-1 inline-flex items-center gap-1 rounded bg-white/15 px-1.5 py-0.5 text-[10px] font-semibold">
                        <Mic className="h-3 w-3" /> Voice transcript
                      </span>
                    )}
                    <div>
                      {msg.content || (
                        <span className="inline-flex items-center gap-1.5 text-xs text-ink-400">
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          {livePhase ?? 'Genie is processing tools & checking policies...'}
                        </span>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
            <div ref={messagesEndRef} />
          </div>

          {/* Friendly Provider Failover Notice (no raw provider errors/keys shown) */}
          {providerNotice && (
            <div className="mx-3 mb-2 flex items-center justify-between gap-2 rounded-xl border border-brand-200 bg-brand-50 px-3 py-2 text-xs text-brand-900">
              <span>
                {providerNotice}
                {modelSwitches > 0 ? ` (${modelSwitches} switch${modelSwitches === 1 ? '' : 'es'} in chat)` : ''}
              </span>
              <button
                type="button"
                onClick={() => setProviderNotice(null)}
                className="shrink-0 text-[11px] font-semibold text-brand-700 hover:underline"
              >
                Dismiss
              </button>
            </div>
          )}

          {/* Separate Banners: Genie LLM Chat Error vs. Voice Transcription (STT) Error */}
          {error && (
            <div className="mx-3 mb-2 flex min-w-0 flex-col gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800 sm:flex-row sm:items-start sm:justify-between">
              <div className="min-w-0 break-words leading-relaxed">
                <strong className="mr-1.5 font-bold uppercase tracking-wide text-[10px]">
                  Genie Chat Error:
                </strong>
                {error}
              </div>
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
            <div className="mx-3 mb-2 flex min-w-0 flex-col gap-2 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900 sm:flex-row sm:items-start sm:justify-between">
              <div className="min-w-0 break-words leading-relaxed">
                <strong className="mr-1.5 font-bold uppercase tracking-wide text-[10px]">
                  Voice Transcription Error:
                </strong>
                {voice.voiceError}
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => void voice.startListening()}
                >
                  <RefreshCw className="h-3 w-3" />
                  Retry mic
                </Button>
                {voice.recognitionSupported &&
                  voice.serverSttAvailable &&
                  voice.voiceErrorCode !== 'network' && (
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => void voice.startBrowserDictation()}
                    >
                      <Mic className="h-3 w-3" />
                      Browser Dictation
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
                      <Mic className="h-3 w-3" />
                      Server STT
                    </Button>
                  )}
              </div>
            </div>
          )}

          {/* Bonus 1: Editable Voice Transcript Review Bar (Never bypasses confirmation!) */}
          {(voice.listening ||
            voice.serverRecording ||
            voice.transcribingServer ||
            voice.editableTranscript ||
            voice.voiceModeNotice) && (
            <div className="mx-3 mb-2 min-w-0 rounded-xl border border-brand-200 bg-brand-50/70 p-2.5">
              <div className="flex items-center justify-between gap-2 text-[11px] font-semibold text-brand-800">
                <span className="inline-flex min-w-0 items-center gap-1.5">
                  {voice.listening ? (
                    <>
                      <span className="h-2 w-2 shrink-0 animate-ping rounded-full bg-rose-600" />
                      <span className="truncate">
                        Browser listening ({speechLocale}) — review before sending
                      </span>
                    </>
                  ) : voice.serverRecording ? (
                    <>
                      <span className="h-2 w-2 shrink-0 animate-ping rounded-full bg-amber-600" />
                      <span className="truncate">
                        Recording ({Math.floor(voice.recordingSeconds / 60)}:
                        {String(voice.recordingSeconds % 60).padStart(2, '0')} /{' '}
                        {Math.floor(voice.maxDurationSeconds / 60)}:
                        {String(voice.maxDurationSeconds % 60).padStart(2, '0')}) •{' '}
                        {voice.serverSttProvider ?? 'server STT'} ({speechLocale})
                      </span>
                    </>
                  ) : voice.transcribingServer ? (
                    <>
                      <Loader2 className="h-3 w-3 shrink-0 animate-spin" />
                      Transcribing audio via {voice.serverSttProvider ?? 'free server STT'}...
                    </>
                  ) : (
                    <span className="truncate">
                      Edit voice transcript before sending
                      {voice.lastUsedProvider ? ` • ${voice.lastUsedProvider}` : ''}
                    </span>
                  )}
                </span>
                <button
                  type="button"
                  onClick={() => {
                    voice.discardVoice();
                  }}
                  className="shrink-0 text-ink-500 hover:text-ink-800"
                >
                  Discard
                </button>
              </div>
              {voice.voiceModeNotice && (
                <p className="mt-1 text-[11px] text-brand-700">
                  {voice.voiceModeNotice}
                </p>
              )}
              {voice.serverRecording && (
                <div className="mt-1.5 flex items-center gap-2">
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
                <p className="mt-1 text-xs italic text-ink-500">
                  Hearing: “{voice.interimTranscript}”
                </p>
              )}
              <div className="mt-2 flex gap-2">
                <Input
                  value={voice.editableTranscript}
                  onChange={(e) => voice.setEditableTranscript(e.target.value)}
                  placeholder="Edit recognized speech..."
                  className="bg-white text-xs"
                />
                <Button
                  type="button"
                  size="sm"
                  disabled={!voice.editableTranscript.trim() || streaming}
                  onClick={() => void handleSendVoiceTranscript()}
                >
                  Send Voice
                </Button>
              </div>
              <p className="mt-1 text-[10px] text-ink-500">
                Free STT only (Groq → Faster-Whisper → Browser). Voice never bypasses order preview or ₹2,000 rules.
              </p>
            </div>
          )}

          {/* Input Bar */}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void sendMessage(input);
            }}
            className="flex items-center gap-2 border-t border-stone-100 p-3"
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
                  ? 'Stop recording & transcribe via backend STT'
                  : voice.listening
                    ? 'Stop recording'
                    : voice.serverSttAvailable
                      ? `Voice ordering (${voice.serverSttProvider ?? 'free server STT'}${voice.serverFallbackAvailable ? ' → local fallback' : ''})`
                      : voice.recognitionSupported
                        ? 'Voice ordering (Browser Web Speech fallback)'
                        : 'Voice status & fallback'
              }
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
                  ? 'Genie se puchho (e.g. spicy veg 300 ke andar, order my usual)...'
                  : 'Ask Genie (e.g. spicy veg under ₹300, make it two, order my usual)...'
              }
              value={input}
              disabled={streaming}
              onChange={(e) => setInput(e.target.value)}
            />
            {streaming ? (
              <Button
                type="button"
                variant="danger"
                onClick={() => abortRef.current?.abort()}
                title="Cancel response"
              >
                <XCircle className="h-4 w-4" />
              </Button>
            ) : (
              <Button type="submit" disabled={!input.trim()}>
                <Send className="h-4 w-4" />
              </Button>
            )}
          </form>
        </Card>
      </section>

      {/* Right Panel: Live Cart + Confirmation Gate + Active Simulator Orders */}
      <aside className="min-w-0 lg:col-span-4">
        <div className="space-y-4">
          <Card className="p-5">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <ShoppingBag className="h-5 w-5 text-brand-600" />
                <h2 className="text-base font-bold text-ink-900">Live Cart</h2>
              </div>
              {localCart && <Badge tone="neutral">v{localCart.version}</Badge>}
            </div>

            {!localCart || localCart.items.length === 0 ? (
              <div className="py-7 text-center">
                <p className="text-sm text-ink-500">Your cart is empty.</p>
                <p className="mt-1 text-xs text-ink-400">
                  Items added by Genie or Discovery appear here immediately.
                </p>
              </div>
            ) : (
              <div className="mt-4 space-y-3">
                <div className="flex items-center justify-between text-xs font-semibold text-ink-600">
                  <span>{localCart.restaurantName}</span>
                  {localCart.estimatedEtaMinutes && (
                    <span className="inline-flex items-center gap-1 text-brand-700">
                      <Clock className="h-3.5 w-3.5" />
                      {localCart.estimatedEtaMinutes} min ETA
                    </span>
                  )}
                </div>

                <div className="divide-y divide-stone-100">
                  {localCart.items.map((item) => (
                    <div
                      key={item.dishId}
                      className="flex items-center justify-between gap-2 py-2.5"
                    >
                      <div className="min-w-0">
                        <p className="truncate text-sm font-semibold text-ink-900">
                          {item.dishName}
                        </p>
                        <p className="text-xs text-ink-500">
                          ₹{item.unitPrice} × {item.quantity} = ₹{item.lineTotal}
                        </p>
                      </div>
                      <div className="flex items-center gap-1">
                        <Button
                          size="icon"
                          variant="outline"
                          className="h-7 w-7"
                          onClick={() =>
                            updateCartQty(item.dishId, item.quantity - 1)
                          }
                        >
                          {item.quantity === 1 ? (
                            <Trash2 className="h-3 w-3 text-rose-600" />
                          ) : (
                            <Minus className="h-3 w-3" />
                          )}
                        </Button>
                        <span className="w-6 text-center text-xs font-bold">
                          {item.quantity}
                        </span>
                        <Button
                          size="icon"
                          variant="outline"
                          className="h-7 w-7"
                          onClick={() =>
                            updateCartQty(item.dishId, item.quantity + 1)
                          }
                        >
                          <Plus className="h-3 w-3" />
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>

                <div className="space-y-1 border-t border-stone-200 pt-3 text-xs text-ink-600">
                  <div className="flex items-center justify-between">
                    <span>Subtotal</span>
                    <span>₹{localCart.subtotal}</span>
                  </div>
                  <div className="flex items-center justify-between">
                    <span>Delivery fee</span>
                    <span>₹{localCart.deliveryFee ?? 0}</span>
                  </div>
                  <div className="flex items-center justify-between">
                    <span>GST ({localCart.taxRatePercent ?? 5}%)</span>
                    <span>₹{localCart.taxAmount ?? 0}</span>
                  </div>
                  <div className="flex items-center justify-between pt-1 text-base font-extrabold text-ink-900">
                    <span>Total payable</span>
                    <span>
                      ₹
                      {localCart.totalPayable ??
                        localCart.subtotal +
                          (localCart.deliveryFee ?? 0) +
                          (localCart.taxAmount ?? 0)}
                    </span>
                  </div>
                  {localCart.exceedsBudget && (
                    <p className="mt-1 text-xs font-semibold text-rose-700">
                      Exceeds your profile budget of ₹{localCart.budgetLimit}.
                    </p>
                  )}
                </div>

                {!localPreview && (
                  <Button
                    variant="outline"
                    className="w-full"
                    onClick={requestManualPreview}
                  >
                    Generate Order Preview
                  </Button>
                )}
              </div>
            )}
          </Card>

          {localPreview && (
            <Card className="border-2 border-brand-500 bg-gradient-to-br from-white to-brand-50/40 p-5 shadow-soft">
              <div className="flex items-center justify-between">
                <Badge tone="brand" className="font-bold">
                  <ShieldCheck className="h-3.5 w-3.5" />
                  Order Confirmation Required
                </Badge>
                <span className="font-mono text-[10px] text-ink-500">
                  v{localPreview.cartVersion}
                </span>
              </div>

              {(() => {
                const previewDeliveryFee = localPreview.deliveryFee ?? 0;
                const previewTaxRate = localPreview.taxRatePercent ?? 5;
                const previewTaxAmount = localPreview.taxAmount ?? 0;
                const previewTotalPayable =
                  localPreview.totalPayable ??
                  localPreview.subtotal + previewDeliveryFee + previewTaxAmount;

                return (
                  <>
                    <div className="mt-3 space-y-1.5 text-sm text-ink-800">
                      <p className="font-bold">{localPreview.restaurantName}</p>
                      <p className="text-xs text-ink-600">
                        Deliver to:{' '}
                        {localPreview.deliveryAddress ??
                          `${localPreview.deliveryCity} city-centre fallback`}
                      </p>
                      <div className="space-y-1 rounded-xl border border-stone-200 bg-white/80 p-2.5 text-xs text-ink-700">
                        <div className="flex items-center justify-between">
                          <span>Subtotal</span>
                          <span>₹{localPreview.subtotal}</span>
                        </div>
                        <div className="flex items-center justify-between">
                          <span>Delivery fee</span>
                          <span>₹{previewDeliveryFee}</span>
                        </div>
                        <div className="flex items-center justify-between">
                          <span>GST ({previewTaxRate}%)</span>
                          <span>₹{previewTaxAmount}</span>
                        </div>
                        <div className="flex items-center justify-between border-t border-stone-200 pt-1 font-extrabold text-ink-900">
                          <span>Total payable</span>
                          <span>₹{previewTotalPayable}</span>
                        </div>
                      </div>
                      <p className="text-xs text-ink-600">
                        ETA: <strong>{localPreview.estimatedEtaMinutes} min</strong>
                      </p>
                      <p className="font-mono text-[10px] text-ink-400">
                        Confirmation ID: {localPreview.confirmationId}
                      </p>
                    </div>

                    <div className="mt-3 rounded-xl bg-amber-50 p-2.5 text-[11px] text-amber-900">
                      <ShieldAlert className="mb-1 inline h-3.5 w-3.5" />{' '}
                      {localPreview.allergenNotice}
                    </div>

                    {localPreview.requiresHighValueApproval &&
                    !localPreview.highValueApproved ? (
                      <div className="mt-4 space-y-2.5 rounded-xl border border-rose-200 bg-rose-50 p-3">
                        <p className="flex items-center gap-1.5 text-xs font-bold text-rose-800">
                          <AlertTriangle className="h-4 w-4 shrink-0" />
                          High-Value Order Warning (Subtotal &gt; ₹{localPreview.highValueThresholdInr})
                        </p>
                        <p className="text-xs text-rose-700">
                          This order has subtotal ₹{localPreview.subtotal} and total
                          payable ₹{previewTotalPayable} (incl. ₹{previewDeliveryFee}{' '}
                          delivery + ₹{previewTaxAmount} GST). Secondary explicit
                          approval is required before final placement is unlocked.
                        </p>
                        <div className="flex gap-2">
                          <Button
                            variant="danger"
                            className="flex-1"
                            disabled={streaming}
                            onClick={() => void sendMessage('', 'APPROVE_HIGH_VALUE')}
                          >
                            1. Approve High-Value Order (₹{previewTotalPayable})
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
                  </>
                );
              })()}
            </Card>
          )}

          {activeOrders.length > 0 && (
            <Card className="border-emerald-300 bg-emerald-50/70 p-4">
              <div className="flex items-center justify-between text-emerald-800">
                <span className="inline-flex items-center gap-1.5 font-bold">
                  <CheckCircle2 className="h-4 w-4" />
                  {activeOrders.length} Active Order{activeOrders.length > 1 ? 's' : ''}
                </span>
                <Link
                  href="/orders"
                  className="text-xs font-semibold text-emerald-700 hover:underline"
                >
                  Full Tracker →
                </Link>
              </div>
              <div className="mt-2.5 space-y-2">
                {activeOrders.map((ord) => (
                  <div
                    key={ord.orderId}
                    className="rounded-xl bg-white/90 p-2.5 text-xs shadow-xs"
                  >
                    <div className="flex items-center justify-between font-bold">
                      <span>{ord.orderId}</span>
                      <Badge tone="brand">{ord.status}</Badge>
                    </div>
                    <div className="mt-1.5 space-y-0.5 text-[11px] text-ink-600">
                      {ord.history.slice(-2).map((evt, idx) => (
                        <p key={`${ord.orderId}_${idx}`}>
                          • {evt.status}: {evt.note}
                        </p>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            </Card>
          )}
        </div>
      </aside>
    </div>
  );
}
