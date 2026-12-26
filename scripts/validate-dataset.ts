import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  DishDatasetSchema,
  IntentDatasetSchema,
  RestaurantDatasetSchema,
  parseOpenHours,
  normalizeAllergenList,
} from '../packages/shared/src/index.js';

export interface DatasetValidationIssue {
  file: string;
  index: number;
  id?: string;
  error: string;
}

export interface DatasetValidationReport {
  valid: boolean;
  restaurantsCount: number;
  dishesCount: number;
  intentsCount: number;
  cities: string[];
  allergens: string[];
  issues: DatasetValidationIssue[];
}

export function validateDatasetFiles(datasetDir = resolve(process.cwd(), 'twiggy_genie_v1')): DatasetValidationReport {
  const issues: DatasetValidationIssue[] = [];

  const restaurantsPath = resolve(datasetDir, 'restaurants.json');
  const dishesPath = resolve(datasetDir, 'dishes.json');
  const intentsPath = resolve(datasetDir, 'intents.json');

  const rawRestaurants = JSON.parse(readFileSync(restaurantsPath, 'utf-8')) as unknown[];
  const rawDishes = JSON.parse(readFileSync(dishesPath, 'utf-8')) as unknown[];
  const rawIntents = JSON.parse(readFileSync(intentsPath, 'utf-8')) as unknown[];

  const seenRestaurantIds = new Set<string>();
  const cities = new Set<string>();

  for (let i = 0; i < rawRestaurants.length; i += 1) {
    const raw = rawRestaurants[i] as Record<string, unknown> | undefined;
    const parsed = RestaurantDatasetSchema.safeParse(raw);
    if (!parsed.success) {
      issues.push({
        file: 'restaurants.json',
        index: i,
        id: typeof raw?.id === 'string' ? raw.id : undefined,
        error: parsed.error.issues.map((x) => `${x.path.join('.')}: ${x.message}`).join('; '),
      });
      continue;
    }

    if (seenRestaurantIds.has(parsed.data.id)) {
      issues.push({
        file: 'restaurants.json',
        index: i,
        id: parsed.data.id,
        error: `Duplicate restaurant ID "${parsed.data.id}"`,
      });
      continue;
    }

    if (!parseOpenHours(parsed.data.open_hours)) {
      issues.push({
        file: 'restaurants.json',
        index: i,
        id: parsed.data.id,
        error: `Invalid opening hours "${parsed.data.open_hours}"`,
      });
      continue;
    }

    seenRestaurantIds.add(parsed.data.id);
    cities.add(parsed.data.city);
  }

  const seenDishIds = new Set<string>();
  const allergens = new Set<string>();

  for (let i = 0; i < rawDishes.length; i += 1) {
    const raw = rawDishes[i] as Record<string, unknown> | undefined;
    const parsed = DishDatasetSchema.safeParse(raw);
    if (!parsed.success) {
      issues.push({
        file: 'dishes.json',
        index: i,
        id: typeof raw?.id === 'string' ? raw.id : undefined,
        error: parsed.error.issues.map((x) => `${x.path.join('.')}: ${x.message}`).join('; '),
      });
      continue;
    }

    if (seenDishIds.has(parsed.data.id)) {
      issues.push({
        file: 'dishes.json',
        index: i,
        id: parsed.data.id,
        error: `Duplicate dish ID "${parsed.data.id}"`,
      });
      continue;
    }

    if (!seenRestaurantIds.has(parsed.data.restaurant_id)) {
      issues.push({
        file: 'dishes.json',
        index: i,
        id: parsed.data.id,
        error: `Missing restaurant reference "${parsed.data.restaurant_id}"`,
      });
      continue;
    }

    const normalized = normalizeAllergenList(parsed.data.allergens);
    for (const a of normalized) {
      allergens.add(a);
    }

    seenDishIds.add(parsed.data.id);
  }

  const seenIntentIds = new Set<number>();
  for (let i = 0; i < rawIntents.length; i += 1) {
    const raw = rawIntents[i] as Record<string, unknown> | undefined;
    const parsed = IntentDatasetSchema.safeParse(raw);
    if (!parsed.success) {
      issues.push({
        file: 'intents.json',
        index: i,
        id: typeof raw?.id === 'number' ? String(raw.id) : undefined,
        error: parsed.error.issues.map((x) => `${x.path.join('.')}: ${x.message}`).join('; '),
      });
      continue;
    }

    if (seenIntentIds.has(parsed.data.id)) {
      issues.push({
        file: 'intents.json',
        index: i,
        id: String(parsed.data.id),
        error: `Duplicate intent ID ${parsed.data.id}`,
      });
      continue;
    }
    seenIntentIds.add(parsed.data.id);
  }

  return {
    valid: issues.length === 0,
    restaurantsCount: rawRestaurants.length,
    dishesCount: rawDishes.length,
    intentsCount: rawIntents.length,
    cities: Array.from(cities).sort(),
    allergens: Array.from(allergens).sort(),
    issues,
  };
}

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, '/')}` || process.argv[1]?.endsWith('validate-dataset.ts')) {
  const report = validateDatasetFiles();
  console.log(JSON.stringify(report, null, 2));
  if (!report.valid) {
    console.error(`Dataset validation failed with ${report.issues.length} issue(s).`);
    process.exit(1);
  }
}
