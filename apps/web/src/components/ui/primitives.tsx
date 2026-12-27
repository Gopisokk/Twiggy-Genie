'use client';

import React, { forwardRef } from 'react';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from '@/lib/api';

const buttonVariants = cva(
  'inline-flex items-center justify-center gap-2 rounded-xl text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500/40 focus-visible:ring-offset-2 focus-visible:ring-offset-canvas disabled:pointer-events-none disabled:opacity-45',
  {
    variants: {
      variant: {
        primary: 'bg-brand-500 text-white hover:bg-brand-600',
        secondary: 'bg-ink-900 text-white hover:bg-ink-700',
        outline:
          'border border-line bg-surface text-ink-900 hover:bg-linen hover:border-stone-300',
        ghost: 'text-ink-700 hover:bg-linen hover:text-ink-900',
        danger: 'bg-rose-700 text-white hover:bg-rose-800',
        emerald: 'bg-herb-600 text-white hover:bg-herb-700',
      },
      size: {
        sm: 'h-8 px-3 text-xs rounded-lg',
        md: 'h-10 px-4',
        lg: 'h-12 px-6 text-[15px]',
        icon: 'h-9 w-9 p-0',
      },
    },
    defaultVariants: {
      variant: 'primary',
      size: 'md',
    },
  },
);

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, ...props }, ref) => (
    <button
      ref={ref}
      className={cn(buttonVariants({ variant, size }), className)}
      {...props}
    />
  ),
);
Button.displayName = 'Button';

export function Card({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn(
        'rounded-2xl border border-line bg-surface shadow-card',
        className,
      )}
      {...props}
    />
  );
}

const badgeVariants = cva(
  'inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-medium whitespace-nowrap',
  {
    variants: {
      tone: {
        neutral: 'bg-linen text-ink-700',
        brand: 'bg-brand-50 text-brand-700 border border-brand-200',
        emerald: 'bg-herb-50 text-herb-700 border border-herb-200',
        amber: 'bg-amber-50 text-amber-800 border border-amber-200',
        rose: 'bg-rose-50 text-rose-700 border border-rose-200',
        sky: 'bg-sky-50 text-sky-700 border border-sky-200',
      },
    },
    defaultVariants: {
      tone: 'neutral',
    },
  },
);

export interface BadgeProps
  extends React.HTMLAttributes<HTMLSpanElement>,
    VariantProps<typeof badgeVariants> {}

export function Badge({ className, tone, ...props }: BadgeProps) {
  return <span className={cn(badgeVariants({ tone }), className)} {...props} />;
}

export const Input = forwardRef<
  HTMLInputElement,
  React.InputHTMLAttributes<HTMLInputElement>
>(({ className, ...props }, ref) => (
  <input
    ref={ref}
    className={cn(
      'h-10 w-full rounded-xl border border-line bg-surface px-3.5 text-sm text-ink-900 placeholder:text-ink-300 transition-colors focus:border-brand-500 focus:outline-none focus:ring-2 focus:ring-brand-500/15 disabled:bg-linen',
      className,
    )}
    {...props}
  />
));
Input.displayName = 'Input';

/**
 * Standard Indian dot-in-square dietary indicator for instant menu scanning.
 */
export function DietMark({
  type,
  className,
}: {
  type: 'veg' | 'egg' | 'nonveg' | string;
  className?: string;
}) {
  const isVeg = type === 'veg';
  const isEgg = type === 'egg';
  const colorBorder = isVeg
    ? 'border-herb-600'
    : isEgg
      ? 'border-amber-600'
      : 'border-rose-700';
  const colorDot = isVeg
    ? 'bg-herb-600'
    : isEgg
      ? 'bg-amber-600'
      : 'bg-rose-700';
  const title = isVeg ? 'Vegetarian' : isEgg ? 'Contains egg' : 'Non-vegetarian';

  return (
    <span
      title={title}
      aria-label={title}
      className={cn(
        'inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-[3px] border-[1.5px]',
        colorBorder,
        className,
      )}
    >
      <span className={cn('h-1.5 w-1.5 rounded-full', colorDot)} />
    </span>
  );
}

/**
 * Clean, deterministic cuisine-tinted monogram tile used where no restaurant photography exists.
 */
export function CuisineTile({
  name,
  cuisine,
  size = 'md',
}: {
  name: string;
  cuisine: string;
  size?: 'sm' | 'md' | 'lg';
}) {
  const lower = cuisine.toLowerCase();
  const tone = lower.includes('south')
    ? 'bg-[#F3EFE6] text-[#6B4F2B]'
    : lower.includes('north')
      ? 'bg-[#F9EDE6] text-[#9A3412]'
      : lower.includes('biryani')
        ? 'bg-[#FBF1DF] text-[#92400E]'
        : lower.includes('chinese')
          ? 'bg-[#F8EAEB] text-[#9F1239]'
          : lower.includes('healthy')
            ? 'bg-[#EAF3EC] text-[#166534]'
            : lower.includes('dessert')
              ? 'bg-[#F6EDF3] text-[#831843]'
              : lower.includes('sea')
                ? 'bg-[#E9F1F6] text-[#075985]'
                : 'bg-linen text-ink-700';

  const initials = name
    .replace(/\d+/g, '')
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase() ?? '')
    .join('');

  const sizeClass =
    size === 'sm'
      ? 'h-11 w-11 rounded-xl text-xs'
      : size === 'lg'
        ? 'h-16 w-16 rounded-2xl text-lg'
        : 'h-14 w-14 rounded-xl text-sm';

  return (
    <div
      className={cn(
        'flex shrink-0 items-center justify-center font-semibold tracking-wide',
        tone,
        sizeClass,
      )}
      aria-hidden="true"
    >
      {initials || cuisine.slice(0, 2).toUpperCase()}
    </div>
  );
}

export function formatDietLabel(diet: string): string {
  switch (diet.toLowerCase()) {
    case 'veg':
      return 'Vegetarian';
    case 'jain':
      return 'Jain';
    case 'eggetarian':
      return 'Eggetarian';
    case 'nonveg':
      return 'Non-veg';
    default:
      return diet;
  }
}

export function formatOrderStatusLabel(status: string): string {
  switch (status.toUpperCase()) {
    case 'PLACED':
      return 'Order placed';
    case 'ACCEPTED':
      return 'Confirmed';
    case 'PREPARING':
      return 'Preparing';
    case 'OUT_FOR_DELIVERY':
      return 'On the way';
    case 'DELIVERED':
      return 'Delivered';
    case 'CANCELLED':
      return 'Cancelled';
    default:
      return status.replace(/_/g, ' ');
  }
}

export function formatTimeRange(openHours: string): string {
  return `${openHours.replace('-', ' – ')}`;
}

export function formatAllergenList(allergens: readonly string[]): string {
  return allergens.map((a) => a.replace(/_/g, ' ')).join(', ');
}
