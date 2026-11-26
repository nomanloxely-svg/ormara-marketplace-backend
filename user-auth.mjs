import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { createWixAdminClient } from './wix-admin.mjs';
import { createUserSession } from './user-sessions.mjs';

const scrypt = promisify(scryptCallback);
const USERS_COLLECTION = 'Users';
const SALT_BYTES = 16;
const KEY_BYTES = 64;
const COST = 16384;
const BLOCK_SIZE = 8;
const PARALLELIZATION = 1;
const MAX_MEMORY = 64 * 1024 * 1024;
const PASSWORD_HASH_PATTERN = /^scrypt\$16384\$8\$1\$([A-Za-z0-9_-]{22})\$([A-Za-z0-9_-]{86})$/;

export function normalizeEmail(email) {
  if (typeof email !== 'string' || email.trim() === '') {
    throw new Error('Email is required.');
  }

  return email.trim().toLowerCase();
}

function validatePassword(password) {
  if (typeof password !== 'string' || password.length === 0) {
    throw new Error('Password is required.');
  }
}

export async function hashPassword(password) {
  validatePassword(password);

  const salt = randomBytes(SALT_BYTES);
  const derivedKey = await scrypt(password, salt, KEY_BYTES, {
    N: COST,
    r: BLOCK_SIZE,
    p: PARALLELIZATION,
    maxmem: MAX_MEMORY,
  });

  return [
    'scrypt',
    COST,
    BLOCK_SIZE,
    PARALLELIZATION,
    salt.toString('base64url'),
    derivedKey.toString('base64url'),
  ].join('$');
}

export async function verifyPassword(password, passwordHash) {
  if (typeof password !== 'string' || typeof passwordHash !== 'string') {
    return false;
  }

  const match = PASSWORD_HASH_PATTERN.exec(passwordHash);
  if (!match) {
    return false;
  }

  const salt = Buffer.from(match[1], 'base64url');
  const expectedKey = Buffer.from(match[2], 'base64url');
  if (salt.length !== SALT_BYTES || expectedKey.length !== KEY_BYTES) {
    return false;
  }

  const actualKey = await scrypt(password, salt, KEY_BYTES, {
    N: COST,
    r: BLOCK_SIZE,
    p: PARALLELIZATION,
    maxmem: MAX_MEMORY,
  });

  return timingSafeEqual(actualKey, expectedKey);
}

async function findUserByEmail(client, email) {
  const result = await client.items
    .query(USERS_COLLECTION)
    .eq('email', email)
    .limit(1)
    .find({ consistentRead: true });

  return result.items?.[0] ?? null;
}

export async function registerUser({
  client = createWixAdminClient(),
  email,
  password,
  apply = false,
} = {}) {
  const normalizedEmail = normalizeEmail(email);
  validatePassword(password);

  if (await findUserByEmail(client, normalizedEmail)) {
    throw new Error('An account with that email already exists.');
  }

  const passwordHash = await hashPassword(password);

  if (!apply) {
    return { created: false };
  }

  await client.items.insert(USERS_COLLECTION, {
    email: normalizedEmail,
    passwordHash,
    isActive: true,
  });

  return { created: true };
}

export async function loginUser({ client = createWixAdminClient(), email, password } = {}) {
  const normalizedEmail = normalizeEmail(email);
  validatePassword(password);

  const user = await findUserByEmail(client, normalizedEmail);

  if (
    !user
    || user.isActive !== true
    || typeof user.passwordHash !== 'string'
    || typeof user._id !== 'string'
  ) {
    return null;
  }

  if (!(await verifyPassword(password, user.passwordHash))) {
    return null;
  }

  return createUserSession(user._id, { client });
}
