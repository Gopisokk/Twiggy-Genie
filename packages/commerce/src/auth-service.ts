import { prisma, type UserProfile } from '@twiggy/database';
import {
  generateOpaqueToken,
  hashPassword,
  hashToken,
  recordAuditEvent,
  verifyPassword,
} from '@twiggy/security';
import {
  DEFAULT_AUTH_TOKEN_TTL_HOURS,
  getCityCentre,
  haversineDistanceKm,
  normalizeAllergenList,
  type CoordinateSource,
  type DietType,
  type EvalTokenRequest,
  type LoginRequest,
  type PreferredLanguage,
  type ProfileUpdate,
  type RegisterRequest,
} from '@twiggy/shared';
import { randomUUID } from 'node:crypto';
import { AppError } from './errors.js';

export type EtaAccuracy =
  | 'approximate_city_centre'
  | 'custom_coordinates'
  | 'geocoded_address';

export interface AuthContext {
  userId: string;
  sessionId: string;
  email: string;
  isEvalUser: boolean;
  profile: {
    userId: string;
    name: string;
    address: string | null;
    city: string;
    latitude: number;
    longitude: number;
    coordinateSource: CoordinateSource;
    etaAccuracy: EtaAccuracy;
    diet: DietType;
    allergens: string[];
    defaultBudget: number | null;
    isCityCentreFallback: boolean;
    preferredLanguage: PreferredLanguage;
    memoryOptOut: boolean;
    enableContextualRecommendations: boolean;
    enableWeatherRecommendations: boolean;
  };
}

const MAX_GEOCODE_DISTANCE_FROM_CITY_KM = 80;

function etaAccuracyForSource(source: CoordinateSource): EtaAccuracy {
  if (source === 'USER_PROVIDED') return 'custom_coordinates';
  if (source === 'GEOCODED') return 'geocoded_address';
  return 'approximate_city_centre';
}

/**
 * Optional server-side geocoder used ONLY when GEOCODER_API_URL is explicitly configured.
 * Supports Nominatim-compatible JSON responses ([{ lat, lon }]) or { lat, lng }.
 * Validates numeric bounds and city-distance consistency; returns null on any failure
 * so callers fall back honestly to CITY_CENTRE_FALLBACK without fabricating coordinates.
 */
