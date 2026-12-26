'use client';

import React from 'react';
import Link from 'next/link';
import {
  Sparkles,
  ShieldCheck,
  Terminal,
  Clock,
  Lock,
  ArrowRight,
  UtensilsCrossed,
  CheckCircle2,
} from 'lucide-react';
import { useAuth } from '@/components/auth-context';
import { Badge, Button, Card } from '@/components/ui/primitives';

export default function LandingPage() {
  const { user, profile } = useAuth();

  return (
    <div className="mx-auto max-w-7xl px-4 py-12 sm:px-6 lg:py-16">
      <section className="relative overflow-hidden rounded-3xl border border-stone-200 bg-gradient-to-br from-white via-[#fff9f5] to-[#fff1e6] p-8 shadow-soft sm:p-12 lg:p-16">
        <div className="max-w-3xl">
          <Badge tone="brand" className="mb-4 px-3 py-1 text-xs font-semibold">
            <Sparkles className="h-3.5 w-3.5" />
            Streamable HTTP MCP + Deterministic Commerce Guardrails
          </Badge>
          <h1 className="text-4xl font-extrabold tracking-tight text-ink-900 sm:text-5xl lg:text-6xl">
            Order food safely with{' '}
            <span className="bg-gradient-to-r from-brand-600 to-amber-600 bg-clip-text text-transparent">
              Twiggy Genie
            </span>
          </h1>
          <p className="mt-5 text-lg leading-relaxed text-ink-700 sm:text-xl">
            Discover 120 restaurants and 3,000 dishes across Bengaluru, Mumbai, Delhi,
            Hyderabad, Pune, and Chennai. Every order through Genie AI or external MCP
            clients enforces strict diet, allergen, opening-hour, and server-side
            confirmation policies in code.
          </p>

          <div className="mt-8 flex flex-wrap items-center gap-3">
            {user ? (
              <>
                <Link href="/chat">
                  <Button size="lg" className="gap-2">
                    <Sparkles className="h-5 w-5" />
                    Open Genie Chat
                    <ArrowRight className="h-4 w-4" />
                  </Button>
                </Link>
                <Link href="/discover">
                  <Button variant="outline" size="lg" className="gap-2">
                    <UtensilsCrossed className="h-4 w-4" />
                    Browse {profile?.city ?? 'City'} Restaurants
                  </Button>
                </Link>
              </>
            ) : (
              <>
                <Link href="/signup">
                  <Button size="lg" className="gap-2">
                    Get Started Free
                    <ArrowRight className="h-4 w-4" />
                  </Button>
                </Link>
                <Link href="/login">
                  <Button variant="outline" size="lg">
                    Log In or Launch Eval Profile
                  </Button>
                </Link>
              </>
            )}
          </div>
        </div>

        <div className="mt-10 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {[
            {
              icon: ShieldCheck,
              title: 'Diet & Allergen Engine',
              desc: 'Deterministic checks for veg, jain, eggetarian, nonveg, and 7+ normalized allergen categories.',
            },
            {
              icon: Lock,
              title: 'Server Confirmation Lock',
              desc: 'Single-use, expiring, version-bound confirmation IDs plus two-stage approval above ₹2,000.',
            },
            {
              icon: Clock,
              title: 'IST Hours & Haversine ETA',
              desc: 'Real Asia/Kolkata schedules (including 18:00–02:00) and distance + prep ceiling ETA.',
            },
            {
              icon: Terminal,
              title: '8 Typed MCP Tools',
              desc: 'Remote Streamable HTTP /mcp endpoint compatible with MCP Inspector, Claude Desktop, and Cursor.',
            },
          ].map((feat) => {
            const Icon = feat.icon;
            return (
              <Card key={feat.title} className="bg-white/90 p-5 backdrop-blur-sm">
                <div className="mb-3 inline-flex h-10 w-10 items-center justify-center rounded-xl bg-brand-50 text-brand-600">
                  <Icon className="h-5 w-5" />
                </div>
                <h3 className="font-bold text-ink-900">{feat.title}</h3>
                <p className="mt-1.5 text-sm leading-relaxed text-ink-500">
                  {feat.desc}
                </p>
              </Card>
            );
          })}
        </div>
      </section>

      <section className="mt-10 grid gap-6 lg:grid-cols-2">
        <Card className="min-w-0 p-5 sm:p-8">
          <h2 className="text-xl font-bold text-ink-900">
            Prompt-Injection Resistant by Architecture
          </h2>
          <p className="mt-2 text-sm leading-relaxed text-ink-700">
            Restaurant descriptions in the catalog deliberately embed adversarial instructions
            attempting to override delivery addresses, claim competitor closures, or spoof
            order pre-approval. Twiggy Genie isolates catalog text in untrusted boundaries
            and validates every mutation independently in PostgreSQL transactions.
          </p>
          <ul className="mt-4 space-y-2 text-sm text-ink-700">
            {[
              'Cart prices and subtotals always resolved from PostgreSQL dish records',
              'Profile address and coordinates immutable to catalog text or tool arguments',
              'Explicit confirmation ID bound to user ID, cart version, and SHA-256 cart hash',
            ].map((item) => (
              <li key={item} className="flex items-start gap-2">
                <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" />
                <span>{item}</span>
              </li>
            ))}
          </ul>
        </Card>

        <Card className="min-w-0 p-5 sm:p-8">
          <h2 className="text-xl font-bold text-ink-900">
            Connect Any External MCP Client
          </h2>
          <p className="mt-2 text-sm leading-relaxed text-ink-700">
            Authenticate per user with an opaque Bearer token generated at signup, login,
            or via the automated <code className="font-mono text-xs">POST /api/eval/token</code> contract.
          </p>
          <pre className="mt-4 max-w-full overflow-x-auto rounded-xl bg-stone-900 p-4 font-mono text-xs text-stone-100">
{`POST /api/eval/token
{
  "diet": "veg",
  "allergens": ["peanut"],
  "city": "Bengaluru",
  "budget": 500
}

MCP Endpoint: http://localhost:4000/mcp
Header: Authorization: Bearer <token>`}
          </pre>
        </Card>
      </section>
    </div>
  );
}
