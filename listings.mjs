import { createWixAdminClient } from './wix-admin.mjs';
import { validateUserSession } from './user-sessions.mjs';
import {
  assertOwnedImages,
  getListingImageSources,
  MAX_IMAGE_COUNT,
} from './uploads.mjs';
import { isCloudinaryImageUrl } from './cloudinary-client.mjs';

const LISTINGS_COLLECTION = 'Listings';
const IMAGE_REFERENCE_PATTERN = /^wix:image:\/\/v1\/[^/\s?#]+\/[^?#\s]+(?:#[^\s]*)?$/;
const WIX_IMAGE_URL_PATTERN = /^https:\/\/static\.wixstatic\.com\/media\/[^\s]+$/i;
const EDITABLE_FIELDS = new Set([
  'title',
  'description',
  'price',
  'listingType',
  'images',
  'categoryId',
  'cityId',
  'areaId',
  'contactNumber',
]);

function requireText(value, field) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${field} is required.`);
  }

  return value.trim();
}

function normalizeListingType(value) {
  if (value === undefined) {
    return 'sale';
  }
  if (value !== 'sale' && value !== 'wanted') {
    throw new Error('listingType must be either "sale" or "wanted".');
  }
  return value;
}

function applyListingTypeFilter(query, listingType, client) {
  if (listingType === undefined) {
    return query;
  }
  const normalized = normalizeListingType(listingType);
  if (normalized === 'wanted') {
    return query.eq('listingType', 'wanted');
  }

  const saleOrLegacyQuery = client.items
    .query(LISTINGS_COLLECTION)
    .eq('listingType', 'sale')
    .or(client.items.query(LISTINGS_COLLECTION).isEmpty('listingType'));
  return query.and(saleOrLegacyQuery);
}

function applyListingSearchFilter(query, search, client) {
  if (search === undefined || search.trim() === '') {
    return query;
  }
  const searchTerm = search.trim();
  const titleQuery = client.items.query(LISTINGS_COLLECTION).contains('title', searchTerm);
  const descriptionQuery = client.items
    .query(LISTINGS_COLLECTION)
    .contains('description', searchTerm);
  return query.and(titleQuery.or(descriptionQuery));
}

function getReferenceId(reference) {
  if (typeof reference === 'string') {
    return reference;
  }
  if (reference && typeof reference === 'object') {
    if (typeof reference._id === 'string') {
      return reference._id;
    }
    if (typeof reference.id === 'string') {
      return reference.id;
    }
  }
  return null;
}

async function requireActiveItem(client, collection, id, label) {
  const item = await client.items.get(collection, id);
  if (!item) {
    throw new Error(`The selected ${label} does not exist.`);
  }
  if (item.isActive !== true) {
    throw new Error(`The selected ${label} is inactive.`);
  }
  return item;
}

function normalizeImages(images) {
  if (images === undefined) {
    return [];
  }
  if (!Array.isArray(images)) {
    throw new Error('images must be an array of Wix Media Manager image references.');
  }
  if (images.length > MAX_IMAGE_COUNT) {
    throw new Error(`images must contain no more than ${MAX_IMAGE_COUNT} image references.`);
  }

  return images.map((image, index) => {
    const source = typeof image === 'string'
      ? image
      : image && typeof image === 'object' && !Array.isArray(image)
        ? image.src
        : null;

    if (
      typeof source !== 'string'
      || (
        !IMAGE_REFERENCE_PATTERN.test(source)
        && !WIX_IMAGE_URL_PATTERN.test(source)
        && !isCloudinaryImageUrl(source)
      )
    ) {
      throw new Error(`images[${index}] must be a Wix or Cloudinary image URL.`);
    }

    return source;
  });
}

function assertEditableFields(listing) {
  if (!listing || typeof listing !== 'object' || Array.isArray(listing)) {
    throw new Error('Listing data must be an object.');
  }

  for (const field of Object.keys(listing)) {
    if (!EDITABLE_FIELDS.has(field)) {
      throw new Error(`The listing field "${field}" cannot be set here.`);
    }
  }
}

function normalizeListingFields(listing) {
  const normalized = {
    title: requireText(listing.title, 'title'),
    description: requireText(listing.description, 'description'),
    contactNumber: requireText(listing.contactNumber, 'contactNumber'),
    categoryId: requireText(listing.categoryId, 'categoryId'),
    cityId: requireText(listing.cityId, 'cityId'),
    areaId: requireText(listing.areaId, 'areaId'),
  };

  if (typeof listing.price !== 'number' || !Number.isFinite(listing.price) || listing.price < 0) {
    throw new Error('price must be a finite number greater than or equal to zero.');
  }
  normalized.price = listing.price;
  normalized.listingType = normalizeListingType(listing.listingType);
  const imageSources = normalizeImages(listing.images);
  normalized.images = imageSources
    .filter((source) => !isCloudinaryImageUrl(source))
    .map((source) => ({ src: source }));
  normalized.imageUrls = JSON.stringify(imageSources);
  normalized.imageSources = imageSources;

  return normalized;
}

async function validateLocationAndCategory(client, listing) {
  await requireActiveItem(client, 'Categories', listing.categoryId, 'category');
  await requireActiveItem(client, 'Cities', listing.cityId, 'city');
  const area = await requireActiveItem(client, 'Areas', listing.areaId, 'area');

  if (getReferenceId(area.cityId) !== listing.cityId) {
    throw new Error('The selected area does not belong to the selected city.');
  }
}

async function requireSession(sessionToken, client) {
  const session = await validateUserSession(sessionToken, { client });
  if (!session) {
    throw new Error('A valid active-user session is required.');
  }
  return session;
}

function requireListingId(listingId) {
  return requireText(listingId, 'listingId');
}

function editableValuesFrom(item) {
  return {
    title: item.title,
    description: item.description,
    price: item.price,
    images: getListingImageSources(item),
    categoryId: getReferenceId(item.categoryId),
    cityId: getReferenceId(item.cityId),
    areaId: getReferenceId(item.areaId),
    contactNumber: item.contactNumber,
    listingType: item.listingType ?? 'sale',
  };
}

async function requireOwnedListing(client, listingId, userId) {
  const listing = await client.items.get(LISTINGS_COLLECTION, listingId);
  if (!listing) {
    throw new Error('Listing not found.');
  }
  if (getReferenceId(listing.userId) !== userId) {
    throw new Error('Only the listing owner can modify or delete it.');
  }
  return listing;
}

export async function createListing({
  sessionToken,
  listing,
  client = createWixAdminClient(),
} = {}) {
  const session = await requireSession(sessionToken, client);
  assertEditableFields(listing);
  const normalized = normalizeListingFields(listing);
  await validateLocationAndCategory(client, normalized);
  const { imageSources, ...fields } = normalized;
  await assertOwnedImages(client, session.userId, imageSources);

  return client.items.insert(LISTINGS_COLLECTION, {
    ...fields,
    userId: session.userId,
    status: 'pending',
  });
}

export async function getListingById({ listingId, client = createWixAdminClient() } = {}) {
  return client.items.get(LISTINGS_COLLECTION, requireListingId(listingId));
}

export async function listListings({
  categoryId,
  areaId,
  listingType,
  client = createWixAdminClient(),
} = {}) {
  let query = client.items.query(LISTINGS_COLLECTION);

  if (categoryId !== undefined) {
    query = query.eq('categoryId', requireText(categoryId, 'categoryId'));
  }
  if (areaId !== undefined) {
    query = query.eq('areaId', requireText(areaId, 'areaId'));
  }
  query = applyListingTypeFilter(query, listingType, client);

  const result = await query.find({ consistentRead: true });
  return result.items ?? [];
}

export async function listListingsPage({
  categoryId,
  areaId,
  listingType,
  search,
  limit,
  offset,
  client = createWixAdminClient(),
} = {}) {
  validateListingsPagination(limit, offset);

  let query = client.items.query(LISTINGS_COLLECTION).eq('status', 'approved');
  if (categoryId !== undefined) {
    query = query.eq('categoryId', requireText(categoryId, 'categoryId'));
  }
  if (areaId !== undefined) {
    query = query.eq('areaId', requireText(areaId, 'areaId'));
  }
  query = applyListingTypeFilter(query, listingType, client);
  query = applyListingSearchFilter(query, search, client);

  const result = await query
    .descending('_createdDate')
    .limit(limit)
    .skip(offset)
    .find({ consistentRead: true });

  return {
    items: result.items ?? [],
    hasNext: result.hasNext(),
  };
}

export async function listUserListingsPage({
  userId,
  limit,
  offset,
  client = createWixAdminClient(),
} = {}) {
  validateListingsPagination(limit, offset);

  const result = await client.items
    .query(LISTINGS_COLLECTION)
    .eq('userId', requireText(userId, 'userId'))
    .descending('_createdDate')
    .limit(limit)
    .skip(offset)
    .find({ consistentRead: true });

  return {
    items: result.items ?? [],
    hasNext: result.hasNext(),
  };
}

function validateListingsPagination(limit, offset) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
    throw new Error('limit must be an integer between 1 and 50.');
  }
  if (!Number.isInteger(offset) || offset < 0 || offset > 100000) {
    throw new Error('offset must be an integer between 0 and 100000.');
  }
}

export async function updateListing({
  sessionToken,
  listingId,
  updates,
  client = createWixAdminClient(),
} = {}) {
  const id = requireListingId(listingId);
  const session = await requireSession(sessionToken, client);
  assertEditableFields(updates);

  if (Object.keys(updates).length === 0) {
    throw new Error('At least one editable listing field is required.');
  }

  const existing = await requireOwnedListing(client, id, session.userId);
  const normalized = normalizeListingFields({
    ...editableValuesFrom(existing),
    ...updates,
  });
  await validateLocationAndCategory(client, normalized);
  const { imageSources, ...fields } = normalized;
  await assertOwnedImages(
    client,
    session.userId,
    imageSources,
    getListingImageSources(existing),
  );

  return client.items.update(LISTINGS_COLLECTION, {
    _id: existing._id,
    ...fields,
    userId: session.userId,
    status: existing.status ?? 'pending',
  });
}

export async function deleteListing({
  sessionToken,
  listingId,
  client = createWixAdminClient(),
} = {}) {
  const id = requireListingId(listingId);
  const session = await requireSession(sessionToken, client);
  const listing = await requireOwnedListing(client, id, session.userId);

  return client.items.remove(LISTINGS_COLLECTION, listing._id);
}
