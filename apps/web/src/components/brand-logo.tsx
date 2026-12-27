'use client';

import React from 'react';
import { cn } from '@/lib/api';

interface BrandLogoProps {
  markOnly?: boolean;
  size?: 'sm' | 'md' | 'lg';
  className?: string;
}

/**
 * Original Twiggy Genie brand emblem: a refined serving cloche resting above
 * a warm rim, crowned with a subtle rising steam-spark curve.
 */
export function BrandLogo({
  markOnly = false,
  size = 'md',
  className,
}: BrandLogoProps) {
  const boxClass =
    size === 'sm' ? 'h-8 w-8 rounded-lg' : size === 'lg' ? 'h-11 w-11 rounded-2xl' : 'h-9 w-9 rounded-xl';
  const iconClass = size === 'sm' ? 'h-5 w-5' : size === 'lg' ? 'h-7 w-7' : 'h-5 w-5';
  const textClass =
    size === 'sm'
      ? 'text-[15px]'
      : size === 'lg'
        ? 'text-xl'
        : 'text-[17px]';

  return (
    <span className={cn('inline-flex items-center gap-2.5 select-none', className)}>
      <span
        className={cn(
          'inline-flex shrink-0 items-center justify-center bg-brand-500 text-canvas',
          boxClass,
        )}
        aria-hidden="true"
      >
        <svg
          viewBox="0 0 28 28"
          fill="none"
          xmlns="http://www.w3.org/2000/svg"
          className={iconClass}
        >
          {/* Rising steam-spark crest (original minimalist mark) */}
          <path
            d="M14 4.2C14.85 6.4 16.05 7.4 17.5 8.15C16.05 8.9 14.85 9.9 14 12.1C13.15 9.9 11.95 8.9 10.5 8.15C11.95 7.4 13.15 6.4 14 4.2Z"
            fill="currentColor"
          />
          {/* Minimalist serving dome / cloche arc */}
          <path
            d="M6.25 19.25C6.25 14.97 9.72 11.75 14 11.75C18.28 11.75 21.75 14.97 21.75 19.25"
            stroke="currentColor"
            strokeWidth="2.1"
            strokeLinecap="round"
          />
          {/* Warm serving platter baseline */}
          <path
            d="M4.5 21.75H23.5"
            stroke="currentColor"
            strokeWidth="2.1"
            strokeLinecap="round"
          />
        </svg>
      </span>
      {!markOnly && (
        <span
          className={cn(
            'whitespace-nowrap font-bold tracking-[-0.03em] text-ink-900',
            textClass,
          )}
        >
          Twiggy <span className="font-medium text-brand-600">Genie</span>
        </span>
      )}
    </span>
  );
}
