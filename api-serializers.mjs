import { getListingImageSources } from './uploads.mjs';

function referenceId(reference) {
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

export function serializeUser(user) {
  return {
    id: user._id,
    name: user.name ?? null,
    email: user.email,
    phone: user.phone ?? null,
    isActive: user.isActive === true,
  };
}

export function serializeListing(listing) {
  return {
    id: listing._id,
    title: listing.title,
    description: listing.description,
    price: listing.price,
    listingType: listing.listingType === 'wanted' ? 'wanted' : 'sale',
    createdAt: listing._createdDate ?? null,
    images: getListingImageSources(listing),
    categoryId: referenceId(listing.categoryId),
    cityId: referenceId(listing.cityId),
    areaId: referenceId(listing.areaId),
    contactNumber: listing.contactNumber,
    status: listing.status,
  };
}

export function serializeCategory(category) {
  return {
    id: category._id,
    name: category.name,
    slug: category.slug,
    icon: category.icon ?? null,
  };
}

export function serializeCity(city) {
  return {
    id: city._id,
    name: city.name,
    slug: city.slug,
  };
}

export function serializeArea(area) {
  return {
    id: area._id,
    name: area.name,
    cityId: referenceId(area.cityId),
  };
}
