import { WhishValidationError } from './errors';

/** `null` unless `value` is a string holding an absolute URL. */
export function parseUrl(value: unknown): URL | null {
  if (typeof value !== 'string') return null;
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

export function requireHttpUrl(value: unknown, field: string): URL {
  const url = parseUrl(value);
  if (!url) {
    throw new WhishValidationError(`${field} must be an absolute URL`, field);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new WhishValidationError(`${field} must be an http(s) URL`, field);
  }
  return url;
}

export function requireExternalId(value: unknown): void {
  if (typeof value !== 'string' || !value.trim()) {
    throw new WhishValidationError('externalId must be a non-empty string', 'externalId');
  }
}
