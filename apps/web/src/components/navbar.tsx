'use client';

import React from 'react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import {
  Compass,
  LogOut,
  MapPin,
  MessageSquare,
  Package,
  ShoppingBag,
  User,
} from 'lucide-react';
import { useAuth } from '@/components/auth-context';
import { BrandLogo } from '@/components/brand-logo';
import { Button, formatDietLabel } from '@/components/ui/primitives';
import { cn } from '@/lib/api';

const PRIMARY_NAV = [
  { href: '/discover', label: 'Restaurants', icon: Compass },
  { href: '/chat', label: 'Genie', icon: MessageSquare },
  { href: '/orders', label: 'Orders', icon: Package },
];

export function Navbar() {
  const pathname = usePathname();
  const router = useRouter();
  const { user, profile, cart, logout } = useAuth();
  const itemCount = cart?.itemCount ?? 0;

  return (
    <>
      <header className="sticky top-0 z-40 w-full border-b border-line bg-surface/95 backdrop-blur-sm">
        <div className="mx-auto flex h-16 max-w-7xl items-center justify-between gap-3 px-4 sm:px-6">
          <div className="flex min-w-0 items-center gap-5">
            <Link
              href="/"
              className="shrink-0 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500/40 focus-visible:rounded-xl"
              aria-label="Twiggy Genie Home"
            >
              <BrandLogo />
            </Link>

            {profile && (
              <Link
                href="/profile"
                className="hidden items-center gap-1.5 rounded-full border border-line bg-canvas px-3 py-1.5 text-xs font-medium text-ink-700 transition-colors hover:bg-linen xl:inline-flex"
              >
                <MapPin className="h-3.5 w-3.5 text-brand-500" />
                <span>{profile.city}</span>
                <span className="text-ink-300">·</span>
                <span>{formatDietLabel(profile.diet)}</span>
              </Link>
            )}
          </div>

          {user ? (
            <nav
              aria-label="Main navigation"
              className="flex items-center gap-1 sm:gap-1.5"
            >
              <div className="hidden items-center gap-1 md:flex">
                {PRIMARY_NAV.map((item) => {
                  const Icon = item.icon;
                  const active =
                    pathname === item.href ||
                    pathname.startsWith(`${item.href}/`);
                  return (
                    <Link
                      key={item.href}
                      href={item.href}
                      className={cn(
                        'inline-flex items-center gap-1.5 rounded-xl px-3 py-2 text-sm font-medium transition-colors',
                        active
                          ? 'bg-brand-50 text-brand-700'
                          : 'text-ink-700 hover:bg-linen hover:text-ink-900',
                      )}
                    >
                      <Icon className="h-4 w-4" />
                      <span>{item.label}</span>
                    </Link>
                  );
                })}
              </div>

              <Link
                href="/cart"
                aria-label="Cart"
                className={cn(
                  'relative inline-flex items-center gap-1.5 rounded-xl px-3 py-2 text-sm font-medium transition-colors',
                  pathname === '/cart'
                    ? 'bg-brand-50 text-brand-700'
                    : 'text-ink-900 hover:bg-linen',
                )}
              >
                <ShoppingBag className="h-4 w-4" />
                <span className="hidden sm:inline">Cart</span>
                {itemCount > 0 && (
                  <span className="tabular-nums inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-brand-500 px-1.5 text-[11px] font-semibold text-white">
                    {itemCount}
                  </span>
                )}
              </Link>

              <Link
                href="/profile"
                aria-label="Account"
                className={cn(
                  'inline-flex items-center gap-1.5 rounded-xl px-2.5 py-2 text-sm font-medium transition-colors',
                  pathname === '/profile'
                    ? 'bg-brand-50 text-brand-700'
                    : 'text-ink-700 hover:bg-linen hover:text-ink-900',
                )}
              >
                <User className="h-4 w-4" />
                <span className="hidden lg:inline">Account</span>
              </Link>

              <Button
                variant="ghost"
                size="icon"
                onClick={async () => {
                  await logout();
                  router.push('/login');
                }}
                className="text-ink-400 hover:text-ink-900"
                title="Sign out"
                aria-label="Sign out"
              >
                <LogOut className="h-4 w-4" />
              </Button>
            </nav>
          ) : (
            <div className="flex items-center gap-2">
              <Link href="/login">
                <Button variant="ghost" size="sm">
                  Sign in
                </Button>
              </Link>
              <Link href="/signup">
                <Button size="sm">Create account</Button>
              </Link>
            </div>
          )}
        </div>
      </header>

      {/* Mobile bottom tab bar for effortless thumb ordering */}
      {user && (
        <nav
          aria-label="Mobile navigation"
          className="fixed inset-x-0 bottom-0 z-40 grid grid-cols-5 border-t border-line bg-surface/95 px-1 py-1.5 backdrop-blur-sm md:hidden"
        >
          {[
            ...PRIMARY_NAV,
            { href: '/cart', label: 'Cart', icon: ShoppingBag },
          ].map((item) => {
            const Icon = item.icon;
            const active =
              pathname === item.href ||
              (item.href !== '/' && pathname.startsWith(`${item.href}/`));
            return (
              <Link
                key={item.href}
                href={item.href}
                className={cn(
                  'relative flex flex-col items-center justify-center gap-0.5 rounded-xl py-1.5 text-[11px] font-medium transition-colors',
                  active ? 'text-brand-600' : 'text-ink-500',
                )}
              >
                <span className="relative">
                  <Icon className="h-4 w-4" />
                  {item.href === '/cart' && itemCount > 0 && (
                    <span className="tabular-nums absolute -right-2 -top-1.5 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-brand-500 px-1 text-[9px] font-semibold text-white">
                      {itemCount}
                    </span>
                  )}
                </span>
                <span>{item.label}</span>
              </Link>
            );
          })}
        </nav>
      )}
    </>
  );
}
