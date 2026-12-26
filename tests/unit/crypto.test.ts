import { describe, expect, it } from 'vitest';
import {
  computeCartHash,
  generateConfirmationId,
  generateOpaqueToken,
  hashPassword,
  hashToken,
  verifyPassword,
} from '../../packages/security/src/index.js';

describe('Argon2id password hashing, opaque tokens, and cart integrity hashes', () => {
  it('hashes and verifies passwords with Argon2id', () => {
    const hash = hashPassword('Str0ngP@ssword!');
    expect(hash.startsWith('$argon2id$')).toBe(true);
    expect(verifyPassword('Str0ngP@ssword!', hash)).toBe(true);
    expect(verifyPassword('wrong-password', hash)).toBe(false);
  });

  it('generates unique high-entropy tokens and deterministic SHA-256 hashes', () => {
    const t1 = generateOpaqueToken();
    const t2 = generateOpaqueToken();
    expect(t1).not.toBe(t2);
    expect(t1.startsWith('twg_')).toBe(true);
    expect(hashToken(t1)).toHaveLength(64);
    expect(hashToken(t1)).toBe(hashToken(t1));

    const c1 = generateConfirmationId();
    const c2 = generateConfirmationId();
    expect(c1).not.toBe(c2);
    expect(c1.startsWith('conf_')).toBe(true);
  });

  it('invalidates cart hash on any item, quantity, price, version, or address mutation', () => {
    const base = {
      userId: 'u1',
      cartId: 'c1',
      cartVersion: 1,
      restaurantId: 'R001',
      subtotal: 286,
      deliveryCity: 'Bengaluru',
      deliveryAddress: null,
      deliveryLat: 12.9716,
      deliveryLng: 77.5946,
      items: [{ dishId: 'D0005', quantity: 1, unitPrice: 286 }],
    };
    const baseHash = computeCartHash(base);

    expect(computeCartHash({ ...base, cartVersion: 2 })).not.toBe(baseHash);
    expect(computeCartHash({ ...base, deliveryAddress: '221B Baker Street' })).not.toBe(baseHash);
    expect(computeCartHash({ ...base, deliveryLat: 12.98 })).not.toBe(baseHash);
    expect(
      computeCartHash({
        ...base,
        items: [{ dishId: 'D0005', quantity: 2, unitPrice: 286 }],
      }),
    ).not.toBe(baseHash);
    expect(
      computeCartHash({
        ...base,
        items: [{ dishId: 'D0005', quantity: 1, unitPrice: 290 }],
      }),
    ).not.toBe(baseHash);
  });
});
