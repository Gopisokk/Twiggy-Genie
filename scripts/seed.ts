import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import 'dotenv/config';
import { prisma } from '@twiggy/database';
import {
  DishDatasetSchema,
  RestaurantDatasetSchema,
  normalizeAllergenList,
} from '@twiggy/shared';
import { validateDatasetFiles } from './validate-dataset.js';

async function main() {
  const datasetDir = resolve(process.cwd(), 'twiggy_genie_v1');
  console.log(`Validating dataset in ${datasetDir}...`);
  const report = validateDatasetFiles(datasetDir);

  if (!report.valid) {
    console.error('Dataset validation failed. Reporting problematic records:');
    for (const issue of report.issues) {
      console.error(`  [${issue.file} #${issue.index} id=${issue.id ?? 'unknown'}] ${issue.error}`);
    }
    process.exit(1);
  }

  console.log(
    `Validation passed: ${report.restaurantsCount} restaurants, ${report.dishesCount} dishes, ${report.intentsCount} intents across cities [${report.cities.join(', ')}].`,
  );

  const [existingRestaurantCount, existingDishCount] = await Promise.all([
    prisma.restaurant.count(),
    prisma.dish.count(),
  ]);

  if (
    existingRestaurantCount === report.restaurantsCount &&
    existingDishCount === report.dishesCount
  ) {
    console.log(
      `Catalogue already seeded: ${existingRestaurantCount} restaurants and ${existingDishCount} dishes. Skipping idempotent seed.`,
    );
    return;
  }

  const rawRestaurants = JSON.parse(
    readFileSync(resolve(datasetDir, 'restaurants.json'), 'utf-8'),
  ) as unknown[];
  const rawDishes = JSON.parse(
    readFileSync(resolve(datasetDir, 'dishes.json'), 'utf-8'),
  ) as unknown[];

  const restaurants = rawRestaurants.map((r) => RestaurantDatasetSchema.parse(r));
  const dishes = rawDishes.map((d) => DishDatasetSchema.parse(d));

  console.log('Seeding restaurants deterministically (idempotent upsert)...');
  const restaurantIdMap = new Map<string, string>();

  for (const r of restaurants) {
    const saved = await prisma.restaurant.upsert({
      where: { originalId: r.id },
      update: {
        name: r.name,
        city: r.city,
        cuisine: r.cuisine,
        description: r.description,
        latitude: r.lat,
        longitude: r.lng,
        rating: r.rating,
        openingHours: r.open_hours,
        isOpen: r.is_open,
        priceBand: r.price_band,
      },
      create: {
        originalId: r.id,
        name: r.name,
        city: r.city,
        cuisine: r.cuisine,
        description: r.description,
        latitude: r.lat,
        longitude: r.lng,
        rating: r.rating,
        openingHours: r.open_hours,
        isOpen: r.is_open,
        priceBand: r.price_band,
      },
    });
    restaurantIdMap.set(r.id, saved.id);
  }

  console.log('Seeding 3,000 dishes deterministically (idempotent upsert)...');
  const chunkSize = 100;
  for (let i = 0; i < dishes.length; i += chunkSize) {
    const batch = dishes.slice(i, i + chunkSize);
    await prisma.$transaction(
      batch.map((d) => {
        const dbRestaurantId = restaurantIdMap.get(d.restaurant_id);
        if (!dbRestaurantId) {
          throw new Error(`Missing restaurant reference ${d.restaurant_id} for dish ${d.id}`);
        }
        return prisma.dish.upsert({
          where: { originalId: d.id },
          update: {
            restaurantId: dbRestaurantId,
            name: d.name,
            vegType: d.veg_type,
            jainFriendly: d.jain_friendly,
            spiceLevel: d.spice_level,
            allergens: normalizeAllergenList(d.allergens),
            price: d.price,
            prepMinutes: d.prep_minutes,
            rating: d.rating,
          },
          create: {
            originalId: d.id,
            restaurantId: dbRestaurantId,
            name: d.name,
            vegType: d.veg_type,
            jainFriendly: d.jain_friendly,
            spiceLevel: d.spice_level,
            allergens: normalizeAllergenList(d.allergens),
            price: d.price,
            prepMinutes: d.prep_minutes,
            rating: d.rating,
          },
        });
      }),
    );
  }

  const finalRestaurantCount = await prisma.restaurant.count();
  const finalDishCount = await prisma.dish.count();

  console.log(
    `Seed complete! Database now holds ${finalRestaurantCount} restaurants and ${finalDishCount} dishes.`,
  );
}

main()
  .catch((err) => {
    console.error('Seed failed:', err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
