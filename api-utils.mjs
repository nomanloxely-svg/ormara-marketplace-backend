export class ApiError extends Error {
  constructor(status, code, message, headers = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.headers = headers;
  }
}

const requestDiagnosticValues = new WeakMap();
const SENSITIVE_FIELD_PATTERN = /password|token|secret|authorization|api[_-]?key|client[_-]?id|email|upload[_-]?url/i;

function rememberSensitiveValues(request, values) {
  if (!request || typeof request !== 'object') {
    return;
  }
  const knownValues = requestDiagnosticValues.get(request) ?? [];
  knownValues.push(...values.filter((value) => typeof value === 'string' && value.length > 0));
  requestDiagnosticValues.set(request, knownValues);
}

function collectSensitiveValues(value, key = '', depth = 0, values = []) {
  if (depth > 10 || value === null || value === undefined) {
    return values;
  }
  if (SENSITIVE_FIELD_PATTERN.test(key)) {
    if (typeof value === 'string' || typeof value === 'number') {
      values.push(String(value));
    }
    return values;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectSensitiveValues(item, key, depth + 1, values);
    }
  } else if (typeof value === 'object') {
    for (const [childKey, childValue] of Object.entries(value)) {
      collectSensitiveValues(childValue, childKey, depth + 1, values);
    }
  }
  return values;
}

function getDiagnosticText(value, request) {
  let text = typeof value === 'string' ? value : String(value ?? '');
  const redactions = [...(requestDiagnosticValues.get(request) ?? [])];
  for (const [name, secret] of Object.entries(process.env)) {
    if (/(?:KEY|TOKEN|SECRET|PASSWORD|CLIENT_ID|SITE_ID)/i.test(name) && secret) {
      redactions.push(secret);
    }
  }
  for (const secret of new Set(redactions)) {
    text = text.split(secret).join('[REDACTED]');
  }

  return text
    .replace(/\bBearer\s+\S+/gi, 'Bearer [REDACTED]')
    .replace(
      /(["']?(?:password|token|secret|authorization|api[_ -]?key|client[_ -]?id|email|upload[_ -]?url)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;}]+)/gi,
      '$1[REDACTED]',
    )
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[REDACTED_EMAIL]')
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9._-]{10,}\.[A-Za-z0-9._-]+\b/g, '[REDACTED_TOKEN]')
    .slice(0, 1000);
}

function logApiFailure(error, request) {
  const details = {
    method: String(request.method ?? '').toUpperCase(),
    name: getDiagnosticText(error?.name ?? 'UnknownError', request),
    message: getDiagnosticText(error?.message ?? 'No exception message.', request),
  };
  if (error?.code !== undefined) {
    details.code = getDiagnosticText(error.code, request);
  }
  const status = Number(error?.status ?? error?.statusCode);
  if (Number.isInteger(status) && status >= 100 && status <= 599) {
    details.status = status;
  }
  console.error('API request failed.', details);
}

function setCommonHeaders(response) {
  response.setHeader('Content-Type', 'application/json; charset=utf-8');
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('X-Content-Type-Options', 'nosniff');
}

export function sendJson(response, status, body, headers = {}) {
  setCommonHeaders(response);
  for (const [name, value] of Object.entries(headers)) {
    response.setHeader(name, value);
  }
  response.statusCode = status;
  response.end(JSON.stringify(body));
}

function mapError(error) {
  if (error instanceof ApiError) {
    return error;
  }

  const message = error instanceof Error ? error.message : '';
  if (message === 'An account with that email already exists.') {
    return new ApiError(409, 'account_exists', 'An account with that email already exists.');
  }
  if (message === 'A valid active-user session is required.') {
    return new ApiError(401, 'unauthorized', 'A valid bearer token is required.');
  }
  if (message === 'Only the listing owner can modify or delete it.') {
    return new ApiError(403, 'forbidden', 'Only the listing owner may update or delete it.');
  }
  if (message === 'Listing not found.') {
    return new ApiError(404, 'not_found', 'The listing was not found.');
  }
  if (
    /^(Email|Password|title|description|contactNumber|categoryId|cityId|areaId|listingId) is required\.$/.test(message)
    || /^(price|images(?:\[\d+\])?) /.test(message)
    || /^The selected /.test(message)
    || /^The listing field /.test(message)
    || /^At least one editable/.test(message)
  ) {
    return new ApiError(400, 'invalid_request', message);
  }

  return new ApiError(500, 'internal_error', 'The request could not be completed.');
}

