const DEFAULT_S = 60;
// limits may count per IP, and the worker's IP changes: look again after half an hour
const MAX_S = 1800;

/** How long a source that answered 429 is left alone: Retry-After (seconds or an HTTP date) as seconds, 1 to MAX_S. */
export function blockSeconds(retryAfter, now = Date.now()) {
  const v = (retryAfter ?? '').trim();
  const s = /^\d+$/.test(v) ? Number(v) : Math.ceil((Date.parse(v) - now) / 1000);
  return Number.isFinite(s) ? Math.min(MAX_S, Math.max(1, s)) : DEFAULT_S;
}
