import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import type { AttachmentInput } from 'agent-device/plugins';
import { NOMAC_DEFAULT_BASE_URL } from './variables.ts';

/** Why a booked phone's attachment is refused before any request. */
export const NOMAC_ATTACHMENT_REASONS = {
  // The booked phone's attachment has a shape this plugin cannot drive.
  invalid: { reason: 'provider-attachment-invalid' },
  // The attachment names an API address other than https://nomac.app.
  originRefused: { reason: 'provider-attachment-origin-refused' },
} as const satisfies ReasonTable<'nomac provider'>;

/**
 * One phone a cloud service booked on NoMac and handed over: its id, NoMac's address and the phone's
 * own token (`nmp_...`), which reaches that phone's tools and files and nothing else: it cannot list,
 * start or stop phones.
 */
export type NomacAttachedPhone = Readonly<{
  apiUrl: string;
  phoneId: string;
  token: string;
}>;

const PHONE_ID = /^ses_[A-Za-z0-9_-]{1,80}$/;
// The token NoMac mints for one phone: `nmp_<payload>.<signature>`, both base64url.
const PHONE_TOKEN = /^nmp_([A-Za-z0-9_-]{1,1024})\.[A-Za-z0-9_-]{16,128}$/;
const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;
const DATA_KEYS = new Set(['apiUrl', 'phoneId']);

/**
 * Checks a booked phone's input without I/O. The phone's address is the assignment: NoMac's origin
 * and the phone id, which a renewal keeps.
 */
export function inspectNomacAttachment(input: AttachmentInput): {
  target: 'mobile';
  assignment: string;
} {
  return { target: 'mobile', assignment: nomacAssignment(readNomacAttachment(input)) };
}

export function nomacAssignment(phone: Pick<NomacAttachedPhone, 'apiUrl' | 'phoneId'>): string {
  return `${phone.apiUrl}/api/v1/simulator/sessions/${phone.phoneId}`;
}

/**
 * Reads the booked phone from `data`: `apiUrl`, which must be https://nomac.app exactly, and
 * `phoneId`. The token must be a NoMac phone token, for that phone, and nothing in `data` may carry
 * it.
 */
export function readNomacAttachment(input: AttachmentInput): NomacAttachedPhone {
  if (input.platform !== 'ios') throw invalidAttachment('NoMac books iOS phones only.');
  if (typeof input.sessionId !== 'string' || !SESSION_ID.test(input.sessionId))
    throw invalidAttachment();
  const data = input.data as Record<string, unknown>;
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw invalidAttachment();
  for (const key of Object.keys(data)) if (!DATA_KEYS.has(key)) throw invalidAttachment();
  const apiUrl = readApiUrl(data.apiUrl);
  const phoneId = data.phoneId;
  if (typeof phoneId !== 'string' || !PHONE_ID.test(phoneId)) throw invalidAttachment();
  const token = input.token;
  const match = typeof token === 'string' ? PHONE_TOKEN.exec(token) : null;
  if (!match) throw invalidAttachment('The attachment carries no NoMac phone token.');
  // The token names its phone: one for another phone is refused here, not by NoMac on first use.
  const named = tokenPhone(match[1]!);
  if (named !== undefined && named !== phoneId)
    throw invalidAttachment('The NoMac token is for another phone.');
  return { apiUrl, phoneId, token };
}

/** The origin is compared after URL parsing, and the URL must be the bare origin, as NoMac's own. */
function readApiUrl(raw: unknown): string {
  if (typeof raw !== 'string') throw invalidAttachment();
  const url = URL.parse(raw);
  if (!url || url.username || url.password) throw invalidAttachment();
  if (url.origin !== NOMAC_DEFAULT_BASE_URL) {
    throw new AppError(
      'COMMAND_FAILED',
      'The NoMac attachment names an address other than NoMac.',
      {
        reason: NOMAC_ATTACHMENT_REASONS.originRefused.reason,
        hint: 'Run agent-device disconnect in this session, then connect again.',
      },
    );
  }
  if (url.pathname !== '/' || url.search || url.hash || (raw !== url.origin && raw !== url.href))
    throw invalidAttachment();
  return url.origin;
}

/** The phone a token's payload names, read without checking its signature (NoMac checks that). */
function tokenPhone(payload: string): string | undefined {
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as unknown;
    const phone = (parsed as { s?: unknown } | null)?.s;
    return typeof phone === 'string' ? phone : undefined;
  } catch {
    return undefined;
  }
}

function invalidAttachment(message = 'Invalid NoMac attachment.'): AppError {
  return new AppError('COMMAND_FAILED', message, {
    reason: NOMAC_ATTACHMENT_REASONS.invalid.reason,
    hint: 'Run agent-device disconnect in this session, then connect again.',
  });
}