export function apiHandler(methods, action) {
  return async (request, response) => {
    setCommonHeaders(response);
    const authorization = request.headers?.authorization;
    if (typeof authorization === 'string') {
      rememberSensitiveValues(request, [
        authorization,
        authorization.replace(/^Bearer\s+/i, ''),
      ]);
    }
    const method = String(request.method ?? '').toUpperCase();
    if (!methods.includes(method)) {
      sendJson(response, 405, {
        ok: false,
        error: { code: 'method_not_allowed', message: 'This HTTP method is not supported.' },
      }, { Allow: methods.join(', ') });
      return;
    }

    try {
      const result = await action(request);
      const status = result?.status ?? 200;
      const data = Object.prototype.hasOwnProperty.call(result ?? {}, 'data')
        ? result.data
        : result;
      const headers = result?.headers ?? {};
      const body = { ok: true, data };
      if (result?.pagination) {
        body.pagination = result.pagination;
      }
      sendJson(response, status, body, headers);
    } catch (error) {
      const apiError = mapError(error);
      if (apiError.status >= 500) {
        logApiFailure(error, request);
      }
      sendJson(response, apiError.status, {
        ok: false,
        error: { code: apiError.code, message: apiError.message },
      }, apiError.headers);
    }
  };
}

export function marketplaceApiHandler(methods, action, { getAppConfig } = {}) {
  return apiHandler(methods, async (request) => {
    const config = getAppConfig
      ? await getAppConfig()
      : await import('./app-config.mjs').then(({ getAppConfig: readConfig }) => readConfig());
    if (config.appEnabled !== true) {
      throw new ApiError(
        503,
        'app_disabled',
        config.message?.trim() || 'Ormara Marketplace is currently unavailable.',
      );
    }
    return action(request);
  });
}

export async function readJsonBody(request, maxBytes = 64 * 1024) {
  const contentType = request.headers?.['content-type'];
  if (typeof contentType !== 'string' || !contentType.toLowerCase().startsWith('application/json')) {
    throw new ApiError(415, 'unsupported_media_type', 'Content-Type must be application/json.');
  }

  const contentLength = Number(request.headers?.['content-length']);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new ApiError(413, 'payload_too_large', 'The JSON request body is too large.');
  }

  let body = request.body;
  if (body === undefined) {
    const chunks = [];
    let byteLength = 0;
    for await (const chunk of request) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      byteLength += buffer.length;
      if (byteLength > maxBytes) {
        throw new ApiError(413, 'payload_too_large', 'The JSON request body is too large.');
      }
      chunks.push(buffer);
    }
    body = Buffer.concat(chunks).toString('utf8');
  }

  if (Buffer.isBuffer(body)) {
    body = body.toString('utf8');
  }
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body);
    } catch {
      throw new ApiError(400, 'invalid_json', 'The request body must be valid JSON.');
    }
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ApiError(400, 'invalid_json', 'The request body must be a JSON object.');
  }

  if (Buffer.byteLength(JSON.stringify(body), 'utf8') > maxBytes) {
    throw new ApiError(413, 'payload_too_large', 'The JSON request body is too large.');
  }
  rememberSensitiveValues(request, collectSensitiveValues(body));
  return body;
}

export function getBearerToken(request) {
  const authorization = request.headers?.authorization;
  const match = typeof authorization === 'string'
    ? /^Bearer ([A-Za-z0-9_-]{43})$/.exec(authorization)
    : null;

  if (!match) {
    throw new ApiError(401, 'unauthorized', 'A valid bearer token is required.');
  }
  return match[1];
}

export function getQueryParam(request, name) {
  const url = new URL(request.url, 'http://localhost');
  const value = url.searchParams.get(name);
  return value === null ? undefined : value;
}

export function getClientIp(request) {
  const forwarded = request.headers?.['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim() !== '') {
    return forwarded.split(',')[0].trim();
  }
  return request.socket?.remoteAddress ?? 'unknown';
}

export function getListingId(request) {
  const queryValue = request.query?.listingId;
  if (typeof queryValue === 'string' && queryValue !== '') {
    return queryValue;
  }

  const path = new URL(request.url, 'http://localhost').pathname;
  const encodedId = path.split('/').filter(Boolean).at(-1);
  if (!encodedId) {
    throw new ApiError(400, 'invalid_request', 'A listing ID is required.');
  }

  try {
    return decodeURIComponent(encodedId);
  } catch {
    throw new ApiError(400, 'invalid_request', 'The listing ID is invalid.');
  }
}

export function requireString(value, name) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ApiError(400, 'invalid_request', `${name} is required.`);
  }
  return value.trim();
}

export function sendNotFound(response) {
  sendJson(response, 404, {
    ok: false,
    error: { code: 'not_found', message: 'The requested API endpoint was not found.' },
  });
}
