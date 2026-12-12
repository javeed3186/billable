import { randomBytes } from 'node:crypto';
import { config } from '../config.js';

/** URL-safe random identifier. */
export const randomId = (bytes = 12) => randomBytes(bytes).toString('base64url');

/** Capability token used in a user's personal MCP URL. */
export const newMcpToken = () => `bk_${randomBytes(24).toString('base64url')}`;

const dateFormatters = new Map();

/** Calendar date (YYYY-MM-DD) of `date` in an IANA time zone. */
export function isoDateIn(timeZone, date = new Date()) {
  if (!dateFormatters.has(timeZone)) {
    dateFormatters.set(timeZone, new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }));
  }
  const parts = Object.fromEntries(
    dateFormatters
      .get(timeZone)
      .formatToParts(date)
      .map((p) => [p.type, p.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day}`;
}

/**
 * Today's date in the business time zone (APP_TIMEZONE). Using UTC here would make
 * an invoice issued at 01:00 in India carry yesterday's date and flip "overdue" 5.5 h late.
 */
export const today = () => isoDateIn(config.timezone);

export function addDays(isoDate, days) {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + Number(days));
  return d.toISOString().slice(0, 10);
}

/** Strict YYYY-MM-DD check. Rejects impossible dates such as 2026-02-31, which Date.parse silently rolls over. */
export function isIsoDate(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/** "2026-12-12" -> "12 Dec 2026" */
export function formatDate(iso) {
  if (!iso) return '';
  const d = typeof iso === 'string' ? new Date(`${iso.slice(0, 10)}T00:00:00Z`) : iso;
  const timeZone = typeof iso === 'string' ? 'UTC' : config.timezone;
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone });
}

/** Relative time for activity feeds: "3 min ago". */
export function timeAgo(date) {
  const secs = Math.round((Date.now() - new Date(date).getTime()) / 1000);
  const units = [
    ['day', 86400],
    ['hour', 3600],
    ['min', 60],
  ];
  for (const [label, size] of units) {
    if (secs >= size) {
      const n = Math.floor(secs / size);
      return `${n} ${label}${n > 1 && label !== 'min' ? 's' : ''} ago`;
    }
  }
  return 'just now';
}

/** Error whose message is safe to show to users and to Claude. */
export class UserError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = 'UserError';
    this.status = status;
    this.expose = true;
  }
}
