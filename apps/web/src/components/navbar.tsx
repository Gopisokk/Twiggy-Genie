'use client';

import React from 'react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import {
  Sparkles,
  Compass,
  ShoppingBag,
  PackageCheck,
  UserCircle2,
  LogOut,
  MapPin,
  ShieldCheck,
  Users,
} from 'lucide-react';
import { useAuth } from '@/components/auth-context';
import { Badge, Button } from '@/components/ui/primitives';
import { cn } from '@/lib/api';

const NAV_ITEMS = [
  { href: '/discover', label: 'Discover', icon: Compass },
  { href: '/chat', label: 'Genie AI', icon: Sparkles },
  { href: '/group', label: 'Group', icon: Users },
  { href: '/cart', label: 'Cart', icon: ShoppingBag },
  { href: '/orders', label: 'Orders', icon: PackageCheck },
  { href: '/profile', label: 'Profile & MCP', icon: UserCircle2 },
];

export function Navbar() {
  const pathname = usePathname();
  const router = useRouter();
  const { user, profile, cart, logout } = useAuth();

  const itemCount = cart?.itemCount ?? 0;

  return (
    <header className="sticky top-0 z-40 border-b border-stone-200/80 bg-white/90 backdrop-blur-md">
      <div className="mx-auto flex h-16 max-w-7xl items-center justify-between px-4 sm:px-6">
        <div className="flex items-center gap-6">
          <Link href="/" className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-gradient-to-br from-brand-500 to-brand-700 text-white shadow-sm">
              <Sparkles className="h-5 w-5" />
            </div>
            <div>
              <span className="text-lg font-bold tracking-tight text-ink-900">
                Twiggy <span className="text-brand-600">Genie</span>
              </span>
            </div>
          </Link>

          {profile && (
            <div className="hidden items-center gap-2 md:flex">
              <Badge tone="neutral" className="gap-1">
                <MapPin className="h-3 w-3 text-brand-600" />
                {profile.city}
              </Badge>
              <Badge tone="emerald" className="gap-1 uppercase">
                <ShieldCheck className="h-3 w-3" />
                {profile.diet}
              </Badge>
              {profile.allergens.length > 0 && (
                <Badge tone="amber">
                  No {profile.allergens.join(', ')}
                </Badge>
              )}
            </div>
          )}
        </div>

        <nav className="flex items-center gap-1 sm:gap-2">
          {user ? (
            <>
              {NAV_ITEMS.map((item) => {
                const Icon = item.icon;
                const active =
                  pathname === item.href ||
                  (item.href !== '/' && pathname.startsWith(item.href));
                return (
                  <Link
                    key={item.href}
                    href={item.href}
                    className={cn(
                      'relative inline-flex items-center gap-1.5 rounded-xl px-3 py-2 text-xs font-semibold transition-colors sm:text-sm',
                      active
                        ? 'bg-brand-50 text-brand-700'
                        : 'text-ink-700 hover:bg-stone-100',
                    )}
                  >
                    <Icon className="h-4 w-4" />
                    <span className="hidden sm:inline">{item.label}</span>
                    {item.href === '/cart' && itemCount > 0 && (
                      <span className="ml-0.5 inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-brand-600 px-1.5 text-[11px] font-bold text-white">
                        {itemCount}
                      </span>
                    )}
                  </Link>
                );
              })}
              <Button
                variant="ghost"
                size="sm"
                onClick={async () => {
                  await logout();
                  router.push('/login');
                }}
                className="ml-1 text-ink-500 hover:text-rose-600"
                title="Log out"
              >
                <LogOut className="h-4 w-4" />
              </Button>
            </>
          ) : (
            <div className="flex items-center gap-2">
              <Link href="/login">
                <Button variant="ghost" size="sm">
                  Log in
                </Button>
              </Link>
              <Link href="/signup">
                <Button variant="primary" size="sm">
                  Sign up
                </Button>
              </Link>
            </div>
          )}
        </nav>
      </div>
    </header>
  );
}
