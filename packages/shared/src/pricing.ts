export const DEFAULT_DELIVERY_FEE_INR = 30;
export const DEFAULT_GST_TAX_RATE_PERCENT = 5;
export const DEFAULT_FREE_DELIVERY_THRESHOLD_INR = 0;

export interface PricingConfig {
  deliveryFeeInr: number;
  taxRatePercent: number;
  freeDeliveryThresholdInr: number;
}

export interface OrderPricingBreakdown {
  subtotal: number;
  deliveryFee: number;
  taxRatePercent: number;
  taxAmount: number;
  totalPayable: number;
}

export function resolvePricingConfigFromEnv(): PricingConfig {
  const feeRaw = Number(process.env.DELIVERY_FEE_INR ?? DEFAULT_DELIVERY_FEE_INR);
  const taxRaw = Number(process.env.GST_TAX_RATE_PERCENT ?? DEFAULT_GST_TAX_RATE_PERCENT);
  const freeRaw = Number(
    process.env.FREE_DELIVERY_THRESHOLD_INR ?? DEFAULT_FREE_DELIVERY_THRESHOLD_INR,
  );
  return {
    deliveryFeeInr: Number.isFinite(feeRaw) && feeRaw >= 0 ? Math.round(feeRaw) : DEFAULT_DELIVERY_FEE_INR,
    taxRatePercent: Number.isFinite(taxRaw) && taxRaw >= 0 && taxRaw <= 28 ? taxRaw : DEFAULT_GST_TAX_RATE_PERCENT,
    freeDeliveryThresholdInr: Number.isFinite(freeRaw) && freeRaw > 0 ? Math.round(freeRaw) : 0,
  };
}

/**
 * Deterministic food-delivery pricing breakdown (subtotal + delivery fee + GST).
 * Empty carts (subtotal <= 0) carry zero fees and taxes.
 */
export function computeOrderPricing(
  subtotal: number,
  config: Partial<PricingConfig> = {},
): OrderPricingBreakdown {
  const resolved = resolvePricingConfigFromEnv();
  const deliveryFeeInr = config.deliveryFeeInr ?? resolved.deliveryFeeInr;
  const taxRatePercent = config.taxRatePercent ?? resolved.taxRatePercent;
  const freeThreshold = config.freeDeliveryThresholdInr ?? resolved.freeDeliveryThresholdInr;

  const cleanSubtotal = Number.isFinite(subtotal) && subtotal > 0 ? Math.round(subtotal) : 0;
  if (cleanSubtotal === 0) {
    return {
      subtotal: 0,
      deliveryFee: 0,
      taxRatePercent,
      taxAmount: 0,
      totalPayable: 0,
    };
  }

  const deliveryFee =
    freeThreshold > 0 && cleanSubtotal >= freeThreshold ? 0 : Math.max(0, Math.round(deliveryFeeInr));
  const taxAmount = Math.round((cleanSubtotal * taxRatePercent) / 100);
  const totalPayable = cleanSubtotal + deliveryFee + taxAmount;

  return {
    subtotal: cleanSubtotal,
    deliveryFee,
    taxRatePercent,
    taxAmount,
    totalPayable,
  };
}

/**
 * Computes the highest item subtotal whose total payable (subtotal + delivery fee + GST)
 * still stays within `totalBudgetInr`.
 */
export function maxSubtotalForTotalBudget(
  totalBudgetInr: number,
  config: Partial<PricingConfig> = {},
): number {
  if (!Number.isFinite(totalBudgetInr) || totalBudgetInr <= 0) return 0;
  const resolved = resolvePricingConfigFromEnv();
  const fee = config.deliveryFeeInr ?? resolved.deliveryFeeInr;
  const taxRate = config.taxRatePercent ?? resolved.taxRatePercent;
  const freeThreshold = config.freeDeliveryThresholdInr ?? resolved.freeDeliveryThresholdInr;

  const estimate = (sub: number) =>
    computeOrderPricing(sub, {
      deliveryFeeInr: fee,
      taxRatePercent: taxRate,
      freeDeliveryThresholdInr: freeThreshold,
    }).totalPayable;

  // Approximate upper bound then walk down/up exact integer rupees for rounding accuracy
  const rawFree = Math.floor(totalBudgetInr / (1 + taxRate / 100));
  if (freeThreshold > 0 && rawFree >= freeThreshold) {
    let s = Math.min(rawFree + 2, totalBudgetInr);
    while (s > 0 && estimate(s) > totalBudgetInr) s -= 1;
    if (s >= freeThreshold) return s;
  }

  const approx = Math.max(0, Math.floor((totalBudgetInr - fee) / (1 + taxRate / 100)));
  let candidate = approx + 2;
  while (candidate > 0 && estimate(candidate) > totalBudgetInr) {
    candidate -= 1;
  }
  return Math.max(0, candidate);
}
