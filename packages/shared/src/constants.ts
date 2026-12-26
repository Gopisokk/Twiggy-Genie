export const SUPPORTED_DIETS = ['veg', 'jain', 'eggetarian', 'nonveg'] as const;
export type DietType = (typeof SUPPORTED_DIETS)[number];

export const VEG_TYPES = ['veg', 'egg', 'nonveg'] as const;
export type VegType = (typeof VEG_TYPES)[number];

export const SUPPORTED_CITIES = [
  'Bengaluru',
  'Mumbai',
  'Delhi',
  'Hyderabad',
  'Pune',
  'Chennai',
] as const;
export type SupportedCity = (typeof SUPPORTED_CITIES)[number];

export const KNOWN_ALLERGENS = [
  'dairy',
  'gluten',
  'soy',
  'peanut',
  'tree_nut',
  'egg',
  'shellfish',
] as const;
export type KnownAllergen = (typeof KNOWN_ALLERGENS)[number];

export interface Coordinates {
  lat: number;
  lng: number;
}

/**
 * Documented city-centre fallback coordinates used ONLY when a user profile
 * (for example, created via POST /api/eval/token) has no street address.
 * A street address string is never invented for such users.
 */
export const CITY_CENTRES: Record<SupportedCity, Coordinates> = {
  Bengaluru: { lat: 12.9716, lng: 77.5946 },
  Mumbai: { lat: 19.076, lng: 72.8777 },
  Delhi: { lat: 28.6139, lng: 77.209 },
  Hyderabad: { lat: 17.385, lng: 78.4867 },
  Pune: { lat: 18.5204, lng: 73.8567 },
  Chennai: { lat: 13.0827, lng: 80.2707 },
};

export const HIGH_VALUE_THRESHOLD_INR = 2000;
export const DEFAULT_DELIVERY_SPEED_KMH = 24;
export const DEFAULT_DISPATCH_OVERHEAD_MINUTES = 4;
export const DEFAULT_CONFIRMATION_TTL_SECONDS = 300;
export const DEFAULT_AUTH_TOKEN_TTL_HOURS = 72;

export const ORDER_STATUSES = [
  'PLACED',
  'ACCEPTED',
  'PREPARING',
  'OUT_FOR_DELIVERY',
  'DELIVERED',
  'CANCELLED',
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const TERMINAL_ORDER_STATUSES: ReadonlySet<OrderStatus> = new Set([
  'DELIVERED',
  'CANCELLED',
]);

export const CANCELLABLE_ORDER_STATUSES: ReadonlySet<OrderStatus> = new Set([
  'PLACED',
  'ACCEPTED',
]);

export const ORDER_LIFECYCLE_NEXT: Partial<Record<OrderStatus, OrderStatus>> = {
  PLACED: 'ACCEPTED',
  ACCEPTED: 'PREPARING',
  PREPARING: 'OUT_FOR_DELIVERY',
  OUT_FOR_DELIVERY: 'DELIVERED',
};

export const AGENT_STATES = [
  'IDLE',
  'UNDERSTANDING_REQUEST',
  'CLARIFYING',
  'SEARCHING',
  'SELECTING',
  'CART_EDITING',
  'PREVIEW_READY',
  'AWAITING_CONFIRMATION',
  'AWAITING_HIGH_VALUE_APPROVAL',
  'ORDER_PLACED',
  'TRACKING',
  'ERROR',
] as const;
export type AgentState = (typeof AGENT_STATES)[number];

export const SUPPORTED_LANGUAGES = [
  'auto',
  'english',
  'hindi',
  'hinglish',
] as const;
export type PreferredLanguage = (typeof SUPPORTED_LANGUAGES)[number];

export const DETECTED_LANGUAGES = ['english', 'hindi', 'hinglish'] as const;
export type DetectedLanguage = (typeof DETECTED_LANGUAGES)[number];

export const MEAL_SLOTS = [
  'morning',
  'afternoon',
  'evening',
  'night',
  'late_night',
] as const;
export type MealSlot = (typeof MEAL_SLOTS)[number];

export const COORDINATE_SOURCES = [
  'CITY_CENTRE_FALLBACK',
  'USER_PROVIDED',
  'GEOCODED',
] as const;
export type CoordinateSource = (typeof COORDINATE_SOURCES)[number];

export const GROUP_ORDER_STATUSES = [
  'OPEN',
  'LOCKED',
  'CHECKOUT_READY',
  'PLACED',
  'CANCELLED',
  'EXPIRED',
] as const;
export type GroupOrderStatus = (typeof GROUP_ORDER_STATUSES)[number];

export const DEFAULT_GROUP_ORDER_TTL_MINUTES = 120;
export const MAX_GROUP_PARTICIPANTS = 20;
export const MAX_GROUP_ITEM_QTY = 25;

export function normalizeCityName(input: string): SupportedCity | null {
  const cleaned = input.trim().toLowerCase();
  const aliases: Record<string, SupportedCity> = {
    bengaluru: 'Bengaluru',
    bangalore: 'Bengaluru',
    mumbai: 'Mumbai',
    bombay: 'Mumbai',
    delhi: 'Delhi',
    'new delhi': 'Delhi',
    hyderabad: 'Hyderabad',
    pune: 'Pune',
    chennai: 'Chennai',
    madras: 'Chennai',
  };
  return aliases[cleaned] ?? null;
}

export function getCityCentre(city: string): Coordinates | null {
  const normalized = normalizeCityName(city);
  return normalized ? CITY_CENTRES[normalized] : null;
}
