import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createWixAdminClient } from './wix-admin.mjs';

export const CATEGORIES = [
  { name: 'Bikes', slug: 'bikes', isActive: true },
  { name: 'Mobiles', slug: 'mobiles', isActive: true },
  { name: 'Property', slug: 'property', isActive: true },
  { name: 'Livestock', slug: 'livestock', isActive: true },
  { name: 'Boats', slug: 'boats', isActive: true },
];

export const CITIES = [
  { name: 'Ormara', slug: 'ormara', isActive: true },
];

export const AREAS = [
  { name: 'Ormara City', citySlug: 'ormara', isActive: true },
];

function getReferenceId(reference) {
  if (typeof reference === 'string') {
    return reference;
  }
  if (reference && typeof reference === 'object') {
    return reference._id ?? reference.id ?? null;
  }
  return null;
}

async function findCityBySlug(client, slug) {
  const result = await client.items
    .query('Cities')
    .eq('slug', slug)
    .limit(1)
    .find({ consistentRead: true });

  return result.items?.[0] ?? null;
}

async function findAreaByNameAndCity(client, name, cityId) {
  const result = await client.items
    .query('Areas')
    .eq('name', name)
    .limit(1000)
    .find({ consistentRead: true });

  return (result.items ?? []).find((area) => getReferenceId(area.cityId) === cityId) ?? null;
}

export async function seedData({ client, apply = false } = {}) {
  const wixClient = client ?? createWixAdminClient();

  for (const category of CATEGORIES) {
    const result = await wixClient.items
      .query('Categories')
      .eq('slug', category.slug)
      .limit(1)
      .find({ consistentRead: true });

    if (result.items.length > 0) {
      console.log(`SKIP ${category.name}: slug "${category.slug}" already exists.`);
      continue;
    }

    if (!apply) {
      console.log(`DRY RUN ${category.name}: would insert slug "${category.slug}".`);
      continue;
    }

    await wixClient.items.insert('Categories', category);
    console.log(`INSERTED ${category.name} (${category.slug}).`);
  }

  for (const cityData of CITIES) {
    let city = await findCityBySlug(wixClient, cityData.slug);

    if (city) {
      if (typeof city._id !== 'string' || city._id.length === 0) {
        throw new Error(`Wix did not return an ID for the existing ${cityData.name} city.`);
      }
      console.log(`SKIP ${cityData.name}: slug "${cityData.slug}" already exists.`);
    } else if (apply) {
      city = await wixClient.items.insert('Cities', cityData);
      if (typeof city?._id !== 'string' || city._id.length === 0) {
        throw new Error(`Wix did not return an ID after creating ${cityData.name}.`);
      }
      console.log(`INSERTED ${cityData.name} (${cityData.slug}).`);
    } else {
      console.log(`DRY RUN ${cityData.name}: would insert slug "${cityData.slug}".`);
    }

    for (const areaData of AREAS.filter((area) => area.citySlug === cityData.slug)) {
      const area = city
        ? await findAreaByNameAndCity(wixClient, areaData.name, city._id)
        : null;

      if (area) {
        console.log(`SKIP ${areaData.name}: already exists in ${cityData.name}.`);
        continue;
      }

      if (!apply) {
        console.log(`DRY RUN ${areaData.name}: would insert in ${cityData.name}.`);
        continue;
      }

      if (!city?._id) {
        throw new Error(`Cannot create ${areaData.name} without the ${cityData.name} city ID.`);
      }

      const { citySlug, ...areaFields } = areaData;
      await wixClient.items.insert('Areas', {
        ...areaFields,
        cityId: city._id,
      });
      console.log(`INSERTED ${areaData.name} in ${cityData.name}.`);
    }
  }

  if (!apply) {
    console.log('Dry run complete. Pass --apply to insert missing categories and location data.');
  } else {
    console.log('Data seeding complete.');
  }
}

function getMode(args) {
  if (args.some((arg) => arg !== '--apply' && arg !== '--dry-run')) {
    throw new Error('Usage: node seed-data.mjs [--dry-run | --apply]');
  }

  if (args.includes('--apply') && args.includes('--dry-run')) {
    throw new Error('Choose either --dry-run or --apply, not both.');
  }

  return args.includes('--apply');
}

async function main() {
  await seedData({ apply: getMode(process.argv.slice(2)) });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    const message = error instanceof Error
      ? error.message
      : 'Unexpected error; details omitted.';
    console.error(`Data seeding failed: ${message}`);
    process.exitCode = 1;
  });
}
