import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";
import { generateKeyPairSync } from "node:crypto";
import supplemental from "@/lib/exchanges/data/api-spot-supplemental-20260909.json";
import { spotHistoryRequestSchema, spotHistoryTimeRange } from "./spot-history";
import {
  SPOT_API_CAPABILITIES,
  SUPPLEMENTAL_SPOT_API_CAPABILITIES,
  spotApiCapability,
  SPOT_API_CCXT_VERSION,
} from "@/lib/exchanges/spot-api-capabilities";
const ccxt = createRequire(import.meta.url)(
  "ccxt",
) as typeof import("ccxt").default;

const scope = {
  exchangeSlug: "gate",
  symbol: "BTC/USDT",
  startDate: "2026-09-08",
  endDate: "2026-09-08",
};
const input = {
  ...scope,
  ownerId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  credentials: {
    apiKey: "synthetic-only-key",
    secret: "synthetic-only-secret",
  },
  readOnlyConfirmation: true,
};
describe("spot history request boundaries", () => {
  it("allows provider-specific credential fields and requires explicit unverified permission acknowledgement", () => {
    expect(spotHistoryRequestSchema.safeParse(input).success).toBe(true);
    for (const variant of [
      { ...input, readOnlyConfirmation: false },
      { ...input, url: "https://untrusted.example" },
      { ...input, params: { type: "swap" } },
      {
        ...input,
        credentials: { ...input.credentials, privateKey: "not-accepted" },
      },
      {
        ...input,
        credentials: { ...input.credentials, password: "not-required" },
      },
      { ...input, exchangeSlug: "coinbase-exchange" },
    ]) {
      expect(spotHistoryRequestSchema.safeParse(variant).success).toBe(false);
    }
    expect(
      spotHistoryRequestSchema.safeParse({
        ...input,
        exchangeSlug: "coinbase-exchange",
        credentials: { ...input.credentials, password: "synthetic-passphrase" },
      }).success,
    ).toBe(true);
  });
  it("keeps dedicated connections and unavailable providers out of generic evidence collection", () => {
    for (const exchangeSlug of [
      "binance",
      "okx",
      "bybit",
      "kraken",
      "bitget",
      "kucoin",
      "upbit",
      "coinone",
      "unknown",
      "__proto__",
    ]) {
      expect(
        spotHistoryRequestSchema.safeParse({ ...input, exchangeSlug }).success,
      ).toBe(false);
    }
    expect(spotApiCapability("__proto__").status).toBe("unavailable");
  });
  it("uses completed KST dates, accepts Gate 30 days and rejects future/reversed/invalid ranges", () => {
    const now = Date.parse("2026-09-09T00:00:00Z");
    expect(spotHistoryTimeRange(scope, now)).toEqual({
      startTime: Date.parse("2026-09-07T15:00:00Z"),
      endTime: Date.parse("2026-09-08T14:59:59.999Z"),
    });
    expect(
      spotHistoryTimeRange({ ...scope, startDate: "2026-08-10" }, now),
    ).not.toBeNull();
    for (const variant of [
      { ...scope, startDate: "2026-08-09" },
      { ...scope, endDate: "2026-09-09" },
      { ...scope, startDate: "2026-09-09" },
      { ...scope, startDate: "2026-02-30" },
      { ...scope, symbol: "BTC/USDT:USDT" },
    ])
      expect(spotHistoryTimeRange(variant, now)).toBeNull();
  });
});

