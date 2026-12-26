'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import type {
  AgentState,
  CartOutput,
  OrderOutput,
  PreviewOrderOutput,
} from '@twiggy/shared';
import {
  AlertTriangle,
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Mic,
  MicOff,
  Minus,
  Plus,
  Send,
  ShieldAlert,
  ShieldCheck,
  ShoppingBag,
  Sparkles,
  Trash2,
  Volume2,
  VolumeX,
  Wrench,
} from 'lucide-react';
import { useAuth } from '@/components/auth-context';
import { Badge, Button, Card, Input } from '@/components/ui/primitives';
import { API_BASE_URL, apiFetch, getStoredToken } from '@/lib/api';

interface ToolTrace {
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
  status: 'success' | 'error' | 'blocked';
  durationMs: number;
  summary: string;
  error?: string;
}

interface ChatMessageItem {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  toolTraces?: ToolTrace[];
  state?: AgentState;
}

interface ConversationListItem {
  id: string;
  title: string;
  state: string;
  updatedAt: string;
}

const SAMPLE_PROMPTS = [
  'Order something spicy under ₹300 that arrives in 30 minutes',
  'Show Jain-friendly meals nearby',
  'Thoda teekha aur jaldi aane wala kuch dikhao',
  'What is my latest order status?',
];

