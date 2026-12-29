import "server-only";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import {
  bitcoinHistoryCheckpointSchema,
  bitcoinHistoryFingerprintText,
  type BitcoinHistoryCheckpoint,
} from "./bitcoin-history";

const DOMAIN = "kontaxt:wallet-bitcoin-history-continuation:v1:";
const envelopeSchema = z
  .object({
    version: z.literal(1),
    owner: z.string().guid(),
    chain: z.string().regex(/^[a-f0-9]{32}$/),
    checkpoint: bitcoinHistoryCheckpointSchema,
  })
  .strict()
  .refine((e) => e.owner === e.checkpoint.scope.ownerId);
export type BitcoinContinuation = z.infer<typeof envelopeSchema>;
export function bitcoinHistoryResumeSecret(): string | null {
  return process.env.LEDGER_SIGNING_SECRET || null;
}
export function bitcoinHistoryFingerprint(value: unknown): string {
  return createHash("sha256")
    .update(bitcoinHistoryFingerprintText(value))
    .digest("hex");
}
export function signBitcoinContinuation(
  owner: string,
  chain: string,
  checkpoint: BitcoinHistoryCheckpoint,
  secret: string,
): string {
  if (!secret) throw new Error("Bitcoin continuation signing is unavailable");
  const body = Buffer.from(
    JSON.stringify(
      envelopeSchema.parse({ version: 1, owner, chain, checkpoint }),
    ),
  ).toString("base64url");
  const token = `${body}.${createHmac("sha256", secret)
    .update(DOMAIN + body)
    .digest("base64url")}`;
  if (token.length > 8192)
    throw new Error("Bitcoin continuation exceeds its size limit");
  return token;
}
export function verifyBitcoinContinuation(
  token: string,
  owner: string,
  secret: string,
  now = Date.now(),
): BitcoinContinuation | null {
  if (
    !secret ||
    !Number.isSafeInteger(now) ||
    now < 0 ||
    typeof token !== "string" ||
    token.length > 8192 ||
    !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/.test(token)
  )
    return null;
  const [body, signature] = token.split(".");
  const actual = Buffer.from(signature, "base64url"),
    expected = createHmac("sha256", secret)
      .update(DOMAIN + body)
      .digest();
  if (
    actual.toString("base64url") !== signature ||
    Buffer.from(body, "base64url").toString("base64url") !== body ||
    actual.length !== expected.length ||
    !timingSafeEqual(actual, expected)
  )
    return null;
  try {
    const parsed = envelopeSchema.safeParse(
      JSON.parse(Buffer.from(body, "base64url").toString("utf8")),
    );
    if (
      !parsed.success ||
      parsed.data.owner !== owner ||
      parsed.data.checkpoint.startedAt > now ||
      parsed.data.checkpoint.expiresAt <= now
    )
      return null;
    return parsed.data;
  } catch {
    return null;
  }
}
