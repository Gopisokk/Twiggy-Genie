'use client';

import React, { useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import type { PreviewOrderOutput } from '@twiggy/shared';
import {
  AlertTriangle,
  Clock,
  Minus,
  Plus,
  ShoppingBag,
  Trash2,
} from 'lucide-react';
import { useAuth } from '@/components/auth-context';
import { Button, Card, DietMark, formatAllergenList } from '@/components/ui/primitives';
import { apiFetch, ApiClientError } from '@/lib/api';

export default function CartPage() {
  const router = useRouter();
  const { user, cart, pendingConfirmation, refreshCart, loading: authLoading } =
    useAuth();

  const [preview, setPreview] = useState<PreviewOrderOutput | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const activePreview = preview ?? pendingConfirmation;

  const updateQty = async (dishId: string, quantity: number) => {
    setError(null);
    setBusy(true);
    try {
      await apiFetch(`/api/cart/items/${encodeURIComponent(dishId)}`, {
        method: 'PATCH',
        body: JSON.stringify({ quantity }),
      });
      setPreview(null);
      await refreshCart();
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : 'Could not update quantity.');
    } finally {
      setBusy(false);
    }
  };

  const clearAll = async () => {
    setError(null);
    setBusy(true);
    try {
      await apiFetch('/api/cart', { method: 'DELETE' });
      setPreview(null);
      await refreshCart();
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : 'Could not clear cart.');
    } finally {
      setBusy(false);
    }
  };

  const handlePreview = async () => {
    setError(null);
    setBusy(true);
    try {
      const res = await apiFetch<{ preview: PreviewOrderOutput }>('/api/orders/preview', {
        method: 'POST',
        body: JSON.stringify({ enforceBudget: true }),
      });
      setPreview(res.preview);
      await refreshCart();
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : 'Could not prepare order preview.');
    } finally {
      setBusy(false);
    }
  };

  const handleApproveHighValue = async (confirmationId: string) => {
    setError(null);
    setBusy(true);
    try {
      await apiFetch(`/api/confirmations/${confirmationId}/approve-high-value`, {
        method: 'POST',
      });
      if (activePreview) {
        setPreview({ ...activePreview, highValueApproved: true });
      }
      await refreshCart();
    } catch (err) {
      setError(
        err instanceof ApiClientError ? err.message : 'Approval could not be saved.',
      );
    } finally {
      setBusy(false);
    }
  };

  const handlePlaceOrder = async (confirmationId: string) => {
    setError(null);
    setBusy(true);
    try {
      await apiFetch('/api/orders', {
        method: 'POST',
        body: JSON.stringify({ confirmationId }),
      });
      setPreview(null);
      await refreshCart();
      router.push('/orders');
    } catch (err) {
      setError(
        err instanceof ApiClientError ? err.message : 'Could not place your order.',
      );
    } finally {
      setBusy(false);
    }
  };

  if (!authLoading && !user) {
    return (
      <div className="mx-auto max-w-md px-4 py-20 text-center">
        <Card className="p-8">
          <ShoppingBag className="mx-auto h-9 w-9 text-ink-300" />
          <h1 className="mt-4 text-xl font-bold text-ink-900">Sign in to view your cart</h1>
          <Link href="/login" className="mt-5 inline-block">
            <Button>Sign in</Button>
          </Link>
        </Card>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-5xl px-4 py-6 sm:px-6 sm:py-8">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold tracking-[-0.025em] text-ink-900 sm:text-3xl">
            Cart &amp; Order Confirmation
          </h1>
          <p className="mt-1 text-sm text-ink-500">
            Review your items and full price breakdown before placing your order.
          </p>
        </div>
        {cart && cart.items.length > 0 && (
          <Button
            variant="ghost"
            size="sm"
            className="-ml-2 sm:ml-0"
            onClick={clearAll}
            disabled={busy}
          >
            Clear cart
          </Button>
        )}
      </div>

      {error && (
        <div className="mt-4 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">
          {error}
        </div>
      )}

      {!cart || cart.items.length === 0 ? (
        <Card className="mt-6 p-14 text-center">
          <ShoppingBag className="mx-auto h-10 w-10 text-ink-300" />
          <h2 className="mt-4 text-lg font-semibold text-ink-900">Your cart is empty</h2>
          <p className="mt-1 text-sm text-ink-500">
            Browse local kitchens or ask Genie to put a meal together for you.
          </p>
          <div className="mt-6 flex flex-wrap justify-center gap-3">
            <Link href="/discover">
              <Button>Browse restaurants</Button>
            </Link>
            <Link href="/chat">
              <Button variant="outline">Ask Genie</Button>
            </Link>
          </div>
        </Card>
      ) : (
        <div className="mt-6 grid gap-6 lg:grid-cols-12">
          {/* Items Sheet */}
          <Card className="p-5 sm:p-6 lg:col-span-7">
            <div className="flex items-start justify-between gap-3 border-b border-line pb-4">
              <div>
                <h2 className="text-lg font-semibold text-ink-900">
                  {cart.restaurantName}
                </h2>
                <p className="mt-0.5 text-xs text-ink-500">
                  {cart.itemCount} {cart.itemCount === 1 ? 'item' : 'items'}
                </p>
              </div>
              {cart.estimatedEtaMinutes && (
                <span className="tabular-nums inline-flex items-center gap-1 rounded-full bg-linen px-3 py-1 text-xs font-medium text-ink-700">
                  <Clock className="h-3.5 w-3.5 text-ink-400" />
                  {cart.estimatedEtaMinutes} min
                </span>
              )}
            </div>

            <div className="divide-y divide-line">
              {cart.items.map((item) => (
                <div
                  key={item.dishId}
                  className="flex items-center justify-between gap-4 py-4"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <DietMark type={item.vegType} />
                      <p className="truncate text-sm font-medium text-ink-900">
                        {item.dishName}
                      </p>
                    </div>
                    <p className="tabular-nums mt-0.5 pl-[22px] text-xs text-ink-500">
                      ₹{item.unitPrice} each
                      {item.allergens.length > 0
                        ? ` · Contains ${formatAllergenList(item.allergens)}`
                        : ''}
                    </p>
                  </div>

                  <div className="flex shrink-0 items-center gap-2">
                    <div className="inline-flex items-center rounded-xl border border-line bg-surface">
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void updateQty(item.dishId, item.quantity - 1)}
                        className="flex h-8 w-8 items-center justify-center text-ink-700 hover:bg-linen disabled:opacity-40"
                        aria-label={`Decrease quantity of ${item.dishName}`}
                      >
                        {item.quantity === 1 ? (
                          <Trash2 className="h-3.5 w-3.5 text-rose-600" />
                        ) : (
                          <Minus className="h-3.5 w-3.5" />
                        )}
                      </button>
                      <span className="tabular-nums w-7 text-center text-sm font-semibold text-ink-900">
                        {item.quantity}
                      </span>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void updateQty(item.dishId, item.quantity + 1)}
                        className="flex h-8 w-8 items-center justify-center text-ink-700 hover:bg-linen disabled:opacity-40"
                        aria-label={`Increase quantity of ${item.dishName}`}
                      >
                        <Plus className="h-3.5 w-3.5" />
                      </button>
                    </div>
                    <span className="tabular-nums w-16 text-right text-sm font-semibold text-ink-900">
                      ₹{item.lineTotal}
                    </span>
                  </div>
                </div>
              ))}
            </div>

            <div className="mt-2 space-y-2 border-t border-line pt-4 text-sm text-ink-500">
              <div className="flex items-center justify-between">
                <span>Subtotal</span>
                <span className="tabular-nums text-ink-900">₹{cart.subtotal}</span>
              </div>
              <div className="flex items-center justify-between">
                <span>Delivery fee</span>
                <span className="tabular-nums text-ink-900">
                  ₹{cart.deliveryFee ?? 0}
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span>GST ({cart.taxRatePercent ?? 5}%)</span>
                <span className="tabular-nums text-ink-900">
                  ₹{cart.taxAmount ?? 0}
                </span>
              </div>
              <div className="flex items-center justify-between border-t border-line pt-3 text-base font-bold text-ink-900">
                <span>Total payable</span>
                <span className="tabular-nums">
                  ₹
                  {cart.totalPayable ??
                    cart.subtotal + (cart.deliveryFee ?? 0) + (cart.taxAmount ?? 0)}
                </span>
              </div>
              {cart.exceedsBudget && (
                <p className="text-xs font-medium text-rose-700">
                  Total payable exceeds your budget limit of ₹{cart.budgetLimit}.
                </p>
              )}
              {!activePreview && (
                <Button
                  size="lg"
                  className="mt-4 w-full"
                  disabled={busy}
                  onClick={handlePreview}
                >
                  Continue to checkout
                </Button>
              )}
            </div>
          </Card>

          {/* Checkout Preview Column */}
          <div className="lg:col-span-5">
            {activePreview ? (
              (() => {
                const previewDeliveryFee = activePreview.deliveryFee ?? 0;
                const previewTaxRate = activePreview.taxRatePercent ?? 5;
                const previewTaxAmount = activePreview.taxAmount ?? 0;
                const previewTotalPayable =
                  activePreview.totalPayable ??
                  activePreview.subtotal + previewDeliveryFee + previewTaxAmount;

                return (
                  <Card className="border-ink-900/15 p-6 shadow-soft lg:sticky lg:top-24">
                    <h2 className="text-lg font-bold text-ink-900">
                      Order Preview Ready
                    </h2>
                    <p className="mt-1 text-xs text-ink-500">
                      {activePreview.restaurantName} ·{' '}
                      {activePreview.estimatedEtaMinutes} min estimated delivery
                    </p>

                    <div className="mt-4 space-y-2 rounded-xl bg-canvas p-4 text-sm text-ink-700">
                      <div className="flex items-center justify-between">
                        <span>Subtotal</span>
                        <span className="tabular-nums">₹{activePreview.subtotal}</span>
                      </div>
                      <div className="flex items-center justify-between">
                        <span>Delivery fee</span>
                        <span className="tabular-nums">₹{previewDeliveryFee}</span>
                      </div>
                      <div className="flex items-center justify-between">
                        <span>GST ({previewTaxRate}%)</span>
                        <span className="tabular-nums">₹{previewTaxAmount}</span>
                      </div>
                      <div className="flex items-center justify-between border-t border-line pt-2.5 text-base font-bold text-ink-900">
                        <span>Total payable</span>
                        <span className="tabular-nums">₹{previewTotalPayable}</span>
                      </div>
                    </div>

                    <div className="mt-4 space-y-1 text-xs text-ink-500">
                      <p>
                        <strong className="text-ink-700">Deliver to:</strong>{' '}
                        {activePreview.deliveryAddress ??
                          `${activePreview.deliveryCity} (approximate city centre)`}
                      </p>
                      <p>
                        Price lock expires at{' '}
                        {new Date(activePreview.expiresAt).toLocaleTimeString([], {
                          hour: '2-digit',
                          minute: '2-digit',
                        })}
                        .
                      </p>
                    </div>

                    <p className="mt-3 rounded-xl bg-linen px-3.5 py-2.5 text-[11px] leading-relaxed text-ink-500">
                      Allergy details come from restaurant listings. Cross-contact may occur during preparation.
                    </p>

                    {activePreview.requiresHighValueApproval &&
                    !activePreview.highValueApproved ? (
                      <div className="mt-5 space-y-3 rounded-xl border border-amber-200 bg-amber-50 p-4">
                        <p className="flex items-start gap-2 text-xs font-medium leading-relaxed text-amber-900">
                          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                          <span>
                            Total payable ₹{previewTotalPayable} exceeds ₹
                            {activePreview.highValueThresholdInr} (subtotal ₹
                            {activePreview.subtotal} + ₹{previewDeliveryFee} delivery + ₹
                            {previewTaxAmount} GST). Please confirm once more before placing.
                          </span>
                        </p>
                        <Button
                          variant="danger"
                          className="w-full"
                          disabled={busy}
                          onClick={() =>
                            void handleApproveHighValue(activePreview.confirmationId)
                          }
                        >
                          Approve High-Value Order (₹{previewTotalPayable})
                        </Button>
                      </div>
                    ) : (
                      <Button
                        variant="emerald"
                        size="lg"
                        className="mt-5 w-full"
                        disabled={busy}
                        onClick={() =>
                          void handlePlaceOrder(activePreview.confirmationId)
                        }
                      >
                        Confirm &amp; Place Order (₹{previewTotalPayable})
                      </Button>
                    )}
                  </Card>
                );
              })()
            ) : (
              <Card className="bg-canvas p-6 text-sm text-ink-500 shadow-none">
                <p className="font-medium text-ink-700">Ready when you are</p>
                <p className="mt-1 leading-relaxed">
                  Select &ldquo;Continue to checkout&rdquo; to lock prices, check kitchen hours, and see your final total before placing.
                </p>
              </Card>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
