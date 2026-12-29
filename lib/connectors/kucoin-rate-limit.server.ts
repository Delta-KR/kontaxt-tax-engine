import "server-only";
import { getRateLimiter } from "@/lib/rate-limit";

/** Ten operations/minute reserve at most 1,000 Management weight
 * (two key+mode checks per operation). */
export function getKucoinOperationRateLimit() {
  return getRateLimiter("kucoin-raw-operations", 10, 60_000);
}
