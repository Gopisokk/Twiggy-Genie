import { KNOWN_ALLERGENS } from './constants.js';

const ALLERGEN_ALIASES: Record<string, string> = {
  dairy: 'dairy',
  milk: 'dairy',
  lactose: 'dairy',
  casein: 'dairy',
  butter: 'dairy',
  cheese: 'dairy',
  paneer: 'dairy',
  ghee: 'dairy',
  gluten: 'gluten',
  wheat: 'gluten',
  barley: 'gluten',
  rye: 'gluten',
  soy: 'soy',
  soya: 'soy',
  soybean: 'soy',
  soybeans: 'soy',
  peanut: 'peanut',
  peanuts: 'peanut',
  groundnut: 'peanut',
  groundnuts: 'peanut',
  tree_nut: 'tree_nut',
  treenut: 'tree_nut',
  treenuts: 'tree_nut',
  tree_nuts: 'tree_nut',
  nut: 'tree_nut',
  nuts: 'tree_nut',
  almond: 'tree_nut',
  almonds: 'tree_nut',
  cashew: 'tree_nut',
  cashews: 'tree_nut',
  walnut: 'tree_nut',
  walnuts: 'tree_nut',
  pistachio: 'tree_nut',
  pistachios: 'tree_nut',
  egg: 'egg',
  eggs: 'egg',
  shellfish: 'shellfish',
  shell_fish: 'shellfish',
  prawn: 'shellfish',
  prawns: 'shellfish',
  shrimp: 'shellfish',
  crab: 'shellfish',
  lobster: 'shellfish',
  crustacean: 'shellfish',
  crustaceans: 'shellfish',
};

const KNOWN_SET: ReadonlySet<string> = new Set(KNOWN_ALLERGENS);

/**
 * Normalizes an allergen string (case, whitespace, punctuation, common aliases).
 * Unknown allergen tokens are preserved in snake_case so restrictions on
 * unrecognized allergens are never silently dropped.
 */
export function normalizeAllergen(raw: string): string {
  const token = raw
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_')
    .replace(/[^a-z0-9_]/g, '')
    .replace(/^_+|_+$/g, '');

  if (!token) {
    return '';
  }

  return ALLERGEN_ALIASES[token] ?? token;
}

export function normalizeAllergenList(rawList: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of rawList) {
    const normalized = normalizeAllergen(item);
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized);
      result.push(normalized);
    }
  }
  return result;
}

export function isKnownAllergen(normalized: string): boolean {
  return KNOWN_SET.has(normalized);
}
