import { getListingImageSources, getMediaFileId, UNATTACHED_UPLOAD_RETENTION_MS } from './uploads.mjs';
import {
  deleteCloudinaryImage,
  getCloudinaryPublicId,
  isCloudinaryImageUrl,
} from './cloudinary-client.mjs';

const DEFAULT_CLEANUP_BATCH_SIZE = 100;
const SWEEP_BATCH_SIZE = 1000;
const CLEANUP_MAX_BATCHES = 10;
const CLEANUP_UPLOAD_BATCH_SIZE = 100;
const CLEANUP_UPLOAD_MAX_BATCHES = 10;

export async function removeExpiredItems(
  client,
  collection,
  now = Date.now(),
  limit = DEFAULT_CLEANUP_BATCH_SIZE,
) {
  const result = await client.items
    .query(collection)
    .lt('expiresAt', new Date(now))
    .limit(limit)
    .find({ consistentRead: true });

  const ids = (result.items ?? []).map((item) => {
    if (typeof item._id !== 'string') {
      throw new Error(`An expired ${collection} item is missing its Wix item ID.`);
    }
    return item._id;
  });

  if (ids.length === 0) {
    return 0;
  }

  const resultAfterRemoval = await client.items.bulkRemove(collection, ids);
  if (resultAfterRemoval.errors.length > 0) {
    throw new Error(`Wix could not remove all expired ${collection} items.`);
  }
  return resultAfterRemoval.removed;
}

async function removeAllExpiredItems(client, collection, now) {
  let removed = 0;
  for (let batch = 0; batch < CLEANUP_MAX_BATCHES; batch += 1) {
    const count = await removeExpiredItems(client, collection, now, SWEEP_BATCH_SIZE);
    removed += count;
    if (count < SWEEP_BATCH_SIZE) {
      break;
    }
  }
  return removed;
}

async function findImageReferencesInListings(client) {
  const wixFileIds = new Set();
  const cloudinaryUrls = new Set();
  let page = await client.items
    .query('Listings')
    .fields('images', 'imageUrls')
    .limit(1000)
    .find({ consistentRead: true });
  let pagesRead = 0;

  while (true) {
    for (const listing of page.items ?? []) {
      for (const source of getListingImageSources(listing)) {
        const fileId = getMediaFileId(source);
        if (fileId) {
          wixFileIds.add(fileId);
        } else if (isCloudinaryImageUrl(source)) {
          cloudinaryUrls.add(source);
        }
      }
    }

    if (!page.hasNext()) {
      return { wixFileIds, cloudinaryUrls };
    }
    if (pagesRead >= 99) {
      throw new Error('Media cleanup exceeded its listing scan limit; no images were deleted.');
    }
    page = await page.next();
    pagesRead += 1;
  }
}

async function findUploadedFile(client, fileName) {
  const result = await client.files.searchFiles({
    search: fileName,
    mediaTypes: ['IMAGE'],
    private: false,
    rootFolder: 'MEDIA_ROOT',
  });
  return (result.files ?? []).find((file) => file.displayName === fileName) ?? null;
}

