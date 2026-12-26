import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { argon2id } from '@noble/hashes/argon2';

// OWASP Argon2id baseline configuration (19 MiB memory, 2 iterations, 1 thread)
const ARGON2_MEMORY_KIB = 19456;
const ARGON2_ITERATIONS = 2;
const ARGON2_PARALLELISM = 1;
const ARGON2_KEY_LEN = 32;

export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const derived = argon2id(new TextEncoder().encode(password), salt, {
    t: ARGON2_ITERATIONS,
    m: ARGON2_MEMORY_KIB,
    p: ARGON2_PARALLELISM,
    dkLen: ARGON2_KEY_LEN,
  });

  const saltB64 = Buffer.from(salt).toString('base64');
  const hashB64 = Buffer.from(derived).toString('base64');
  return `$argon2id$v=19$m=${ARGON2_MEMORY_KIB},t=${ARGON2_ITERATIONS},p=${ARGON2_PARALLELISM}$${saltB64}$${hashB64}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const parts = storedHash.split('$');
  // Expected: ['', 'argon2id', 'v=19', 'm=...,t=...,p=...', saltB64, hashB64]
  if (parts.length !== 6 || parts[1] !== 'argon2id') {
    return false;
  }

  const paramPart = parts[3] ?? '';
  const saltB64 = parts[4] ?? '';
  const hashB64 = parts[5] ?? '';

  const paramMap = new Map<string, number>();
  for (const kv of paramPart.split(',')) {
    const [k, v] = kv.split('=');
    if (k && v && Number.isFinite(Number(v))) {
      paramMap.set(k, Number(v));
    }
  }

  const m = paramMap.get('m');
  const t = paramMap.get('t');
  const p = paramMap.get('p');
  if (!m || !t || !p) {
    return false;
  }

  const salt = Buffer.from(saltB64, 'base64');
  const expectedHash = Buffer.from(hashB64, 'base64');
  if (salt.length === 0 || expectedHash.length === 0) {
    return false;
  }

  const computed = argon2id(new TextEncoder().encode(password), salt, {
    t,
    m,
    p,
    dkLen: expectedHash.length,
  });

  return timingSafeEqual(Buffer.from(computed), expectedHash);
}

export function generateOpaqueToken(prefix = 'twg'): string {
  return `${prefix}_${randomBytes(32).toString('base64url')}`;
}

export function generateConfirmationId(): string {
  return `conf_${randomBytes(24).toString('base64url')}`;
}

export function generateOrderId(): string {
  return `ORD-${randomBytes(6).toString('hex').toUpperCase()}`;
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export interface CartHashInput {
  userId: string;
  cartId: string;
  cartVersion: number;
  restaurantId: string;
  subtotal: number;
  deliveryCity: string;
  deliveryAddress: string | null;
  deliveryLat: number;
  deliveryLng: number;
  items: Array<{
    dishId: string;
    quantity: number;
    unitPrice: number;
  }>;
}

export function computeCartHash(input: CartHashInput): string {
  const canonicalItems = [...input.items]
    .sort((a, b) => a.dishId.localeCompare(b.dishId))
    .map((item) => ({
      dishId: item.dishId,
      quantity: item.quantity,
      unitPrice: item.unitPrice,
    }));

  const canonicalPayload = JSON.stringify({
    userId: input.userId,
    cartId: input.cartId,
    cartVersion: input.cartVersion,
    restaurantId: input.restaurantId,
    subtotal: input.subtotal,
    deliveryCity: input.deliveryCity,
    deliveryAddress: input.deliveryAddress ?? null,
    deliveryLat: Number(input.deliveryLat.toFixed(6)),
    deliveryLng: Number(input.deliveryLng.toFixed(6)),
    items: canonicalItems,
  });

  return createHash('sha256').update(canonicalPayload, 'utf8').digest('hex');
}