describe("supplemental API provenance and credentials", () => {
  const apiPem = generateKeyPairSync("ec", {
    namedCurve: "prime256v1", publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "sec1", format: "pem" },
  }).privateKey;
  it("keeps 19 explicitly inspected CEX APIs separate from unsupported wallet/broker adapters", () => {
    expect(Object.keys(SUPPLEMENTAL_SPOT_API_CAPABILITIES)).toHaveLength(19);
    expect(Object.keys(supplemental.exchanges)).toEqual(Object.keys(SUPPLEMENTAL_SPOT_API_CAPABILITIES));
    for (const [slug, row] of Object.entries(supplemental.exchanges)) {
      expect(Object.hasOwn(SPOT_API_CAPABILITIES, slug)).toBe(false);
      const capability = spotApiCapability(slug);
      expect(capability).toMatchObject({ status: "experimental", adapterId: row.adapterId,
        credentials: row.credentials, apiHosts: row.apiHosts });
      const Constructor = (ccxt as unknown as Record<string, new () => {
        has: Record<string, unknown>; requiredCredentials: Record<string, unknown>;
      }>)[row.adapterId];
      const adapter = new Constructor();
      expect(adapter.has.spot).toBe(true); expect(adapter.has.fetchMyTrades).toBe(true);
      expect(Object.keys(adapter.requiredCredentials).filter(key => adapter.requiredCredentials[key]).sort())
        .toEqual([...row.credentials].sort());
      expect(row.privateReadEndpoint.method).toMatch(/^(GET|POST)$/);
      expect(row.apiHosts).toContain(row.privateReadEndpoint.host);
      const credentials = Object.fromEntries(row.credentials.map(key => [key,
        row.adapterId === "coinbase" ? key === "apiKey" ? "organizations/synthetic/apiKeys/synthetic" : apiPem : "synthetic-only"]));
      expect(spotHistoryRequestSchema.safeParse({ ...input, exchangeSlug: slug, credentials }).success).toBe(true);
      for (const key of row.credentials) {
        const missing = { ...credentials }; delete missing[key];
        expect(spotHistoryRequestSchema.safeParse({ ...input, exchangeSlug: slug, credentials: missing }).success).toBe(false);
      }
    }
    for (const slug of ["bybit-eu", "zebpay", "alpaca", "ndax", "revolutx", "hyperliquid", "coinbase", "__proto__"])
      expect(spotApiCapability(slug).status).toBe("unavailable");
  });
  it("accepts only the single required credential for token-only APIs", () => {
    for (const [exchangeSlug, credentials] of [
      ["blockchain-com-exchange", { secret: "synthetic-only" }],
      ["one-trading", { apiKey: "synthetic-only" }],
    ] as const) {
      expect(spotHistoryRequestSchema.safeParse({ ...input, exchangeSlug, credentials }).success).toBe(true);
      expect(spotHistoryRequestSchema.safeParse({ ...input, exchangeSlug, credentials: input.credentials }).success).toBe(false);
    }
  });
  it("permits Coinbase API ECDSA PEM with preserved newlines only in its secret field", () => {
    const credentials = { apiKey: "organizations/synthetic/apiKeys/synthetic", secret: apiPem };
    expect(spotHistoryRequestSchema.safeParse({ ...input, exchangeSlug: "coinbase-advanced", credentials }).success).toBe(true);
    for (const bad of [
      { ...input, credentials: { ...input.credentials, secret: apiPem } },
      { ...input, exchangeSlug: "coinbase-advanced", credentials: input.credentials },
      { ...input, exchangeSlug: "coinbase-advanced", credentials: { ...credentials, secret: apiPem.replaceAll("\n", "\\n") } },
      { ...input, credentials: { ...input.credentials, apiKey: "line\nbreak" } },
    ]) expect(spotHistoryRequestSchema.safeParse(bad).success).toBe(false);
  });
  it.each(Object.entries(supplemental.exchanges))("dispatches %s to its inspected read endpoint using synthetic credentials and no network", async (slug, row) => {
    const Constructor = (ccxt as unknown as Record<string, new (config: Record<string, unknown>) => {
      setMarkets: (markets: unknown[]) => void; markets: unknown; loadMarkets: () => Promise<unknown>;
      fetch: (url: string, method: string) => Promise<never>;
      fetchMyTrades: (symbol: string, since: number, limit: number, params: Record<string, unknown>) => Promise<unknown>;
    }>)[row.adapterId];
    const adapter = new Constructor({ apiKey: row.adapterId === "coinbase" ? "organizations/synthetic/apiKeys/synthetic" : "synthetic-only-key",
      secret: row.adapterId === "coinbase" ? apiPem : "c3ludGhldGljLW9ubHktc2VjcmV0", password: "synthetic-only", uid: "1234",
      enableRateLimit: false, options: { defaultType: "spot" } });
    adapter.setMarkets([{ id: "BTCUSDT", numericId: 1, symbol: "BTC/USDT", type: "spot", spot: true,
      contract: false, swap: false, future: false, option: false, margin: false, base: "BTC", quote: "USDT",
      baseId: "BTC", quoteId: "USDT", active: true, info: {}, precision: { price: 0.01, amount: 0.000001 }, limits: {} }]);
    adapter.loadMarkets = async () => adapter.markets;
    let endpoint: { host: string; path: string; method: string } | undefined;
    adapter.fetch = async (url, method = "GET") => {
      const target = new URL(url); endpoint = { host: target.hostname, path: target.pathname, method };
      throw new Error("synthetic transport intercepted");
    };
    await expect(adapter.fetchMyTrades("BTC/USDT", Date.parse("2026-09-08T00:00:00Z"), 100, { type: "spot", paginate: false }))
      .rejects.toThrow("synthetic transport intercepted");
    expect(endpoint).toEqual({ host: row.privateReadEndpoint.host, path: row.privateReadEndpoint.path, method: row.privateReadEndpoint.method });
  });
});

