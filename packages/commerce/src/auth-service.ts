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
  normalizeAllergenList,
  type DietType,
  type EvalTokenRequest,
  type LoginRequest,
  type PreferredLanguage,
  type ProfileUpdate,
  type RegisterRequest,
} from '@twiggy/shared';
import { randomUUID } from 'node:crypto';
import { AppError } from './errors.js';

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

function getTokenTtlMs(): number {
  const hours = Number(process.env.AUTH_TOKEN_TTL_HOURS ?? DEFAULT_AUTH_TOKEN_TTL_HOURS);
  const safeHours = Number.isFinite(hours) && hours > 0 ? hours : DEFAULT_AUTH_TOKEN_TTL_HOURS;
  return safeHours * 60 * 60 * 1000;
}

function formatProfile(profile: UserProfile): AuthContext['profile'] {
  return {
    userId: profile.userId,
    name: profile.name,
    address: profile.address,
    city: profile.city,
    latitude: profile.latitude,
    longitude: profile.longitude,
    diet: profile.diet as DietType,
    allergens: profile.allergens,
    defaultBudget: profile.defaultBudget,
    isCityCentreFallback: profile.address === null,
    preferredLanguage: (profile.preferredLanguage as PreferredLanguage) ?? 'auto',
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

  const latitude = input.latitude ?? cityCentre.lat;
  const longitude = input.longitude ?? cityCentre.lng;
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
        diet: input.diet,
        allergens,
        defaultBudget: input.defaultBudget ?? null,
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
        diet: input.diet,
        allergens,
        defaultBudget: input.budget ?? null,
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
  let nextLat = patch.latitude ?? current.latitude;
  let nextLng = patch.longitude ?? current.longitude;

  if (patch.city && patch.latitude === undefined && patch.longitude === undefined) {
    const cityCentre = getCityCentre(patch.city);
    if (cityCentre) {
      nextLat = cityCentre.lat;
      nextLng = cityCentre.lng;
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
        address: patch.address !== undefined ? patch.address : current.address,
        city: nextCity,
        latitude: nextLat,
        longitude: nextLng,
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
