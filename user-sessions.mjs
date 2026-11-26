import { createHash, randomBytes } from 'node:crypto';
import { createWixAdminClient } from './wix-admin.mjs';
import { removeExpiredItems } from './data-maintenance.mjs';

const USERS_COLLECTION = 'Users';
const SESSIONS_COLLECTION = 'Sessions';
const SESSION_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;
const SESSION_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

function hashSessionToken(token) {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

function getTokenHash(token) {
  if (typeof token !== 'string' || !SESSION_TOKEN_PATTERN.test(token)) {
    return null;
  }

  return hashSessionToken(token);
}

async function findSessionByHash(client, tokenHash) {
  const result = await client.items
    .query(SESSIONS_COLLECTION)
    .eq('tokenHash', tokenHash)
    .limit(1)
    .find({ consistentRead: true });

  return result.items?.[0] ?? null;
}

async function findUserById(client, userId) {
  const result = await client.items
    .query(USERS_COLLECTION)
    .eq('_id', userId)
    .limit(1)
    .find({ consistentRead: true });

  return result.items?.[0] ?? null;
}

async function removeSession(client, session) {
  if (typeof session._id !== 'string') {
    throw new Error('The Sessions item is missing its Wix item ID.');
  }

  await client.items.remove(SESSIONS_COLLECTION, session._id);
}

export async function createUserSession(userId, { client = createWixAdminClient() } = {}) {
  if (typeof userId !== 'string' || userId.length === 0) {
    throw new Error('A user ID is required to create a session.');
  }

  const user = await findUserById(client, userId);
  if (!user || user.isActive !== true) {
    throw new Error('Cannot create a session for a missing or inactive user.');
  }

  await removeExpiredItems(client, SESSIONS_COLLECTION);
  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + SESSION_LIFETIME_MS);

  await client.items.insert(SESSIONS_COLLECTION, {
    tokenHash: hashSessionToken(token),
    userId,
    expiresAt,
  });

  return {
    token,
    userId,
    expiresAt: expiresAt.toISOString(),
  };
}

export async function validateUserSession(token, { client = createWixAdminClient() } = {}) {
  const tokenHash = getTokenHash(token);
  if (!tokenHash) {
    return null;
  }

  const session = await findSessionByHash(client, tokenHash);
  if (!session) {
    return null;
  }

  const expiresAt = new Date(session.expiresAt).getTime();
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
    await removeSession(client, session);
    return null;
  }

  const userId = typeof session.userId === 'string'
    ? session.userId
    : session.userId?._id;
  if (typeof userId !== 'string' || userId.length === 0) {
    await removeSession(client, session);
    return null;
  }

  const user = await findUserById(client, userId);
  if (!user || user.isActive !== true) {
    await removeSession(client, session);
    return null;
  }

  return { userId };
}

export async function logoutUserSession(token, { client = createWixAdminClient() } = {}) {
  const tokenHash = getTokenHash(token);
  if (!tokenHash) {
    return false;
  }

  const session = await findSessionByHash(client, tokenHash);
  if (!session) {
    return false;
  }

  await removeSession(client, session);
  return true;
}