async function cleanupExpiredUploads(client, now, deleteCloudinary = deleteCloudinaryImage) {
  let removedRecords = 0;
  let deletedFiles = 0;
  let retainedFiles = 0;
  let referencedFileIds;

  for (let batch = 0; batch < CLEANUP_UPLOAD_MAX_BATCHES; batch += 1) {
    const result = await client.items
      .query('UserUploads')
      .lt('expiresAt', new Date(now))
      .limit(CLEANUP_UPLOAD_BATCH_SIZE)
      .find({ consistentRead: true });
    const uploads = result.items ?? [];
    if (uploads.length === 0) {
      break;
    }

    if (!referencedFileIds) {
      referencedFileIds = await findImageReferencesInListings(client);
    }

    const resolvedUploads = [];
    for (let index = 0; index < uploads.length; index += 10) {
      const batchUploads = uploads.slice(index, index + 10);
      const resolvedBatch = await Promise.all(batchUploads.map(async (upload) => {
        if (typeof upload._id !== 'string') {
          throw new Error('An expired UserUploads item is missing its Wix item ID.');
        }
        let fileId = upload.fileId;
        if (
          typeof fileId !== 'string'
          && !getCloudinaryPublicId(fileId)
          && typeof upload.fileName === 'string'
        ) {
          const file = await findUploadedFile(client, upload.fileName);
          fileId = file?._id;
        }
        return { upload, fileId };
      }));
      resolvedUploads.push(...resolvedBatch);
    }

    const isReferenced = ({ upload, fileId }) => {
      const publicId = getCloudinaryPublicId(fileId);
      if (publicId) {
        return referencedFileIds.cloudinaryUrls.has(upload.fileUrl);
      }
      return typeof fileId === 'string' && referencedFileIds.wixFileIds.has(fileId);
    };
    const referenced = resolvedUploads.filter(isReferenced);
    const removable = resolvedUploads.filter((entry) => !isReferenced(entry));

    const retained = await Promise.all(referenced.map(async ({ upload, fileId }) => {
      const updated = await client.items.update('UserUploads', {
        _id: upload._id,
        userId: upload.userId,
        fileName: upload.fileName,
        fileId,
        fileUrl: upload.fileUrl,
        mimeType: upload.mimeType,
        sizeInBytes: upload.sizeInBytes,
        status: 'ready',
        quotaExpiresAt: upload.quotaExpiresAt,
        expiresAt: new Date(now + UNATTACHED_UPLOAD_RETENTION_MS),
      });
      if (!updated) {
        throw new Error('Wix could not extend retention for a referenced upload.');
      }
    }));
    retainedFiles += retained.length;

    const cloudinaryIdsToDelete = removable
      .map(({ fileId }) => getCloudinaryPublicId(fileId))
      .filter((publicId) => typeof publicId === 'string');
    for (const publicId of cloudinaryIdsToDelete) {
      await deleteCloudinary(publicId);
      deletedFiles += 1;
    }

    const fileIdsToDelete = removable
      .map(({ fileId }) => fileId)
      .filter((fileId) => typeof fileId === 'string' && !getCloudinaryPublicId(fileId));
    for (let index = 0; index < fileIdsToDelete.length; index += 100) {
      const fileBatch = fileIdsToDelete.slice(index, index + 100);
      await client.files.bulkDeleteFiles(fileBatch, { permanent: true });
      deletedFiles += fileBatch.length;
    }

    const recordIdsToRemove = removable.map(({ upload }) => upload._id);
    if (recordIdsToRemove.length > 0) {
      const removal = await client.items.bulkRemove('UserUploads', recordIdsToRemove);
      if (removal.errors.length > 0) {
        throw new Error('Wix could not remove all expired upload records.');
      }
      removedRecords += removal.removed;
    }
  }

  const remaining = await client.items
    .query('UserUploads')
    .lt('expiresAt', new Date(now))
    .limit(1)
    .find({ consistentRead: true });

  return {
    removedRecords,
    deletedFiles,
    retainedFiles,
    moreUploadsPending: (remaining.items ?? []).length > 0,
  };
}

export async function cleanupExpiredData(
  client,
  now = Date.now(),
  { deleteCloudinary = deleteCloudinaryImage } = {},
) {
  const sessions = await removeAllExpiredItems(client, 'Sessions', now);
  const rateLimits = await removeAllExpiredItems(client, 'AuthRateLimits', now);
  const uploads = await cleanupExpiredUploads(client, now, deleteCloudinary);

  return {
    expiredSessionsRemoved: sessions,
    expiredRateLimitsRemoved: rateLimits,
    uploadRecordsRemoved: uploads.removedRecords,
    abandonedFilesDeleted: uploads.deletedFiles,
    referencedFilesRetained: uploads.retainedFiles,
    moreExpiredUploadsPending: uploads.moreUploadsPending,
  };
}
