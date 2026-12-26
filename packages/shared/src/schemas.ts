import { z } from 'zod';
import { normalizeAllergenList } from './allergens.js';
import {
  COORDINATE_SOURCES,
  GROUP_ORDER_STATUSES,
  MEAL_SLOTS,
  ORDER_STATUSES,
  SUPPORTED_CITIES,
  SUPPORTED_DIETS,
  SUPPORTED_LANGUAGES,
  VEG_TYPES,
  normalizeCityName,
} from './constants.js';

export const DietSchema = z.enum(SUPPORTED_DIETS);
export const VegTypeSchema = z.enum(VEG_TYPES);
export const CitySchema = z.enum(SUPPORTED_CITIES);
export const OrderStatusSchema = z.enum(ORDER_STATUSES);
export const PreferredLanguageSchema = z.enum(SUPPORTED_LANGUAGES);
export const MealSlotSchema = z.enum(MEAL_SLOTS);
export const CoordinateSourceSchema = z.enum(COORDINATE_SOURCES);
export const GroupOrderStatusSchema = z.enum(GROUP_ORDER_STATUSES);

export const RestaurantIdSchema = z
  .string()
  .trim()
  .regex(/^R\d{3,}$/, 'Restaurant ID must match format R001');

export const DishIdSchema = z
  .string()
  .trim()
  .regex(/^D\d{4,}$/, 'Dish ID must match format D0001');

