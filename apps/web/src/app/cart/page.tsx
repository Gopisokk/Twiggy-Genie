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
  ShieldCheck,
  ShoppingBag,
  Trash2,
} from 'lucide-react';
import { useAuth } from '@/components/auth-context';
import { Badge, Button, Card } from '@/components/ui/primitives';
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
      setError(err instanceof ApiClientError ? err.message : 'Cart update failed.');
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
      setError(err instanceof ApiClientError ? err.message : 'Failed to clear cart.');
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
      setError(err instanceof ApiClientError ? err.message : 'Preview failed.');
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
        err instanceof ApiClientError
          ? err.message
          : 'High-value approval failed.',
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
        err instanceof ApiClientError ? err.message : 'Order placement failed.',
      );
    } finally {
      setBusy(false);
    }
  };

  if (!authLoading && !user) {
    return (
      <div className="mx-auto max-w-2xl px-4 py-16 text-center">
        <Card className="p-8">
          <h1 className="text-2xl font-bold">Log in to view your cart</h1>
          <Link href="/login" className="mt-4 inline-block">
            <Button>Log In</Button>
          </Link>
        </Card>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-4xl px-4 py-8 sm:px-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-3xl font-extrabold text-ink-900">
            Cart &amp; Order Confirmation
          </h1>
          <p className="mt-1 text-sm text-ink-500">
            Authoritative prices and version-bound confirmation IDs are verified in
            PostgreSQL transactions.
          </p>
        </div>
        {cart && cart.items.length > 0 && (
          <Button variant="outline" size="sm" onClick={clearAll} disabled={busy}>
            Clear Cart
          </Button>
        )}
      </div>

      {error && (
        <div className="mt-4 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800">
          {error}
        </div>
      )}

      {!cart || cart.items.length === 0 ? (
        <Card className="mt-6 p-12 text-center">
          <ShoppingBag className="mx-auto h-10 w-10 text-ink-300" />
          <h2 className="mt-3 text-lg font-bold">Your cart is empty</h2>
          <p className="mt-1 text-sm text-ink-500">
            Ask Genie or browse restaurants to build an order.
          </p>
          <div className="mt-5 flex justify-center gap-3">
            <Link href="/chat">
              <Button>Open Genie Chat</Button>
            </Link>
            <Link href="/discover">
              <Button variant="outline">Browse Restaurants</Button>
            </Link>
          </div>
        </Card>
      ) : (
        <div className="mt-6 grid gap-6 lg:grid-cols-12">
          <Card className="p-6 lg:col-span-7">
            <div className="flex items-center justify-between border-b border-stone-100 pb-3">
              <div>
                <h2 className="text-lg font-bold text-ink-900">
                  {cart.restaurantName}
                </h2>
                <p className="text-xs text-ink-500">
                  Cart Version {cart.version} • {cart.itemCount} item(s)
                </p>
              </div>
              {cart.estimatedEtaMinutes && (
                <Badge tone="brand" className="gap-1">
                  <Clock className="h-3.5 w-3.5" />
                  {cart.estimatedEtaMinutes} min ETA
                </Badge>
              )}
            </div>

            <div className="divide-y divide-stone-100">
              {cart.items.map((item) => (
                <div
                  key={item.dishId}
                  className="flex items-center justify-between gap-4 py-3.5"
                >
                  <div>
                    <p className="font-semibold text-ink-900">{item.dishName}</p>
                    <p className="text-xs text-ink-500">
                      {item.dishId} • ₹{item.unitPrice} each • {item.vegType}
                      {item.allergens.length > 0 &&
                        ` • Allergens: ${item.allergens.join(', ')}`}
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <Button
                      size="icon"
                      variant="outline"
                      className="h-8 w-8"
                      disabled={busy}
                      onClick={() => updateQty(item.dishId, item.quantity - 1)}
                    >
                      {item.quantity === 1 ? (
                        <Trash2 className="h-3.5 w-3.5 text-rose-600" />
                      ) : (
                        <Minus className="h-3.5 w-3.5" />
                      )}
                    </Button>
                    <span className="w-6 text-center text-sm font-bold">
                      {item.quantity}
                    </span>
                    <Button
                      size="icon"
                      variant="outline"
                      className="h-8 w-8"
                      disabled={busy}
                      onClick={() => updateQty(item.dishId, item.quantity + 1)}
                    >
                      <Plus className="h-3.5 w-3.5" />
                    </Button>
                    <span className="ml-2 w-16 text-right font-bold text-ink-900">
                      ₹{item.lineTotal}
                    </span>
                  </div>
                </div>
              ))}
            </div>

            <div className="mt-4 space-y-1.5 border-t border-stone-200 pt-4 text-sm text-ink-600">
              <div className="flex items-center justify-between">
                <span>Authoritative Subtotal</span>
                <span>₹{cart.subtotal}</span>
              </div>
              <div className="flex items-center justify-between">
                <span>Delivery fee</span>
                <span>₹{cart.deliveryFee ?? 0}</span>
              </div>
              <div className="flex items-center justify-between">
                <span>GST ({cart.taxRatePercent ?? 5}%)</span>
                <span>₹{cart.taxAmount ?? 0}</span>
              </div>
              <div className="flex items-center justify-between border-t border-stone-100 pt-2 text-lg font-extrabold text-ink-900">
                <span>Total payable</span>
                <span>
                  ₹
                  {cart.totalPayable ??
                    cart.subtotal + (cart.deliveryFee ?? 0) + (cart.taxAmount ?? 0)}
                </span>
              </div>
              {cart.exceedsBudget && (
                <p className="text-xs font-semibold text-rose-700">
                  Total payable exceeds your profile budget of ₹{cart.budgetLimit}.
                </p>
              )}
              {!activePreview && (
                <Button
                  size="lg"
                  className="mt-4 w-full"
                  disabled={busy}
                  onClick={handlePreview}
                >
                  Preview Order &amp; Generate Confirmation ID
                </Button>
              )}
            </div>
          </Card>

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
                  <Card className="border-2 border-brand-500 p-6">
                    <div className="flex items-center gap-2 text-brand-700">
                      <ShieldCheck className="h-5 w-5" />
                      <h2 className="text-lg font-extrabold">Order Preview Ready</h2>
                    </div>
                    <div className="mt-4 space-y-2 text-sm text-ink-700">
                      <div className="space-y-1 rounded-xl border border-stone-200 bg-stone-50 p-3">
                        <div className="flex items-center justify-between">
                          <span>Subtotal</span>
                          <span>₹{activePreview.subtotal}</span>
                        </div>
                        <div className="flex items-center justify-between">
                          <span>Delivery fee</span>
                          <span>₹{previewDeliveryFee}</span>
                        </div>
                        <div className="flex items-center justify-between">
                          <span>GST ({previewTaxRate}%)</span>
                          <span>₹{previewTaxAmount}</span>
                        </div>
                        <div className="flex items-center justify-between border-t border-stone-200 pt-1.5 font-extrabold text-ink-900">
                          <span>Total payable</span>
                          <span>₹{previewTotalPayable}</span>
                        </div>
                      </div>
                      <p>
                        <strong>ETA:</strong> {activePreview.estimatedEtaMinutes} min
                      </p>
                      <p>
                        <strong>Delivery:</strong>{' '}
                        {activePreview.deliveryAddress ??
                          `${activePreview.deliveryCity} (city-centre fallback)`}
                      </p>
                      <p className="font-mono text-xs text-ink-500">
                        ID: {activePreview.confirmationId}
                      </p>
                      <p className="text-xs text-ink-500">
                        Expires: {new Date(activePreview.expiresAt).toLocaleTimeString()}
                      </p>
                    </div>

                    {activePreview.requiresHighValueApproval &&
                    !activePreview.highValueApproved ? (
                      <div className="mt-5 space-y-3 rounded-xl border border-rose-200 bg-rose-50 p-4">
                        <p className="flex items-center gap-1.5 text-xs font-bold text-rose-800">
                          <AlertTriangle className="h-4 w-4 shrink-0" />
                          Order subtotal ₹{activePreview.subtotal} exceeds ₹
                          {activePreview.highValueThresholdInr} (total payable ₹
                          {previewTotalPayable})
                        </p>
                        <Button
                          variant="danger"
                          className="w-full"
                          disabled={busy}
                          onClick={() =>
                            handleApproveHighValue(activePreview.confirmationId)
                          }
                        >
                          Step 1: Approve High-Value Order (₹{previewTotalPayable})
                        </Button>
                      </div>
                    ) : (
                      <Button
                        variant="emerald"
                        size="lg"
                        className="mt-5 w-full"
                        disabled={busy}
                        onClick={() => handlePlaceOrder(activePreview.confirmationId)}
                      >
                        Confirm &amp; Place Order (₹{previewTotalPayable})
                      </Button>
                    )}
                  </Card>
                );
              })()
            ) : (
              <Card className="p-6 text-sm text-ink-500">
                Click &ldquo;Preview Order&rdquo; to verify current availability,
                allergen rules, and generate a single-use server confirmation ID.
              </Card>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
