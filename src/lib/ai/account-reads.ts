import { createHash } from 'node:crypto';

export type AccountSnapshotKind = 'tasks' | 'schedule';

export interface ValidatedScheduleWindow {
  readonly fromIso: string;
  readonly toIso: string;
  readonly limit: number;
}

export interface LiveAccountSnapshot {
  readonly kind: AccountSnapshotKind;
  readonly readOnly: true;
  readonly fetchedAt: string;
  readonly snapshotSha256: string;
  readonly items: readonly Record<string, unknown>[];
}

export class AccountReadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AccountReadError';
  }
}

const MAX_WINDOW_MS = 90 * 24 * 60 * 60 * 1000;
const MAX_LIMIT = 50;
const SHA256_RE = /^[0-9a-f]{64}$/;
const ALLOWED_KINDS = new Set<string>(['tasks', 'schedule']);
const STRICT_RFC3339_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?(Z|[+-]\d{2}:\d{2})$/;

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function parseStrictRfc3339(value: unknown): number {
  if (typeof value !== 'string') {
    throw new AccountReadError('timestamp must be an RFC3339 string');
  }
  const m = STRICT_RFC3339_RE.exec(value);
  if (!m) {
    throw new AccountReadError(`invalid RFC3339 timestamp: ${value}`);
  }
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  // Reject rolled-over invalid calendar dates like 2026-02-30.
  const check = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day ||
    check.getUTCHours() !== hour ||
    check.getUTCMinutes() !== minute ||
    check.getUTCSeconds() !== second
  ) {
    throw new AccountReadError(`invalid calendar date in timestamp: ${value}`);
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) {
    throw new AccountReadError(`unparseable timestamp: ${value}`);
  }
  return ms;
}

/**
 * Canonical compact JSON serialization with recursively sorted object keys.
 * Matches Postgres compact `row_to_json(...)` with alphabetical column aliases byte-for-byte.
 */
export function canonicalSnapshotJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(item => canonicalSnapshotJson(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalSnapshotJson(record[k])}`).join(',')}}`;
}

export function validateScheduleWindow(
  fromIso: string,
  toIso: string,
  limit = 25,
): ValidatedScheduleWindow {
  const fromMs = parseStrictRfc3339(fromIso);
  const toMs = parseStrictRfc3339(toIso);
  if (toMs <= fromMs) {
    throw new AccountReadError('schedule window end must be strictly after start');
  }
  if (toMs - fromMs > MAX_WINDOW_MS) {
    throw new AccountReadError('schedule window cannot exceed 90 days');
  }
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
    throw new AccountReadError(`limit must be an integer between 1 and ${MAX_LIMIT}`);
  }
  return {
    fromIso: new Date(fromMs).toISOString(),
    toIso: new Date(toMs).toISOString(),
    limit,
  };
}

/** Render only the returned page. Never infer a total, deadlines or completion. */
export function renderAccountReceipt(snapshot: LiveAccountSnapshot) {
  const {kind, items, snapshotSha256} = projectAccountSnapshot(snapshot);
  return {
    type: 'callout_block',
    variant: 'note',
    provenance: 'account_receipt',
    title: kind === 'tasks' ? 'Tâches' : 'Emploi du temps',
    text: `Nombre d’éléments renvoyés : ${items.length}.`,
    snapshotSha256,
    citations: [],
  } as const;
}

export function projectAccountSnapshot(raw: unknown): LiveAccountSnapshot {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new AccountReadError('account snapshot must be a JSON object');
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.kind !== 'string' || !ALLOWED_KINDS.has(obj.kind)) {
    throw new AccountReadError('invalid account snapshot kind');
  }
  if (obj.readOnly !== true) {
    throw new AccountReadError('account snapshot must declare readOnly: true');
  }
  const fetchedMs = parseStrictRfc3339(obj.fetchedAt);
  if (!Array.isArray(obj.items) || obj.items.length > MAX_LIMIT) {
    throw new AccountReadError(`account snapshot items must be an array of at most ${MAX_LIMIT} records`);
  }
  const items: Record<string, unknown>[] = [];
  for (const item of obj.items) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new AccountReadError('account snapshot items must be plain objects');
    }
    items.push({ ...(item as Record<string, unknown>) });
  }
  if (typeof obj.snapshotSha256 !== 'string' || !SHA256_RE.test(obj.snapshotSha256)) {
    throw new AccountReadError('invalid account snapshotSha256');
  }
  if (sha256Hex(canonicalSnapshotJson(items)) !== obj.snapshotSha256) {
    throw new AccountReadError('account snapshotSha256 digest mismatch');
  }

  return {
    kind: obj.kind as AccountSnapshotKind,
    readOnly: true,
    fetchedAt: new Date(fetchedMs).toISOString(),
    snapshotSha256: obj.snapshotSha256,
    items,
  };
}
