import { createHmac } from 'node:crypto';
import { ApiError } from './api-utils.mjs';
import { removeExpiredItems } from './data-maintenance.mjs';

const COLLECTION = 'AuthRateLimits';
const LOGIN_MAX_ATTEMPTS = 5;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const REGISTER_MAX_ATTEMPTS = 3;
const REGISTER_WINDOW_MS = 60 * 60 * 1000;
const RESERVATION_ATTEMPTS = 10;

function hashKey(scope, value) {
  const secret = process.env.AUTH_RATE_LIMIT_SECRET || process.env.WIX_API_KEY;
  if (!secret) {
    throw new Error('Missing WIX_API_KEY or AUTH_RATE_LIMIT_SECRET for rate-limit hashing.');
  }

  return createHmac('sha256', secret)
    .update(`${scope}:${value}`, 'utf8')
    .digest('hex');
}

function getSlotId(keyHash, windowStart, slot) {
  const secret = process.env.AUTH_RATE_LIMIT_SECRET || process.env.WIX_API_KEY;
  if (!secret) {
    throw new Error('Missing WIX_API_KEY or AUTH_RATE_LIMIT_SECRET for rate-limit hashing.');
  }

  const hex = createHmac('sha256', secret)
    .update(`${keyHash}:${windowStart}:${slot}`, 'utf8')
    .digest('hex')
    .slice(0, 32)
    .split('');
  hex[12] = '5';
  hex[16] = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  const value = hex.join('');
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`;
}

function activeWindowStart(records, now, windowMs) {
  if (records.length === 0) {
    return Math.floor(now / windowMs) * windowMs;
  }

  const dates = records.map((record) => new Date(record._createdDate).getTime());
  if (dates.some((date) => !Number.isFinite(date))) {
    throw new Error('An AuthRateLimits item is missing its Wix creation timestamp.');
  }
  return Math.min(...dates);
}

async function reserveSlot(client, keyHash, maximum, windowMs, now) {
  for (let attempt = 0; attempt < RESERVATION_ATTEMPTS; attempt += 1) {
    const result = await client.items
      .query(COLLECTION)
      .eq('keyHash', keyHash)
      .gt('expiresAt', new Date(now))
      .limit(maximum)
      .find({ consistentRead: true });
    const active = result.items ?? [];

    if (active.length >= maximum) {
      const earliestExpiry = Math.min(...active.map((record) => new Date(record.expiresAt).getTime()));
      return {
        id: null,
        retryAfterSeconds: Math.max(1, Math.ceil((earliestExpiry - now) / 1000)),
      };
    }

    const windowStart = activeWindowStart(active, now, windowMs);
    const id = getSlotId(keyHash, windowStart, active.length);
    const expiresAt = new Date(now + windowMs);

    try {
      await client.items.insert(COLLECTION, { _id: id, keyHash, expiresAt });
      return { id, retryAfterSeconds: 0 };
    } catch (error) {
      const existing = await client.items.get(COLLECTION, id);
      if (!existing) {
        throw error;
      }
    }
  }

  throw new Error('Could not reserve an authentication rate-limit slot after concurrent requests.');
}

export async function enforceAuthRateLimit({
  client,
  kind,
  ipAddress,
  email,
} = {}) {
  const isLogin = kind === 'login';
  if (!isLogin && kind !== 'register') {
    throw new Error('Unsupported authentication rate-limit type.');
  }

  const maximum = isLogin ? LOGIN_MAX_ATTEMPTS : REGISTER_MAX_ATTEMPTS;
  const windowMs = isLogin ? LOGIN_WINDOW_MS : REGISTER_WINDOW_MS;
  const identities = [
    { keyHash: hashKey(`${kind}:ip`, ipAddress || 'unknown') },
  ];
  if (isLogin) {
    identities.push({ keyHash: hashKey('login:email', email || 'invalid-email') });
  }

  const now = Date.now();
  await removeExpiredItems(client, COLLECTION, now);
  const reservations = [];

  try {
    for (const { keyHash } of identities) {
      const reservation = await reserveSlot(client, keyHash, maximum, windowMs, now);
      if (!reservation.id) {
        throw new ApiError(
          429,
          'rate_limited',
          'Too many authentication attempts. Try again later.',
          { 'Retry-After': String(reservation.retryAfterSeconds) },
        );
      }
      reservations.push(reservation.id);
    }
  } catch (error) {
    await Promise.all(reservations.map((id) => client.items.remove(COLLECTION, id)));
    throw error;
  }
}
