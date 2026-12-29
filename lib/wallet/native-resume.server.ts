import 'server-only';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { nativeCheckpointSchema, nativeFingerprintText, NATIVE_RESUME_TTL, type NativeCheckpoint } from './native-resume';

const DOMAIN = 'kontaxt:wallet-native-continuation:v1:';
const envelopeSchema = z.object({ version: z.literal(1), owner: z.string().guid(), chain: z.string().regex(/^[a-f0-9]{32}$/), checkpoint: nativeCheckpointSchema }).strict();
export type NativeContinuation = z.infer<typeof envelopeSchema>;
export function nativeResumeSecret() { return process.env.LEDGER_SIGNING_SECRET || null; }
export function nativeFingerprint(value: unknown): string { return createHash('sha256').update(nativeFingerprintText(value)).digest('hex'); }
export function signNativeContinuation(owner: string, chain: string, checkpoint: NativeCheckpoint, secret: string): string {
  const body = Buffer.from(JSON.stringify(envelopeSchema.parse({ version: 1, owner, chain, checkpoint }))).toString('base64url');
  return `${body}.${createHmac('sha256', secret).update(DOMAIN + body).digest('base64url')}`;
}
export function verifyNativeContinuation(token: string, owner: string, secret: string, now = Date.now()): NativeContinuation | null {
  if (token.length > 8192 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const [body, signature] = token.split('.');
  const actual = Buffer.from(signature, 'base64url'); const expected = createHmac('sha256', secret).update(DOMAIN + body).digest();
  if (actual.toString('base64url') !== signature || Buffer.from(body, 'base64url').toString('base64url') !== body || actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
  try {
    const parsed = envelopeSchema.safeParse(JSON.parse(Buffer.from(body, 'base64url').toString('utf8')));
    if (!parsed.success || parsed.data.owner !== owner) return null;
    const c = parsed.data.checkpoint;
    if (c.startedAt > now || c.expiresAt <= now || c.expiresAt !== c.startedAt + NATIVE_RESUME_TTL
      || c.from > c.to || c.to > c.anchor.number || c.coveredFrom < c.from || c.coveredFrom > c.to + 1
      || c.cursor.block_number !== c.last.candidate.block_number || c.cursor.index !== c.last.candidate.position
      || c.cursor.block_number < c.from || c.cursor.block_number > c.to) return null;
    return parsed.data;
  } catch { return null; }
}