export default function GenieChatPage() {
  const {
    user,
    profile,
    cart,
    pendingConfirmation,
    refreshCart,
    loading: authLoading,
  } = useAuth();

  const [conversations, setConversations] = useState<ConversationListItem[]>([]);
  const [activeConvId, setActiveConvId] = useState<string | undefined>(undefined);
  const [messages, setMessages] = useState<ChatMessageItem[]>([]);
  const [agentState, setAgentState] = useState<AgentState>('IDLE');
  const [liveTraces, setLiveTraces] = useState<ToolTrace[]>([]);
  const [localCart, setLocalCart] = useState<CartOutput | null>(null);
  const [localPreview, setLocalPreview] = useState<PreviewOrderOutput | null>(null);
  const [recentOrder, setRecentOrder] = useState<OrderOutput | null>(null);

  const [input, setInput] = useState('');
  const [streaming, setStreaming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expandedTraces, setExpandedTraces] = useState<Record<string, boolean>>({});

  // Bonus: Voice & TTS state
  const [voiceSupported, setVoiceSupported] = useState(false);
  const [listening, setListening] = useState(false);
  const [ttsEnabled, setTtsEnabled] = useState(false);

  const messagesEndRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setLocalCart(cart);
  }, [cart]);

  useEffect(() => {
    setLocalPreview(pendingConfirmation);
  }, [pendingConfirmation]);

  useEffect(() => {
    if (typeof window !== 'undefined') {
      const w = window as unknown as {
        SpeechRecognition?: unknown;
        webkitSpeechRecognition?: unknown;
      };
      setVoiceSupported(Boolean(w.SpeechRecognition || w.webkitSpeechRecognition));
    }
  }, []);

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

  useEffect(() => {
    if (user) {
      void loadConversations();
    }
  }, [user, loadConversations]);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, liveTraces, streaming]);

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
    setActiveConvId(undefined);
    setMessages([]);
    setLiveTraces([]);
    setAgentState('IDLE');
    setRecentOrder(null);
    setError(null);
  };

  const speakText = (text: string) => {
    if (!ttsEnabled || typeof window === 'undefined' || !('speechSynthesis' in window)) {
      return;
    }
    window.speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(
      text.replace(/[*#`]/g, '').slice(0, 500),
    );
    utterance.lang = 'en-IN';
    window.speechSynthesis.speak(utterance);
  };

  const sendMessage = async (
    text: string,
    action?: 'CONFIRM_ORDER' | 'APPROVE_HIGH_VALUE' | 'CANCEL_PREVIEW',
  ) => {
    if ((!text.trim() && !action) || streaming) return;
    setError(null);
    setStreaming(true);
    setLiveTraces([]);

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
      { id: userMsgId, role: 'user', content: displayUserText },
      { id: assistantMsgId, role: 'assistant', content: '', toolTraces: [] },
    ]);
    if (!action) {
      setInput('');
    }

    try {
      const token = getStoredToken();
      const res = await fetch(`${API_BASE_URL}/api/chat`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          conversationId: activeConvId,
          message: text.trim(),
          ...(action ? { action } : {}),
          stream: true,
        }),
      });

      if (!res.ok || !res.body) {
        const errText = await res.text();
        throw new Error(errText || `Chat error (${res.status})`);
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let accumulatedText = '';
      const collectedTraces: ToolTrace[] = [];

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
            if (line.startsWith('event:')) {
              eventName = line.slice(6).trim();
            } else if (line.startsWith('data:')) {
              dataLines.push(line.slice(5).trim());
            }
          }
          if (dataLines.length === 0) continue;
          const payload = JSON.parse(dataLines.join('\n')) as Record<string, unknown>;

          if (eventName === 'state' && typeof payload.state === 'string') {
            setAgentState(payload.state as AgentState);
          } else if (eventName === 'text_delta' && typeof payload.delta === 'string') {
            accumulatedText += payload.delta;
            setMessages((prev) =>
              prev.map((m) =>
                m.id === assistantMsgId ? { ...m, content: accumulatedText } : m,
              ),
            );
          } else if (eventName === 'tool_trace' && payload.trace) {
            const trace = payload.trace as ToolTrace;
            collectedTraces.push(trace);
            setLiveTraces([...collectedTraces]);
            setMessages((prev) =>
              prev.map((m) =>
                m.id === assistantMsgId
                  ? { ...m, toolTraces: [...collectedTraces] }
                  : m,
              ),
            );
          } else if (eventName === 'cart' && payload.cart) {
            setLocalCart(payload.cart as CartOutput);
          } else if (eventName === 'preview') {
            setLocalPreview((payload.preview as PreviewOrderOutput | null) ?? null);
          } else if (eventName === 'order' && payload.order) {
            setRecentOrder(payload.order as OrderOutput);
          } else if (eventName === 'error') {
            throw new Error(
              typeof payload.message === 'string'
                ? payload.message
                : 'Stream error',
            );
          } else if (eventName === 'done') {
            if (typeof payload.conversationId === 'string') {
              setActiveConvId(payload.conversationId);
            }
            if (typeof payload.state === 'string') {
              setAgentState(payload.state as AgentState);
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
            if (payload.placedOrder) {
              setRecentOrder(payload.placedOrder as OrderOutput);
            }
            speakText(accumulatedText);
          }
        }
      }

      await refreshCart();
      await loadConversations();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Genie encountered an error.';
      setError(msg);
      setMessages((prev) =>
        prev.map((m) =>
          m.id === assistantMsgId && !m.content
            ? { ...m, content: `Error: ${msg}` }
            : m,
        ),
      );
    } finally {
      setStreaming(false);
    }
  };

  const toggleVoiceInput = () => {
    if (!voiceSupported || listening) return;
    const w = window as unknown as {
      SpeechRecognition?: new () => {
        lang: string;
        interimResults: boolean;
        onresult: (e: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void;
        onerror: () => void;
        onend: () => void;
        start: () => void;
      };
      webkitSpeechRecognition?: new () => {
        lang: string;
        interimResults: boolean;
        onresult: (e: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void;
        onerror: () => void;
        onend: () => void;
        start: () => void;
      };
    };
    const Recognition = w.SpeechRecognition ?? w.webkitSpeechRecognition;
    if (!Recognition) return;

    const rec = new Recognition();
    rec.lang = 'en-IN';
    rec.interimResults = false;
    setListening(true);
    rec.onresult = (e) => {
      const transcript = e.results[0]?.[0]?.transcript ?? '';
      if (transcript) {
        setInput((prev) => (prev ? `${prev} ${transcript}` : transcript));
      }
    };
    rec.onerror = () => setListening(false);
    rec.onend = () => setListening(false);
    rec.start();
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
            Genie binds every MCP tool execution to your authenticated user profile.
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

  return (
    <div className="mx-auto grid max-w-7xl gap-5 px-4 py-6 sm:px-6 lg:grid-cols-12">
      {/* Left Sidebar: Conversations */}
      <aside className="hidden lg:col-span-3 lg:block">
        <Card className="flex h-[calc(100vh-8rem)] flex-col p-4">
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
            <p className="font-semibold text-ink-700">Active Guardrails</p>
            <p className="mt-1">Diet: {profile?.diet}</p>
            <p>
              Allergens:{' '}
              {profile?.allergens.length
                ? profile.allergens.join(', ')
                : 'none'}
            </p>
            <p>
              Budget:{' '}
              {profile?.defaultBudget ? `₹${profile.defaultBudget}` : 'none'}
            </p>
          </div>
        </Card>
      </aside>

      {/* Center: Genie Streaming Chat + Tool Trace */}
      <section className="lg:col-span-5">
        <Card className="flex h-[calc(100vh-8rem)] flex-col overflow-hidden">
          <div className="flex items-center justify-between border-b border-stone-100 px-4 py-3">
            <div className="flex items-center gap-2">
              <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-brand-500 text-white">
                <Bot className="h-4 w-4" />
              </div>
              <div>
                <h1 className="text-sm font-bold text-ink-900">Twiggy Genie</h1>
                <p className="text-[11px] text-ink-500">
                  State:{' '}
                  <span className="font-mono font-semibold text-brand-700">
                    {agentState}
                  </span>
                </p>
              </div>
            </div>
            <div className="flex items-center gap-1.5">
              {voiceSupported && (
                <Button
                  type="button"
                  size="icon"
                  variant="ghost"
                  onClick={() => setTtsEnabled((v) => !v)}
                  title={ttsEnabled ? 'Disable spoken replies' : 'Speak Genie replies'}
                >
                  {ttsEnabled ? (
                    <Volume2 className="h-4 w-4 text-brand-600" />
                  ) : (
                    <VolumeX className="h-4 w-4 text-ink-400" />
                  )}
                </Button>
              )}
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="lg:hidden"
                onClick={startNewConversation}
              >
                New Chat
              </Button>
            </div>
          </div>

          <div className="flex-1 space-y-4 overflow-y-auto p-4">
            {messages.length === 0 && (
              <div className="py-8 text-center">
                <Sparkles className="mx-auto h-9 w-9 text-brand-500" />
                <h2 className="mt-3 text-base font-bold text-ink-900">
                  What are you craving in {profile?.city ?? 'your city'}?
                </h2>
                <p className="mt-1 text-xs text-ink-500">
                  Ask in English or Hinglish. Genie filters dishes by your diet and
                  allergens, computes ETA, previews, and waits for explicit approval.
                </p>
                <div className="mt-5 flex flex-wrap justify-center gap-2">
                  {SAMPLE_PROMPTS.map((sample) => (
                    <button
                      key={sample}
                      type="button"
                      onClick={() => sendMessage(sample)}
                      className="rounded-xl border border-stone-200 bg-stone-50 px-3 py-2 text-left text-xs font-medium text-ink-700 hover:border-brand-300 hover:bg-brand-50"
                    >
                      {sample}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {messages.map((msg) => (
              <div
                key={msg.id}
                className={`flex flex-col ${
                  msg.role === 'user' ? 'items-end' : 'items-start'
                }`}
              >
                {msg.role === 'assistant' &&
                  msg.toolTraces &&
                  msg.toolTraces.length > 0 && (
                    <div className="mb-2 w-full max-w-[92%] space-y-1.5">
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
                                <Wrench className="h-3.5 w-3.5 text-brand-600" />
                                {trace.toolName}
                              </span>
                              <span className="flex items-center gap-2">
                                <Badge
                                  tone={
                                    trace.status === 'success'
                                      ? 'emerald'
                                      : trace.status === 'blocked'
                                        ? 'amber'
                                        : 'rose'
                                  }
                                >
                                  {trace.status} • {trace.durationMs}ms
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
                  {msg.content || (
                    <span className="animate-pulse-subtle text-xs text-ink-400">
                      Genie is calling tools and checking policies...
                    </span>
                  )}
                </div>
              </div>
            ))}
            <div ref={messagesEndRef} />
          </div>

          {error && (
            <div className="mx-4 mb-2 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800">
              {error}
            </div>
          )}

          <form
            onSubmit={(e) => {
              e.preventDefault();
              void sendMessage(input);
            }}
            className="flex items-center gap-2 border-t border-stone-100 p-3"
          >
            {voiceSupported && (
              <Button
                type="button"
                size="icon"
                variant={listening ? 'danger' : 'outline'}
                onClick={toggleVoiceInput}
                title="Voice input"
              >
                {listening ? (
                  <MicOff className="h-4 w-4" />
                ) : (
                  <Mic className="h-4 w-4" />
                )}
              </Button>
            )}
            <Input
              placeholder="Ask Genie (e.g. spicy veg under ₹300, make it two)..."
              value={input}
              disabled={streaming}
              onChange={(e) => setInput(e.target.value)}
            />
            <Button type="submit" disabled={streaming || !input.trim()}>
              <Send className="h-4 w-4" />
            </Button>
          </form>
        </Card>
      </section>

      {/* Right Panel: Live Cart + Explicit Confirmation Gate */}
      <aside className="lg:col-span-4">
        <div className="space-y-4">
          <Card className="p-5">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <ShoppingBag className="h-5 w-5 text-brand-600" />
                <h2 className="text-base font-bold text-ink-900">Live Cart</h2>
              </div>
              {localCart && (
                <Badge tone="neutral">v{localCart.version}</Badge>
              )}
            </div>

            {!localCart || localCart.items.length === 0 ? (
              <div className="py-8 text-center">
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

                <div className="border-t border-stone-200 pt-3">
                  <div className="flex items-center justify-between text-base font-extrabold text-ink-900">
                    <span>Subtotal</span>
                    <span>₹{localCart.subtotal}</span>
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

          {/* Unmistakable Server-Backed Order Confirmation Card */}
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

              <div className="mt-3 space-y-1.5 text-sm text-ink-800">
                <p className="font-bold">{localPreview.restaurantName}</p>
                <p className="text-xs text-ink-600">
                  Deliver to:{' '}
                  {localPreview.deliveryAddress ??
                    `${localPreview.deliveryCity} city-centre fallback`}
                </p>
                <p className="text-xs text-ink-600">
                  Subtotal: <strong>₹{localPreview.subtotal}</strong> • ETA:{' '}
                  <strong>{localPreview.estimatedEtaMinutes} min</strong>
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
                    High-Value Order Warning (&gt; ₹{localPreview.highValueThresholdInr})
                  </p>
                  <p className="text-xs text-rose-700">
                    This order totals ₹{localPreview.subtotal}. Secondary explicit
                    approval is required before final placement is unlocked.
                  </p>
                  <div className="flex gap-2">
                    <Button
                      variant="danger"
                      className="flex-1"
                      disabled={streaming}
                      onClick={() => sendMessage('', 'APPROVE_HIGH_VALUE')}
                    >
                      1. Approve High-Value Order
                    </Button>
                    <Button
                      variant="outline"
                      disabled={streaming}
                      onClick={() => sendMessage('', 'CANCEL_PREVIEW')}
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
                    onClick={() => sendMessage('', 'CONFIRM_ORDER')}
                  >
                    Confirm &amp; Place Order (₹{localPreview.subtotal})
                  </Button>
                  <Button
                    variant="outline"
                    disabled={streaming}
                    onClick={() => sendMessage('', 'CANCEL_PREVIEW')}
                  >
                    Hold
                  </Button>
                </div>
              )}
            </Card>
          )}

          {recentOrder && (
            <Card className="border-emerald-300 bg-emerald-50/70 p-4">
              <div className="flex items-center gap-2 text-emerald-800">
                <CheckCircle2 className="h-5 w-5" />
                <span className="font-bold">Order {recentOrder.orderId} Placed</span>
              </div>
              <p className="mt-1 text-xs text-emerald-700">
                Status: {recentOrder.status} • ETA {recentOrder.estimatedEtaMinutes}m
              </p>
              <Link href="/orders" className="mt-3 block">
                <Button size="sm" variant="emerald" className="w-full">
                  Track Live Status →
                </Button>
              </Link>
            </Card>
          )}
        </div>
      </aside>
    </div>
  );
}
