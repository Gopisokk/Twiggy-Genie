'use client';

import React, { useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import {
  ArrowRight,
  MessageSquare,
  Package,
  Search,
  ShieldCheck,
  UtensilsCrossed,
} from 'lucide-react';
import { useAuth } from '@/components/auth-context';
import { BrandLogo } from '@/components/brand-logo';
import { Button } from '@/components/ui/primitives';

const FEATURED_CUISINES = [
  'South Indian',
  'North Indian',
  'Biryani',
  'Chinese',
  'Street Food',
  'Healthy',
  'Seafood',
  'Desserts',
];

const CITIES = ['Bengaluru', 'Mumbai', 'Delhi', 'Hyderabad', 'Pune', 'Chennai'];

export default function LandingPage() {
  const router = useRouter();
  const { user, profile } = useAuth();
  const [search, setSearch] = useState('');

  const handleSearch = (e: React.FormEvent) => {
    e.preventDefault();
    const q = search.trim();
    if (user) {
      router.push(q ? `/discover?query=${encodeURIComponent(q)}` : '/discover');
    } else {
      router.push('/signup');
    }
  };

  return (
    <div className="mx-auto max-w-6xl px-4 py-10 sm:px-6 lg:py-16">
      {/* Editorial Hero */}
      <section className="mx-auto max-w-3xl text-center">
        <div className="mb-6 flex justify-center">
          <BrandLogo size="lg" markOnly />
        </div>
        <h1 className="text-4xl font-bold tracking-[-0.03em] text-ink-900 sm:text-5xl lg:text-[56px] lg:leading-[1.08]">
          Good food, thoughtfully tailored to you.
        </h1>
        <p className="mx-auto mt-5 max-w-xl text-base leading-relaxed text-ink-500 sm:text-lg">
          Order from trusted local kitchens across six Indian cities. Browse menus,
          ask Genie by text or voice, or split lunch with friends—always matched to
          your diet and allergies.
        </p>

        {/* Primary Search / Quick Entry */}
        <form
          onSubmit={handleSearch}
          className="mx-auto mt-8 flex max-w-xl flex-col gap-2 rounded-2xl border border-line bg-surface p-2 shadow-soft sm:flex-row sm:items-center"
        >
          <div className="relative flex-1">
            <Search className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-ink-400" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search dishes, cuisines, or restaurants"
              className="h-11 w-full rounded-xl bg-transparent pl-10 pr-3 text-sm text-ink-900 placeholder:text-ink-400 focus:outline-none"
            />
          </div>
          <Button type="submit" size="lg" className="h-11 shrink-0 rounded-xl px-6">
            {user ? 'Find food' : 'Get started'}
          </Button>
        </form>

        {/* Secondary Quiet Links */}
        <div className="mt-5 flex flex-wrap items-center justify-center gap-x-6 gap-y-2 text-sm text-ink-500">
          {user ? (
            <>
              <Link
                href="/chat"
                className="inline-flex items-center gap-1.5 font-medium text-brand-600 hover:text-brand-700"
              >
                <MessageSquare className="h-4 w-4" />
                Order with Genie
              </Link>
              <Link
                href="/discover"
                className="inline-flex items-center gap-1.5 font-medium text-ink-700 hover:text-ink-900"
              >
                Explore {profile?.city ?? 'nearby'}
                <ArrowRight className="h-3.5 w-3.5" />
              </Link>
            </>
          ) : (
            <>
              <Link
                href="/login"
                className="font-medium text-ink-900 hover:text-brand-600"
              >
                Sign in
              </Link>
              <span className="text-line">|</span>
              <span>120 restaurants · 3,000 dishes</span>
            </>
          )}
        </div>
      </section>

      {/* Cuisine Chips */}
      <section className="mx-auto mt-12 max-w-4xl">
        <div className="flex flex-wrap justify-center gap-2">
          {FEATURED_CUISINES.map((cuisine) => (
            <Link
              key={cuisine}
              href={
                user
                  ? `/discover?cuisine=${encodeURIComponent(cuisine)}`
                  : '/signup'
              }
              className="rounded-full border border-line bg-surface px-4 py-2 text-sm font-medium text-ink-700 transition-colors hover:border-brand-200 hover:bg-brand-50 hover:text-brand-700"
            >
              {cuisine}
            </Link>
          ))}
        </div>
      </section>

      {/* Three Clean Ways to Order */}
      <section className="mt-16 grid gap-6 border-t border-line pt-12 md:grid-cols-3">
        {[
          {
            href: user ? '/discover' : '/signup',
            icon: UtensilsCrossed,
            title: 'Browse restaurants',
            body: 'Filter by cuisine, spice, price, and delivery time. Open hours and allergy notices appear right on the menu.',
            cta: 'Explore menus',
          },
          {
            href: user ? '/chat' : '/signup',
            icon: MessageSquare,
            title: 'Ask Genie by chat or voice',
            body: 'Tell us what you crave in English, Hindi, or Hinglish—Genie builds your cart and lets you review every rupee first.',
            cta: 'Open Genie',
          },
          {
            href: user ? '/orders' : '/signup',
            icon: Package,
            title: 'Follow every order live',
            body: 'Track each step from kitchen confirmation to doorstep delivery, and cancel before prep begins if plans change.',
            cta: 'View orders',
          },
        ].map((item) => {
          const Icon = item.icon;
          return (
            <Link
              key={item.title}
              href={item.href}
              className="group flex flex-col justify-between rounded-2xl border border-line bg-surface p-6 transition-colors hover:border-brand-200"
            >
              <div>
                <div className="mb-4 inline-flex h-10 w-10 items-center justify-center rounded-xl bg-linen text-brand-600 transition-colors group-hover:bg-brand-50">
                  <Icon className="h-5 w-5" />
                </div>
                <h2 className="text-lg font-semibold tracking-[-0.015em] text-ink-900">
                  {item.title}
                </h2>
                <p className="mt-2 text-sm leading-relaxed text-ink-500">
                  {item.body}
                </p>
              </div>
              <span className="mt-5 inline-flex items-center gap-1 text-sm font-medium text-brand-600">
                {item.cta}
                <ArrowRight className="h-4 w-4 transition-transform group-hover:translate-x-0.5" />
              </span>
            </Link>
          );
        })}
      </section>

      {/* Quiet Trust Strip */}
      <section className="mt-12 flex flex-col items-start justify-between gap-4 rounded-2xl bg-linen px-6 py-5 sm:flex-row sm:items-center">
        <div className="flex items-start gap-3">
          <ShieldCheck className="mt-0.5 h-5 w-5 shrink-0 text-herb-600" />
          <div>
            <p className="text-sm font-semibold text-ink-900">
              Built around your diet and allergies
            </p>
            <p className="mt-0.5 text-xs text-ink-500">
              Vegetarian, Jain, eggetarian, and allergy checks run on every item before checkout, with clear subtotal, delivery, and tax pricing.
            </p>
          </div>
        </div>
        <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs font-medium text-ink-500">
          {CITIES.map((city) => (
            <span key={city}>{city}</span>
          ))}
        </div>
      </section>
    </div>
  );
}
