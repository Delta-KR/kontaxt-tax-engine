import 'server-only';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { reviewedSpotLedgerResultSchema, type ReviewedSpotLedgerResult } from './reviewed-spot-ledger';

const DOMAIN = 'kontaxt:direct-spot-ledger:v1:';
export const DIRECT_SPOT_LEDGER_RECEIPT_TTL = 10 * 60_000;
const receiptSchema = z.object({
  version: z.literal(1), owner: z.string().guid(), hash: z.string().regex(/^[a-f0-9]{64}$/),
  issuedAt: z.number().int().safe().nonnegative(), expiresAt: z.number().int().safe().nonnegative(),
}).strict().refine((value) => value.expiresAt - value.issuedAt === DIRECT_SPOT_LEDGER_RECEIPT_TTL);
const signingSecret = () => process.env.LEDGER_SIGNING_SECRET || null;
function digest(result: ReviewedSpotLedgerResult): string {
  // Parsing gives both signing and verification the same property ordering.
  return createHash('sha256').update(JSON.stringify(reviewedSpotLedgerResultSchema.parse(result))).digest('hex');
}

/** Called only for a fresh server-fetched result after source-field validation. */
export function issueDirectSpotLedgerReceipt(result: ReviewedSpotLedgerResult, now = Date.now(), secret = signingSecret()): string | null {
  if (!secret || !Number.isSafeInteger(now) || now < Date.parse(result.fetchedAt)) return null;
  const data = receiptSchema.parse({ version: 1, owner: result.ownerId, hash: digest(result), issuedAt: now, expiresAt: now + DIRECT_SPOT_LEDGER_RECEIPT_TTL });
  const body = Buffer.from(JSON.stringify(data)).toString('base64url');
  return `${body}.${createHmac('sha256', secret).update(DOMAIN + body).digest('base64url')}`;
}

export function verifyDirectSpotLedgerReceipt(token: string, result: ReviewedSpotLedgerResult, owner: string, now = Date.now(), secret = signingSecret()): boolean {
  if (!secret || !Number.isSafeInteger(now) || now < 0 || typeof token !== 'string' || token.length > 2048 ||
      !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/.test(token)) return false;
  try {
    const [body, signature] = token.split('.');
    const actual = Buffer.from(signature, 'base64url');
    const expected = createHmac('sha256', secret).update(DOMAIN + body).digest();
    if (actual.toString('base64url') !== signature || Buffer.from(body, 'base64url').toString('base64url') !== body ||
        actual.length !== expected.length || !timingSafeEqual(actual, expected)) return false;
    const parsed = receiptSchema.safeParse(JSON.parse(Buffer.from(body, 'base64url').toString('utf8')));
    return parsed.success && parsed.data.owner === owner && result.ownerId === owner &&
      parsed.data.issuedAt <= now && parsed.data.expiresAt > now && parsed.data.hash === digest(result);
  } catch { return false; }
}