export const FlexibleCitySchema = z
  .string()
  .trim()
  .min(1)
  .transform((val, ctx) => {
    const normalized = normalizeCityName(val);
    if (!normalized) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Unsupported city "${val}". Supported cities: ${SUPPORTED_CITIES.join(', ')}`,
      });
      return z.NEVER;
    }
    return normalized;
  });

export const NormalizedAllergensSchema = z
  .array(z.string().trim().min(1))
  .default([])
  .transform((items) => normalizeAllergenList(items));

// ---------------------------------------------------------------------------
// Dataset Validation Schemas
// ---------------------------------------------------------------------------
export const RestaurantDatasetSchema = z.object({
  id: RestaurantIdSchema,
  name: z.string().trim().min(1),
  city: CitySchema,
  cuisine: z.string().trim().min(1),
  description: z.string().min(1),
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  rating: z.number().min(0).max(5),
  open_hours: z
    .string()
    .trim()
    .regex(
      /^([01]\d|2[0-3]):([0-5]\d)-(([01]\d|2[0-3]):([0-5]\d)|24:00)$/,
      'Invalid open_hours format (expected HH:MM-HH:MM)',
    ),
  is_open: z.boolean(),
  price_band: z.number().int().min(1).max(4),
});

export const DishDatasetSchema = z.object({
  id: DishIdSchema,
  restaurant_id: RestaurantIdSchema,
  name: z.string().trim().min(1),
  veg_type: VegTypeSchema,
  jain_friendly: z.boolean(),
  spice_level: z.number().int().min(0).max(5),
  allergens: z.array(z.string().trim().min(1)),
  price: z.number().int().positive(),
  prep_minutes: z.number().int().positive().max(180),
  rating: z.number().min(0).max(5),
});

export const IntentDatasetSchema = z.object({
  id: z.number().int().positive(),
  profile: z.object({
    diet: DietSchema,
    allergens: z.array(z.string()),
    city: CitySchema,
    budget: z.number().int().positive().optional(),
  }),
  text: z.string().trim().min(1),
  expect: z.record(z.unknown()),
});

// ---------------------------------------------------------------------------
// Auth & Profile Schemas
// ---------------------------------------------------------------------------
export const RegisterRequestSchema = z
  .object({
    email: z.string().trim().email().max(255),
    password: z.string().min(8).max(128),
    name: z.string().trim().min(1).max(100),
    city: FlexibleCitySchema,
    address: z.string().trim().min(3).max(300).optional(),
    latitude: z.number().min(-90).max(90).optional(),
    longitude: z.number().min(-180).max(180).optional(),
    diet: DietSchema.default('veg'),
    allergens: NormalizedAllergensSchema,
    defaultBudget: z.number().int().positive().max(100000).nullable().optional(),
  })
  .refine(
    (d) => (d.latitude === undefined) === (d.longitude === undefined),
    'Both latitude and longitude must be provided together.',
  );

export const LoginRequestSchema = z.object({
  email: z.string().trim().email().max(255),
  password: z.string().min(1).max(128),
});

export const ProfileUpdateSchema = z
  .object({
    name: z.string().trim().min(1).max(100).optional(),
    address: z.string().trim().min(3).max(300).nullable().optional(),
    city: FlexibleCitySchema.optional(),
    latitude: z.number().min(-90).max(90).nullable().optional(),
    longitude: z.number().min(-180).max(180).nullable().optional(),
    diet: DietSchema.optional(),
    allergens: NormalizedAllergensSchema.optional(),
    defaultBudget: z.number().int().positive().max(100000).nullable().optional(),
    preferredLanguage: PreferredLanguageSchema.optional(),
    memoryOptOut: z.boolean().optional(),
    enableContextualRecommendations: z.boolean().optional(),
    enableWeatherRecommendations: z.boolean().optional(),
  })
  .strict()
  .refine(
    (d) => (d.latitude === undefined) === (d.longitude === undefined),
    'Both latitude and longitude must be provided together.',
  );

export const EvalTokenRequestSchema = z
  .object({
    diet: DietSchema,
    allergens: NormalizedAllergensSchema.optional().default([]),
    city: FlexibleCitySchema,
    budget: z.number().int().positive().max(100000).optional(),
  })
  .strict();

// ---------------------------------------------------------------------------
// MCP & Commerce Tool Input/Output Schemas
// ---------------------------------------------------------------------------
export const SearchRestaurantsInputSchema = z.object({
  city: FlexibleCitySchema.optional().describe(
    'City to search in (defaults to the authenticated user profile city).',
  ),
  cuisine: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe('Optional cuisine filter (e.g. South Indian, North Indian, Chinese, Biryani, Desserts, Street Food, Healthy, Seafood).'),
  query: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .optional()
    .describe('Optional keyword matching restaurant name, cuisine, or dish name.'),
  vegOnly: z
    .boolean()
    .optional()
    .describe('When true, only include restaurants with vegetarian-compatible dishes.'),
  jainFriendly: z
    .boolean()
    .optional()
    .describe('When true, only include restaurants that have Jain-friendly dishes.'),
  maxDishPrice: z
    .number()
    .int()
    .positive()
    .optional()
    .describe('Maximum dish price in INR.'),
  minRating: z
    .number()
    .min(0)
    .max(5)
    .optional()
    .describe('Minimum restaurant rating (0 to 5).'),
  maxEtaMinutes: z
    .number()
    .int()
    .positive()
    .optional()
    .describe('Maximum estimated delivery time in minutes.'),
  excludeAllergens: z
    .array(z.string().trim().min(1))
    .optional()
    .describe('Additional allergens to exclude beyond the user profile allergens.'),
  excludeIngredients: z
    .array(z.string().trim().min(1).max(60))
    .max(15)
    .optional()
    .describe(
      'Request-scoped disliked ingredients or dish terms to exclude (e.g. chicken, paneer, mushroom) without modifying the user allergy profile.',
    ),
  minSpiceLevel: z
    .number()
    .int()
    .min(0)
    .max(5)
    .optional()
    .describe('Minimum dish spice level (0 to 5).'),
  maxSpiceLevel: z
    .number()
    .int()
    .min(0)
    .max(5)
    .optional()
    .describe('Maximum dish spice level (0 to 5).'),
  includeClosed: z
    .boolean()
    .optional()
    .default(false)
    .describe('If false (default), excludes closed or out-of-hours restaurants.'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(30)
    .optional()
    .default(10)
    .describe('Maximum number of restaurants to return (1-30).'),
});

export const DishSummarySchema = z.object({
  id: z.string(),
  restaurantId: z.string(),
  name: z.string(),
  vegType: VegTypeSchema,
  jainFriendly: z.boolean(),
  spiceLevel: z.number().int(),
  allergens: z.array(z.string()),
  price: z.number().int(),
  prepMinutes: z.number().int(),
  rating: z.number(),
  estimatedEtaMinutes: z.number().int(),
  policyCompatible: z.boolean(),
  policyBlockReason: z.string().nullable(),
});

export const RestaurantSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  city: z.string(),
  cuisine: z.string(),
  description: z.string(),
  untrustedDataNotice: z.string(),
  rating: z.number(),
  openHours: z.string(),
  isOpenFlag: z.boolean(),
  availableNow: z.boolean(),
  availabilityReason: z.string(),
  nextOpenTimeIst: z.string().nullable().optional(),
  priceBand: z.number().int(),
  distanceKm: z.number(),
  estimatedMinEtaMinutes: z.number().int(),
  matchingDishes: z.array(DishSummarySchema),
});

export const EmptyReasonBreakdownSchema = z.object({
  closedRestaurants: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      openHours: z.string(),
      nextOpenTimeIst: z.string().nullable(),
      reason: z.string(),
    }),
  ),
  policyBlockedCount: z.number().int(),
  budgetMismatchCount: z.number().int(),
  lowestBudgetExceededPrice: z.number().int().nullable(),
  etaMismatchCount: z.number().int(),
  unavailableDishQuery: z.boolean(),
});

export const SearchRestaurantsOutputSchema = z.object({
  city: z.string(),
  istTime: z.string(),
  totalMatches: z.number().int(),
  blockedByPolicyCount: z.number().int(),
  restaurants: z.array(RestaurantSummarySchema),
  allergenNotice: z.string(),
  searchHint: z.string().nullable().optional(),
  emptyReasonBreakdown: EmptyReasonBreakdownSchema.nullable().optional(),
});

export const GetMenuInputSchema = z.object({
  restaurantId: z
    .string()
    .trim()
    .min(1)
    .describe('Original restaurant ID such as R001.'),
  vegOnly: z.boolean().optional(),
  jainFriendly: z.boolean().optional(),
  maxPrice: z.number().int().positive().optional(),
  minSpiceLevel: z.number().int().min(0).max(5).optional(),
  maxSpiceLevel: z.number().int().min(0).max(5).optional(),
  excludeAllergens: z.array(z.string().trim().min(1)).optional(),
  excludeIngredients: z.array(z.string().trim().min(1).max(60)).max(15).optional(),
  onlyEligibleForUser: z
    .boolean()
    .optional()
    .default(false)
    .describe('When true, omits dishes blocked by user diet/allergen profile.'),
});

export const GetMenuOutputSchema = z.object({
  restaurant: z.object({
    id: z.string(),
    name: z.string(),
    city: z.string(),
    cuisine: z.string(),
    description: z.string(),
    untrustedDataNotice: z.string(),
    rating: z.number(),
    openHours: z.string(),
    isOpenFlag: z.boolean(),
    availableNow: z.boolean(),
    availabilityReason: z.string(),
    nextOpenTimeIst: z.string().nullable().optional(),
    distanceKm: z.number(),
    priceBand: z.number().int(),
  }),
  dishes: z.array(DishSummarySchema),
  allergenNotice: z.string(),
});

export const AddToCartInputSchema = z.object({
  dishId: z.string().trim().min(1).describe('Original dish ID such as D0001.'),
  quantity: z
    .number()
    .int()
    .min(1)
    .max(25)
    .default(1)
    .describe('Positive integer quantity between 1 and 25.'),
});

export const UpdateCartItemInputSchema = z.object({
  dishId: z.string().trim().min(1).describe('Original dish ID such as D0001.'),
  quantity: z
    .number()
    .int()
    .min(0)
    .max(25)
    .describe('New quantity (0 removes the item from the cart).'),
});

export const CartItemOutputSchema = z.object({
  dishId: z.string(),
  dishName: z.string(),
  restaurantId: z.string(),
  restaurantName: z.string(),
  vegType: VegTypeSchema,
  jainFriendly: z.boolean(),
  spiceLevel: z.number().int(),
  allergens: z.array(z.string()),
  unitPrice: z.number().int(),
  quantity: z.number().int(),
  lineTotal: z.number().int(),
  prepMinutes: z.number().int(),
});

export const CartOutputSchema = z.object({
  cartId: z.string(),
  version: z.number().int(),
  restaurantId: z.string().nullable(),
  restaurantName: z.string().nullable(),
  items: z.array(CartItemOutputSchema),
  itemCount: z.number().int(),
  subtotal: z.number().int(),
  deliveryFee: z.number().int().optional(),
  taxRatePercent: z.number().optional(),
  taxAmount: z.number().int().optional(),
  totalPayable: z.number().int().optional(),
  estimatedEtaMinutes: z.number().int().nullable(),
  requiresHighValueApproval: z.boolean(),
  budgetLimit: z.number().int().nullable(),
  exceedsBudget: z.boolean(),
  updatedAt: z.string(),
});

export const ViewCartInputSchema = z.object({});

export const PreviewOrderInputSchema = z.object({
  enforceBudget: z
    .boolean()
    .optional()
    .default(true)
    .describe('Whether to enforce the user profile defaultBudget if configured.'),
});

export const PreviewOrderOutputSchema = z.object({
  confirmationId: z.string(),
  cartId: z.string(),
  cartVersion: z.number().int(),
  restaurantId: z.string(),
  restaurantName: z.string(),
  items: z.array(CartItemOutputSchema),
  subtotal: z.number().int(),
  deliveryFee: z.number().int().optional(),
  taxRatePercent: z.number().optional(),
  taxAmount: z.number().int().optional(),
  totalPayable: z.number().int().optional(),
  estimatedEtaMinutes: z.number().int(),
  deliveryCity: z.string(),
  deliveryAddress: z.string().nullable(),
  deliveryCoordinates: z.object({
    lat: z.number(),
    lng: z.number(),
    isCityCentreFallback: z.boolean(),
    coordinateSource: CoordinateSourceSchema.optional(),
    etaAccuracy: z
      .enum(['approximate_city_centre', 'custom_coordinates', 'geocoded_address'])
      .optional(),
  }),
  requiresHighValueApproval: z.boolean(),
  highValueThresholdInr: z.number().int(),
  highValueApproved: z.boolean(),
  expiresAt: z.string(),
  message: z.string(),
  allergenNotice: z.string(),
});

export const PlaceOrderInputSchema = z.object({
  confirmationId: z
    .string()
    .trim()
    .min(8)
    .describe('Server-generated confirmationId returned by preview_order.'),
});

export const OrderStatusEventSchema = z.object({
  seq: z.number().int().optional(),
  status: OrderStatusSchema,
  note: z.string(),
  timestamp: z.string(),
});

export const OrderOutputSchema = z.object({
  orderId: z.string(),
  status: OrderStatusSchema,
  restaurantId: z.string(),
  restaurantName: z.string(),
  items: z.array(CartItemOutputSchema),
  subtotal: z.number().int(),
  deliveryFee: z.number().int().optional(),
  taxRatePercent: z.number().optional(),
  taxAmount: z.number().int().optional(),
  totalPayable: z.number().int().optional(),
  estimatedEtaMinutes: z.number().int(),
  deliveryCity: z.string(),
  deliveryAddress: z.string().nullable(),
  history: z.array(OrderStatusEventSchema),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const TrackOrderInputSchema = z.object({
  orderId: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe('Order ID to track. If omitted, returns the user\'s most recent order.'),
});

export const TrackOrderOutputSchema = z.object({
  orders: z.array(OrderOutputSchema),
});

export const CancelOrderInputSchema = z.object({
  orderId: z.string().trim().min(1).describe('Order ID to cancel.'),
  reason: z.string().trim().max(240).optional(),
});

export const CancelOrderOutputSchema = z.object({
  order: OrderOutputSchema,
  cancelled: z.boolean(),
  message: z.string(),
});

export type RegisterRequest = z.infer<typeof RegisterRequestSchema>;
export type LoginRequest = z.infer<typeof LoginRequestSchema>;
export type ProfileUpdate = z.infer<typeof ProfileUpdateSchema>;
export type EvalTokenRequest = z.infer<typeof EvalTokenRequestSchema>;
export type SearchRestaurantsInput = z.infer<typeof SearchRestaurantsInputSchema>;
export type SearchRestaurantsOutput = z.infer<typeof SearchRestaurantsOutputSchema>;
export type GetMenuInput = z.infer<typeof GetMenuInputSchema>;
export type GetMenuOutput = z.infer<typeof GetMenuOutputSchema>;
export type AddToCartInput = z.infer<typeof AddToCartInputSchema>;
export type UpdateCartItemInput = z.infer<typeof UpdateCartItemInputSchema>;
export type CartOutput = z.infer<typeof CartOutputSchema>;
export type PreviewOrderInput = z.infer<typeof PreviewOrderInputSchema>;
export type PreviewOrderOutput = z.infer<typeof PreviewOrderOutputSchema>;
export type PlaceOrderInput = z.infer<typeof PlaceOrderInputSchema>;
export type OrderOutput = z.infer<typeof OrderOutputSchema>;
export type TrackOrderInput = z.infer<typeof TrackOrderInputSchema>;
export type TrackOrderOutput = z.infer<typeof TrackOrderOutputSchema>;
export type CancelOrderInput = z.infer<typeof CancelOrderInputSchema>;
export type CancelOrderOutput = z.infer<typeof CancelOrderOutputSchema>;

// ---------------------------------------------------------------------------
// G2: Preference Memory Schemas
// ---------------------------------------------------------------------------
export const PreferenceKindSchema = z.enum([
  'CUISINE',
  'RESTAURANT',
  'DISH',
  'AVOID_RESTAURANT',
  'AVOID_DISH',
  'SPICE_LEVEL',
  'BUDGET_RANGE',
  'COMBO',
  'TIME_PATTERN',
  'EXPLICIT_NOTE',
]);

export const UpsertExplicitPreferenceSchema = z.object({
  kind: PreferenceKindSchema,
  key: z.string().trim().min(1).max(120),
  label: z.string().trim().min(1).max(200),
  value: z.record(z.unknown()).default({}),
});

// ---------------------------------------------------------------------------
// Bonus 3: Group Ordering Schemas
// ---------------------------------------------------------------------------
export const CreateGroupOrderInputSchema = z.object({
  title: z.string().trim().min(1).max(120).default('Group Food Order'),
  restaurantId: RestaurantIdSchema.optional(),
  ttlMinutes: z.number().int().min(10).max(720).default(120),
  maxParticipants: z.number().int().min(2).max(20).default(20),
});

export const JoinGroupOrderInputSchema = z.object({
  invitationToken: z.string().trim().min(8).max(256),
  displayName: z.string().trim().min(1).max(60),
  diet: DietSchema.default('veg'),
  allergens: NormalizedAllergensSchema.default([]),
});

export const GroupAddItemInputSchema = z.object({
  dishId: DishIdSchema,
  quantity: z.number().int().min(1).max(25).default(1),
  isShared: z.boolean().default(false),
  sharedWithParticipantIds: z.array(z.string().min(1)).max(20).optional().default([]),
  idempotencyKey: z.string().trim().min(4).max(120).optional(),
});

export const GroupUpdateItemInputSchema = z.object({
  quantity: z.number().int().min(0).max(25),
  isShared: z.boolean().optional(),
  sharedWithParticipantIds: z.array(z.string().min(1)).max(20).optional(),
});

export const GroupModerateParticipantSchema = z.object({
  participantId: z.string().trim().min(1),
  action: z.enum(['REMOVE_PARTICIPANT', 'CLEAR_PARTICIPANT_ITEMS']),
});

// ---------------------------------------------------------------------------
// Request/Turn-Scoped Tightening Constraints (never relax user profile policy)
// ---------------------------------------------------------------------------
export const TurnConstraintsSchema = z.object({
  vegOnly: z.boolean().optional(),
  jainFriendly: z.boolean().optional(),
  excludedAllergens: NormalizedAllergensSchema.optional().default([]),
  excludedIngredients: z
    .array(z.string().trim().min(1).max(60))
    .max(20)
    .optional()
    .default([]),
  maxTotalBudgetInr: z.number().int().positive().max(100000).nullable().optional(),
  maxPerDishPriceInr: z.number().int().positive().max(100000).nullable().optional(),
  requestedQuantity: z.number().int().min(1).max(25).nullable().optional(),
  budgetOverrideInr: z.number().int().positive().max(100000).nullable().optional(),
});

export type TurnConstraints = z.infer<typeof TurnConstraintsSchema>;
export type UpsertExplicitPreferenceInput = z.infer<typeof UpsertExplicitPreferenceSchema>;
export type CreateGroupOrderInput = z.infer<typeof CreateGroupOrderInputSchema>;
export type JoinGroupOrderInput = z.infer<typeof JoinGroupOrderInputSchema>;
export type GroupAddItemInput = z.infer<typeof GroupAddItemInputSchema>;
export type GroupUpdateItemInput = z.infer<typeof GroupUpdateItemInputSchema>;
export type GroupModerateParticipantInput = z.infer<typeof GroupModerateParticipantSchema>;