describe("frozen API capability evidence", () => {
  it("pins 100 distinct exchange ids and matches installed library capabilities without network calls", () => {
    expect(ccxt.version).toBe(SPOT_API_CCXT_VERSION);
    expect(Object.keys(SPOT_API_CAPABILITIES)).toHaveLength(100);
    expect(
      Object.values(SPOT_API_CAPABILITIES).filter(
        (item) => item.status === "dedicated",
      ),
    ).toHaveLength(6);
    expect(
      Object.values(SPOT_API_CAPABILITIES).filter(
        (item) => item.status === "experimental",
      ),
    ).toHaveLength(40);
    expect(SPOT_API_CAPABILITIES.poloniex.status).toBe("unavailable");
    expect(SPOT_API_CAPABILITIES.lbank.status).toBe("unavailable");
    expect(SPOT_API_CAPABILITIES.bitstamp.status).toBe("unavailable"); // Native raw route owns Bitstamp.
    for (const capability of Object.values(SPOT_API_CAPABILITIES)) {
      if (capability.status === "unavailable") continue;
      const Class = (
        ccxt as unknown as Record<
          string,
          new () => {
            has: Record<string, unknown>;
            requiredCredentials: Record<string, unknown>;
          }
        >
      )[capability.adapterId];
      const adapter = new Class();
      expect(adapter.has.spot).toBe(true);
      expect(adapter.has.fetchMyTrades).toBe(true);
      expect(
        Object.keys(adapter.requiredCredentials)
          .filter((key) => adapter.requiredCredentials[key])
          .sort(),
      ).toEqual([...capability.credentials].sort());
      expect(
        capability.apiHosts.every(
          (host) => /^[a-z0-9.-]+$/.test(host) && !host.includes("{"),
        ),
      ).toBe(true);
    }
  });
  it("does not conflate regional brands or public market trades with private fills", () => {
    expect(spotApiCapability("hashkey-global")).toMatchObject({
      status: "experimental",
      adapterId: "hashkey",
      apiHosts: ["api-glb.hashkey.com"],
    });
    expect(spotApiCapability("hashkey-exchange")).toEqual({
      status: "unavailable",
      reason: "regional-unverified",
    });
    expect(spotApiCapability("upbit")).toEqual({
      status: "unavailable",
      reason: "trade-history-unavailable",
    });
    expect(spotApiCapability("blofin")).toEqual({
      status: "unavailable",
      reason: "spot-unavailable",
    });
  });
});