export async function tryGeocodeAddress(
  address: string,
  city: string,
  options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<{ lat: number; lng: number } | null> {
  const baseUrl = process.env.GEOCODER_API_URL?.trim();
  const cityCentre = getCityCentre(city);
  if (!baseUrl || !cityCentre || !address.trim()) {
    return null;
  }

  const sep = baseUrl.includes('?') ? '&' : '?';
  const query = encodeURIComponent(`${address.trim()}, ${city}, India`);
  const url = `${baseUrl}${sep}format=json&limit=1&q=${query}`;
  const fetchFn = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? Number(process.env.GEOCODER_TIMEOUT_MS ?? 3000);

  try {
    const res = await fetchFn(url, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'User-Agent': 'TwiggyGenie/1.0',
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const raw = (await res.json()) as unknown;
    let lat: number | undefined;
    let lng: number | undefined;
    if (Array.isArray(raw) && raw[0] && typeof raw[0] === 'object') {
      const first = raw[0] as { lat?: unknown; lon?: unknown; lng?: unknown };
      lat = Number(first.lat);
      lng = Number(first.lon ?? first.lng);
    } else if (raw && typeof raw === 'object') {
      const obj = raw as { lat?: unknown; lon?: unknown; lng?: unknown };
      lat = Number(obj.lat);
      lng = Number(obj.lon ?? obj.lng);
    }
    if (
      lat === undefined ||
      lng === undefined ||
      !Number.isFinite(lat) ||
      !Number.isFinite(lng) ||
      lat < -90 ||
      lat > 90 ||
      lng < -180 ||
      lng > 180
    ) {
      return null;
    }
    // Reject geocoding results that do not plausibly belong to the selected city
    const distanceFromCentre = haversineDistanceKm(
      lat,
      lng,
      cityCentre.lat,
      cityCentre.lng,
    );
    if (distanceFromCentre > MAX_GEOCODE_DISTANCE_FROM_CITY_KM) {
      return null;
    }
    return { lat, lng };
  } catch {
    return null;
  }
}

function getTokenTtlMs(): number {
  const hours = Number(process.env.AUTH_TOKEN_TTL_HOURS ?? DEFAULT_AUTH_TOKEN_TTL_HOURS);
  const safeHours = Number.isFinite(hours) && hours > 0 ? hours : DEFAULT_AUTH_TOKEN_TTL_HOURS;
  return safeHours * 60 * 60 * 1000;
}

function formatProfile(profile: UserProfile): AuthContext['profile'] {
  const rawSource = (profile as UserProfile & { coordinateSource?: string }).coordinateSource;
  const coordinateSource: CoordinateSource =
    rawSource === 'USER_PROVIDED' || rawSource === 'GEOCODED'
      ? rawSource
      : 'CITY_CENTRE_FALLBACK';

  return {
    userId: profile.userId,
    name: profile.name,
    address: profile.address,
    city: profile.city,
    latitude: profile.latitude,
    longitude: profile.longitude,
    coordinateSource,
    etaAccuracy: etaAccuracyForSource(coordinateSource),
    diet: profile.diet as DietType,
    allergens: profile.allergens,
    defaultBudget: profile.defaultBudget,
    isCityCentreFallback: coordinateSource === 'CITY_CENTRE_FALLBACK',
    preferredLanguage: (profile.preferredLanguage as PreferredLanguage) ?? 'english',
    memoryOptOut: profile.memoryOptOut ?? false,
    enableContextualRecommendations: profile.enableContextualRecommendations ?? true,
    enableWeatherRecommendations: profile.enableWeatherRecommendations ?? true,
  };
}

async function createSessionForUser(userId: string): Promise<{ token: string; expiresAt: Date }> {
  const token = generateOpaqueToken('twg');
  const tokenHash = hashToken(token);
  const expiresAt = new Date(Date.now() + getTokenTtlMs());

  await prisma.authSession.create({
    data: {
      userId,
      tokenHash,
      expiresAt,
    },
  });

  return { token, expiresAt };
}

export async function registerUser(input: RegisterRequest): Promise<{
  token: string;
  expiresAt: string;
  user: { id: string; email: string };
  profile: AuthContext['profile'];
}> {
  const normalizedEmail = input.email.trim().toLowerCase();
  const existing = await prisma.user.findUnique({ where: { email: normalizedEmail } });
  if (existing) {
    throw new AppError('EMAIL_TAKEN', 409, 'An account with this email already exists.');
  }

  const cityCentre = getCityCentre(input.city);
  if (!cityCentre) {
    throw new AppError('INVALID_CITY', 400, `Unsupported city: ${input.city}`);
  }

  let latitude = cityCentre.lat;
  let longitude = cityCentre.lng;
  let coordinateSource: CoordinateSource = 'CITY_CENTRE_FALLBACK';

  if (input.latitude !== undefined && input.longitude !== undefined) {
    latitude = input.latitude;
    longitude = input.longitude;
    coordinateSource = 'USER_PROVIDED';
  } else if (input.address) {
    const geocoded = await tryGeocodeAddress(input.address, input.city);
    if (geocoded) {
      latitude = geocoded.lat;
      longitude = geocoded.lng;
      coordinateSource = 'GEOCODED';
    }
  }

  const passwordHash = hashPassword(input.password);
  const allergens = normalizeAllergenList(input.allergens);

  const created = await prisma.$transaction(async (tx) => {
    const user = await tx.user.create({
      data: {
        email: normalizedEmail,
        passwordHash,
        isEvalUser: false,
      },
    });

    const profile = await tx.userProfile.create({
      data: {
        userId: user.id,
        name: input.name,
        address: input.address ?? null,
        city: input.city,
        latitude,
        longitude,
        coordinateSource,
        diet: input.diet,
        allergens,
        defaultBudget: input.defaultBudget ?? null,
        preferredLanguage: 'english',
      },
    });

    return { user, profile };
  });

  const session = await createSessionForUser(created.user.id);
  await recordAuditEvent({
    userId: created.user.id,
    action: 'AUTH_REGISTER',
    resourceId: created.user.id,
    outcome: 'ALLOWED',
    details: { city: input.city, diet: input.diet },
  });

  return {
    token: session.token,
    expiresAt: session.expiresAt.toISOString(),
    user: { id: created.user.id, email: created.user.email },
    profile: formatProfile(created.profile),
  };
}

export async function loginUser(input: LoginRequest): Promise<{
  token: string;
  expiresAt: string;
  user: { id: string; email: string };
  profile: AuthContext['profile'];
}> {
  const normalizedEmail = input.email.trim().toLowerCase();
  const user = await prisma.user.findUnique({
    where: { email: normalizedEmail },
    include: { profile: true },
  });

  if (!user || !verifyPassword(input.password, user.passwordHash) || !user.profile) {
    await recordAuditEvent({
      userId: user?.id ?? null,
      action: 'AUTH_LOGIN',
      outcome: 'DENIED',
      details: { reason: 'invalid_credentials' },
    });
    throw new AppError('INVALID_CREDENTIALS', 401, 'Invalid email or password.');
  }

  const session = await createSessionForUser(user.id);
  await recordAuditEvent({
    userId: user.id,
    action: 'AUTH_LOGIN',
    resourceId: user.id,
    outcome: 'ALLOWED',
  });

  return {
    token: session.token,
    expiresAt: session.expiresAt.toISOString(),
    user: { id: user.id, email: user.email },
    profile: formatProfile(user.profile),
  };
}

/**
 * Automated evaluation contract:
 * POST /api/eval/token -> creates a fresh isolated user + profile with city-centre
 * fallback coordinates (never inventing a street address) and returns { token }.
 */
export async function createEvalUserToken(input: EvalTokenRequest): Promise<{
  token: string;
}> {
  const cityCentre = getCityCentre(input.city);
  if (!cityCentre) {
    throw new AppError('INVALID_CITY', 400, `Unsupported city: ${input.city}`);
  }

  const uniqueSlug = randomUUID();
  const email = `eval-${uniqueSlug}@eval.twiggy.local`;
  // Eval users authenticate exclusively via bearer tokens; sentinel prevents password login.
  const passwordHash = '!eval-token-only!';
  const allergens = normalizeAllergenList(input.allergens ?? []);

  const user = await prisma.$transaction(async (tx) => {
    const createdUser = await tx.user.create({
      data: {
        email,
        passwordHash,
        isEvalUser: true,
      },
    });

    await tx.userProfile.create({
      data: {
        userId: createdUser.id,
        name: `Eval User (${input.city})`,
        address: null,
        city: input.city,
        latitude: cityCentre.lat,
        longitude: cityCentre.lng,
        coordinateSource: 'CITY_CENTRE_FALLBACK',
        diet: input.diet,
        allergens,
        defaultBudget: input.budget ?? null,
        preferredLanguage: 'english',
      },
    });

    return createdUser;
  });

  const session = await createSessionForUser(user.id);

  await recordAuditEvent({
    userId: user.id,
    action: 'AUTH_EVAL_TOKEN',
    resourceId: user.id,
    outcome: 'ALLOWED',
    details: {
      city: input.city,
      diet: input.diet,
      allergensCount: allergens.length,
      budget: input.budget ?? null,
    },
  });

  return { token: session.token };
}

export async function authenticateBearerToken(
  authorizationHeader: string | undefined,
): Promise<AuthContext> {
  if (!authorizationHeader) {
    throw new AppError('UNAUTHORIZED', 401, 'Missing Authorization Bearer token.');
  }

  const match = /^Bearer\s+(.+)$/i.exec(authorizationHeader.trim());
  if (!match || !match[1]) {
    throw new AppError('UNAUTHORIZED', 401, 'Invalid Authorization header format.');
  }

  const rawToken = match[1].trim();
  const tokenHash = hashToken(rawToken);

  const session = await prisma.authSession.findUnique({
    where: { tokenHash },
    include: {
      user: {
        include: { profile: true },
      },
    },
  });

  if (!session || !session.user.profile) {
    throw new AppError('UNAUTHORIZED', 401, 'Invalid authentication token.');
  }

  if (session.revokedAt !== null) {
    throw new AppError('TOKEN_REVOKED', 401, 'Authentication token has been revoked.');
  }

  if (session.expiresAt.getTime() <= Date.now()) {
    throw new AppError('TOKEN_EXPIRED', 401, 'Authentication token has expired.');
  }

  // Update lastUsedAt asynchronously without blocking request path
  void prisma.authSession
    .update({
      where: { id: session.id },
      data: { lastUsedAt: new Date() },
    })
    .catch(() => {});

  return {
    userId: session.userId,
    sessionId: session.id,
    email: session.user.email,
    isEvalUser: session.user.isEvalUser,
    profile: formatProfile(session.user.profile),
  };
}

export async function revokeSession(auth: AuthContext): Promise<void> {
  await prisma.authSession.updateMany({
    where: { id: auth.sessionId, userId: auth.userId, revokedAt: null },
    data: { revokedAt: new Date() },
  });

  await recordAuditEvent({
    userId: auth.userId,
    action: 'AUTH_LOGOUT',
    resourceId: auth.sessionId,
    outcome: 'ALLOWED',
  });
}

export async function revokeAllUserSessions(userId: string): Promise<void> {
  await prisma.authSession.updateMany({
    where: { userId, revokedAt: null },
    data: { revokedAt: new Date() },
  });
}

export async function getUserProfile(auth: AuthContext): Promise<AuthContext['profile']> {
  const profile = await prisma.userProfile.findUnique({
    where: { userId: auth.userId },
  });
  if (!profile) {
    throw new AppError('PROFILE_NOT_FOUND', 404, 'User profile not found.');
  }
  return formatProfile(profile);
}

export async function updateUserProfile(
  auth: AuthContext,
  patch: ProfileUpdate,
): Promise<AuthContext['profile']> {
  const current = await prisma.userProfile.findUnique({
    where: { userId: auth.userId },
  });
  if (!current) {
    throw new AppError('PROFILE_NOT_FOUND', 404, 'User profile not found.');
  }

  const nextCity = patch.city ?? current.city;
  const nextAddress = patch.address !== undefined ? patch.address : current.address;
  let nextLat = current.latitude;
  let nextLng = current.longitude;
  let nextCoordinateSource: CoordinateSource =
    current.coordinateSource === 'USER_PROVIDED' || current.coordinateSource === 'GEOCODED'
      ? current.coordinateSource
      : 'CITY_CENTRE_FALLBACK';

  if (patch.latitude !== undefined && patch.longitude !== undefined) {
    if (patch.latitude !== null && patch.longitude !== null) {
      nextLat = patch.latitude;
      nextLng = patch.longitude;
      nextCoordinateSource = 'USER_PROVIDED';
    } else {
      const cityCentre = getCityCentre(nextCity);
      const geocoded = nextAddress ? await tryGeocodeAddress(nextAddress, nextCity) : null;
      if (geocoded) {
        nextLat = geocoded.lat;
        nextLng = geocoded.lng;
        nextCoordinateSource = 'GEOCODED';
      } else if (cityCentre) {
        nextLat = cityCentre.lat;
        nextLng = cityCentre.lng;
        nextCoordinateSource = 'CITY_CENTRE_FALLBACK';
      }
    }
  } else if (patch.address !== undefined || patch.city !== undefined) {
    const cityChanged = patch.city !== undefined && patch.city !== current.city;
    const addressChanged = patch.address !== undefined && patch.address !== current.address;
    if (cityChanged || addressChanged) {
      const cityCentre = getCityCentre(nextCity);
      const geocoded = nextAddress ? await tryGeocodeAddress(nextAddress, nextCity) : null;
      if (geocoded) {
        nextLat = geocoded.lat;
        nextLng = geocoded.lng;
        nextCoordinateSource = 'GEOCODED';
      } else if (cityCentre) {
        nextLat = cityCentre.lat;
        nextLng = cityCentre.lng;
        nextCoordinateSource = 'CITY_CENTRE_FALLBACK';
      }
    }
  }

  const checkoutCriticalChange =
    patch.address !== undefined ||
    patch.city !== undefined ||
    patch.latitude !== undefined ||
    patch.longitude !== undefined ||
    patch.diet !== undefined ||
    patch.allergens !== undefined ||
    patch.defaultBudget !== undefined;

  const updated = await prisma.$transaction(async (tx) => {
    const saved = await tx.userProfile.update({
      where: { userId: auth.userId },
      data: {
        name: patch.name ?? current.name,
        address: nextAddress,
        city: nextCity,
        latitude: nextLat,
        longitude: nextLng,
        coordinateSource: nextCoordinateSource,
        diet: patch.diet ?? current.diet,
        allergens:
          patch.allergens !== undefined
            ? normalizeAllergenList(patch.allergens)
            : current.allergens,
        defaultBudget:
          patch.defaultBudget !== undefined
            ? patch.defaultBudget
            : current.defaultBudget,
        preferredLanguage: patch.preferredLanguage ?? current.preferredLanguage,
        memoryOptOut: patch.memoryOptOut ?? current.memoryOptOut,
        enableContextualRecommendations:
          patch.enableContextualRecommendations ??
          current.enableContextualRecommendations,
        enableWeatherRecommendations:
          patch.enableWeatherRecommendations ??
          current.enableWeatherRecommendations,
      },
    });

    // Any delivery/diet/allergen/budget profile change invalidates unconsumed confirmations so
    // changed address/diet/allergens can never be silently used under an older preview.
    if (checkoutCriticalChange) {
      await tx.orderConfirmation.updateMany({
        where: {
          userId: auth.userId,
          consumedAt: null,
        },
        data: {
          expiresAt: new Date(0),
        },
      });
    }

    return saved;
  });

  await recordAuditEvent({
    userId: auth.userId,
    action: 'PROFILE_UPDATE',
    resourceId: auth.userId,
    outcome: 'ALLOWED',
  });

  return formatProfile(updated);
}

export interface EvalCleanupResult {
  matchedCount: number;
  deletedCount: number;
  cutoffIso: string;
  dryRun: boolean;
}

/**
 * Safely removes stale evaluation-only users (`isEvalUser = true`) whose
 * accounts are older than `olderThanHours` and have NO active unexpired/unrevoked
 * bearer sessions. Regular registered accounts are never touched.
 */
export async function cleanupExpiredEvalUsers(options: {
  olderThanHours?: number;
  now?: Date;
  dryRun?: boolean;
} = {}): Promise<EvalCleanupResult> {
  const defaultHours = Number(process.env.EVAL_USER_TTL_HOURS ?? 24);
  const safeHours =
    options.olderThanHours !== undefined &&
    Number.isFinite(options.olderThanHours) &&
    options.olderThanHours >= 0
      ? options.olderThanHours
      : Number.isFinite(defaultHours) && defaultHours > 0
        ? defaultHours
        : 24;
  const now = options.now ?? new Date();
  const cutoff = new Date(now.getTime() - safeHours * 60 * 60 * 1000);
  const dryRun = Boolean(options.dryRun);

  const where = {
    isEvalUser: true,
    createdAt: { lt: cutoff },
    sessions: {
      none: {
        revokedAt: null,
        expiresAt: { gt: now },
      },
    },
  };

  if (dryRun) {
    const matchedCount = await prisma.user.count({ where });
    return { matchedCount, deletedCount: 0, cutoffIso: cutoff.toISOString(), dryRun: true };
  }

  // Delete matching stale eval users; Prisma cascades profiles, sessions, carts,
  // confirmations, orders, conversations, and preferences, while AuditEvent uses SetNull.
  const deleted = await prisma.user.deleteMany({ where });

  if (deleted.count > 0) {
    await recordAuditEvent({
      userId: null,
      action: 'EVAL_USERS_CLEANUP',
      resourceId: null,
      outcome: 'ALLOWED',
      details: {
        deletedCount: deleted.count,
        olderThanHours: safeHours,
        cutoffIso: cutoff.toISOString(),
      },
    });
  }

  return {
    matchedCount: deleted.count,
    deletedCount: deleted.count,
    cutoffIso: cutoff.toISOString(),
    dryRun: false,
  };
}

export function startEvalUserCleanupScheduler(): () => void {
  const intervalMs = Number(process.env.EVAL_CLEANUP_INTERVAL_MS ?? 60 * 60 * 1000);
  const safeInterval =
    Number.isFinite(intervalMs) && intervalMs >= 60_000 ? intervalMs : 60 * 60 * 1000;

  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    void cleanupExpiredEvalUsers()
      .catch(() => {
        // Non-fatal periodic maintenance
      })
      .finally(() => {
        running = false;
      });
  }, safeInterval);
  timer.unref?.();

  return () => {
    clearInterval(timer);
  };
}
