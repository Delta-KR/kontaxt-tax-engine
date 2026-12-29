import { createHash, createHmac } from "node:crypto";
import Papa from "papaparse";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readGopaxSourceHistory } from "./gopax-source-history.server";
import { gopaxSourceHistoryRequestSchema, gopaxSourceHistoryResultSchema, gopaxSourceHistoryMatchesRequest, gopaxSourceHistoryJson, gopaxSourceHistoryCsv } from "./gopax-source-history";
import * as transport from "./https-source-transport.server";
const owner = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", other = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const NOW = Date.parse("2026-09-28T03:00:00.123Z"), tradeId = "9".repeat(64), orderId = "8".repeat(64);
const secret = Buffer.from("synthetic-gopax-secret-only").toString("base64");
const trade = { id: tradeId, orderId, tradingPairName: "BTC-KRW", side: "buy", baseAmount: "0.123456789123456789", quoteAmount: "12345678.9123456789", price: "100000000", fee: "-0.000000000000000001", feeAsset: "KRW", timestamp: "2026-09-27T03:00:00.123Z", position: "maker" };
const input = (patch: Record<string, unknown> = {}) => ({ ownerId: owner, exchangeSlug: "gopax", symbol: "BTC-KRW", pastmax: null, credentials: { apiKey: "synthetic-gopax-api-key", secret }, readOnlyConfirmation: true, ...patch });
function harness(options: { rows?: unknown; body?: string; status?: number; headers?: Record<string,string> } = {}) {
  const calls: { url: string; headers: Record<string,string>; init: RequestInit }[] = [];
  const budget = vi.fn().mockResolvedValue({ ok: true });
  const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), headers: Object.fromEntries(new Headers(init?.headers)), init: init! });
    return new Response(options.body ?? JSON.stringify(options.rows ?? [trade]), { status: options.status ?? 200, headers: options.headers });
  });
  return { calls, budget, fetcher, deps: { authenticatedOwnerId: owner, now: () => NOW, fetch: fetcher as typeof fetch, requestBudget: budget } };
}
beforeEach(() => {
  vi.spyOn(transport, "fetchSourceHttps").mockImplementation(async () => { throw new Error("Real HTTP is forbidden in this test."); });
  vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("Global HTTP is forbidden in this test."); }));
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("Gopax native raw trade contract", () => {
  it("signs only the documented path, makes one fixed read, and clears request headers", async () => {
    const q = input({ pastmax: "1" + "0".repeat(65) }), h = harness();
    const result = await readGopaxSourceHistory(q, h.deps);
    expect(h.calls).toHaveLength(1);
    const call = h.calls[0], url = new URL(call.url);
    expect(url.origin + url.pathname).toBe("https://api.gopax.co.kr/trades");
    expect(Object.fromEntries(url.searchParams)).toEqual({ tradingPairName: "BTC-KRW", limit: "100", deepSearch: "false", pastmax: q.pastmax });
    const signature = createHmac("sha512", Buffer.from(secret, "base64")).update(`t${NOW}GET/trades`).digest("base64");
    expect(call.headers).toMatchObject({ "api-key": q.credentials.apiKey, timestamp: String(NOW), signature });
    expect(signature).not.toBe(createHmac("sha512", Buffer.from(secret, "base64")).update(`t${NOW}GET/trades${url.search}`).digest("base64"));
    expect(call.init).toMatchObject({ method: "GET", redirect: "error", cache: "no-store", headers: {} });
    expect(call.init.body).toBeUndefined(); expect(h.budget).toHaveBeenCalledWith("gopax");
    expect(q.credentials.secret).toBe(secret);
    expect(result).toMatchObject({ ownerId: owner, exchangeSlug: "gopax", coverage: "incomplete", providerHasMore: null, permissionVerification: "not-verified", economicValidation: "unverified", taxImport: false, requestsMade: 1 });
    expect(result.credentialFingerprint).toBe(createHash("sha256").update(JSON.stringify([owner, "gopax", q.credentials.apiKey])).digest("hex"));
    expect(gopaxSourceHistoryResultSchema.safeParse(result).success).toBe(true);
    expect(gopaxSourceHistoryMatchesRequest(result, gopaxSourceHistoryRequestSchema.parse(q))).toBe(true);
  });
  it("preserves numeric IDs and every nested source-number lexeme before JS coercion", async () => {
    const body = JSON.stringify([{ ...trade, meta: { "a/b~c": ["1.2300e-19"] } }])
      .replace(`"${tradeId}"`, tradeId).replace(`"${orderId}"`, orderId)
      .replace('"0.123456789123456789"', '0.123456789123456789').replace('"1.2300e-19"', '1.2300e-19');
    const r = await readGopaxSourceHistory(input(), harness({ body }).deps), row = r.records[0];
    expect(row).toMatchObject({ tradeId, orderId, baseAmount: trade.baseAmount, fee: trade.fee, feeAsset: "KRW", sourceTimeRaw: trade.timestamp });
    expect(row.jsonNumberPaths).toEqual(expect.arrayContaining(["/id", "/orderId", "/baseAmount", "/meta/a~1b~0c/0"]));
    expect(JSON.parse(row.rawJson)).toMatchObject({ id: tradeId, orderId, meta: { "a/b~c": ["1.2300e-19"] } });
    const exported = gopaxSourceHistoryJson(r);
    expect(exported).toContain(tradeId); expect(exported).toContain("1.2300e-19");
    const csv = Papa.parse<string[]>(gopaxSourceHistoryCsv(r), { header: false });
    expect(csv.errors).toHaveLength(0);
    expect(csv.data.flat().some(cell => cell.includes(tradeId))).toBe(true);
    expect(csv.data.flat().some(cell => cell.includes(row.rawJson))).toBe(true);
    expect(exported + gopaxSourceHistoryCsv(r)).not.toContain(secret);
    expect(exported).not.toContain(input().credentials.apiKey);
  });
  it.each([undefined, null, "0", "0.001", "-0.001"])('preserves missing/null/zero/signed fee %j without inventing a fee asset', async fee => {
    const row = { ...trade, fee, feeAsset: undefined };
    const r = await readGopaxSourceHistory(input(), harness({ rows: [row] }).deps);
    expect(r.records[0].fee).toBe(fee ?? null); expect(r.records[0].feeAsset).toBeNull();
    expect(Object.hasOwn(JSON.parse(r.records[0].rawJson), "fee")).toBe(fee !== undefined);
    expect(r.taxImport).toBe(false);
  });
  it("keeps absent optional economics distinct from a zero execution", async () => {
    const r = await readGopaxSourceHistory(input(), harness({ rows: [{ id: tradeId, orderId, tradingPairName: "BTC-KRW" }] }).deps);
    expect(r.records[0]).toMatchObject({ baseAmount: null, quoteAmount: null, price: null, fee: null, feeAsset: null, sourceTimeRaw: null, side: null });
    expect(r.records[0].missingFields).toEqual(expect.arrayContaining(["baseAmount", "quoteAmount", "price", "fee", "feeAsset", "timestamp"]));
  });
  it("uses an exact minimum cursor without relying on response sorting or completeness", async () => {
    const ids = ["900719925474099312347", "900719925474099312345", "900719925474099312346"];
    const r = await readGopaxSourceHistory(input({ pastmax: "900719925474099312348" }), harness({ rows: ids.map(id => ({ ...trade, id })) }).deps);
    expect(r.records.map(row => row.tradeId)).toEqual(ids); expect(r.nextPastmax).toBe(ids[1]);
    expect(r.providerHasMore).toBeNull(); expect(r.coverage).toBe("incomplete");
  });
  it.each([0, 99, 100])("does not turn %i returned records into a history-complete claim", async count => {
    const r = await readGopaxSourceHistory(input(), harness({ rows: Array.from({ length: count }, (_, i) => ({ ...trade, id: String(i + 1) })) }).deps);
    expect(r.records).toHaveLength(count); expect(r.nextPastmax).toBe(count ? "1" : null);
    expect(r.providerHasMore).toBeNull(); expect(r.coverage).toBe("incomplete");
  });
  it.each(["42", "43"])("rejects cursor non-progress id %s", async id => {
    await expect(readGopaxSourceHistory(input({ pastmax: "42" }), harness({ rows: [{ ...trade, id }] }).deps)).rejects.toMatchObject({ code: "invalid" });
  });
  it.each(["01", "1e6", "-1", "1.0", "9".repeat(129), null])("rejects noncanonical or oversized trade identity %j", async id => {
    await expect(readGopaxSourceHistory(input(), harness({ rows: [{ ...trade, id }] }).deps)).rejects.toMatchObject({ code: "invalid" });
  });
  it("allows the declared 128-digit native identity bound", async () => {
    const id = "9".repeat(128), r = await readGopaxSourceHistory(input(), harness({ rows: [{ ...trade, id }] }).deps);
    expect(r.records[0].tradeId).toBe(id); expect(r.nextPastmax).toBe(id);
  });
  it.each([
    [{ ...trade }, { ...trade }], [{ ...trade }, { ...trade, fee: "999" }],
    [{ ...trade, tradingPairName: "ETH-KRW" }], [{ ...trade, orderId: null }],
    [{ ...trade, price: "NaN" }], [{ ...trade, fee: { value: "1" } }],
  ].map(rows => ({ rows })))("rejects invalid identity, numeric shape or duplicate executions atomically", async ({ rows }) => {
    await expect(readGopaxSourceHistory(input(), harness({ rows }).deps)).rejects.toMatchObject({ code: "invalid" });
  });
  it.each([
    '[{"id":"1","id":"2","orderId":"3","tradingPairName":"BTC-KRW"}]',
    '[{"id":"1","orderId":"2","tradingPairName":"BTC-KRW","meta":{"__proto__":{"polluted":true}}}]',
    '[{"id":"1","orderId":"2","tradingPairName":"BTC-KRW","meta":{"constructor":42}}]',
    '{"data":[]}', 'null', '[null]', 'not json',
  ])("rejects malformed or unsafe native structure %j", async body => {
    await expect(readGopaxSourceHistory(input(), harness({ body }).deps)).rejects.toMatchObject({ code: "invalid" });
  });
  it.each([
    { symbol: "BTC/KRW" }, { symbol: "BTC-BTC" }, { pastmax: "01" }, { pastmax: -1 },
    { pastmax: "9".repeat(129) }, { deepSearch: true }, { latestmin: "1" }, { after: 123 },
    { url: "https://untrusted.invalid" }, { readOnlyConfirmation: false },
    { credentials: { apiKey: "synthetic-gopax-api-key", secret: "not-base64!" } },
    { credentials: { apiKey: "synthetic-gopax-api-key", secret, userId: "1" } },
  ])("rejects unsupported scope before budget and private dispatch %j", async patch => {
    const h = harness(); await expect(readGopaxSourceHistory(input(patch), h.deps)).rejects.toMatchObject({ code: "input" });
    expect(h.budget).not.toHaveBeenCalled(); expect(h.fetcher).not.toHaveBeenCalled();
  });
  it("rejects owner mismatch and exhausted budget before dispatch", async () => {
    const h = harness(); await expect(readGopaxSourceHistory(input({ ownerId: other }), h.deps)).rejects.toMatchObject({ code: "owner" });
    expect(h.budget).not.toHaveBeenCalled(); h.budget.mockResolvedValue({ ok: false });
    await expect(readGopaxSourceHistory(input(), h.deps)).rejects.toMatchObject({ code: "rate" }); expect(h.fetcher).not.toHaveBeenCalled();
  });
  it.each([secret, "synthetic-gopax-api-key"])("rejects reflected credentials in nested fields", async echoed => {
    await expect(readGopaxSourceHistory(input(), harness({ rows: [{ ...trade, meta: { value: echoed } }] }).deps)).rejects.toMatchObject({ code: "invalid" });
  });
  it.each([401, 403, 429, 500, 302])("sanitizes HTTP status %i and never retries", async status => {
    const h = harness({ status, body: `private diagnostic ${secret}` });
    const error = await readGopaxSourceHistory(input(), h.deps).catch(error => error);
    expect(error).toBeInstanceOf(Error); expect(error.message).not.toContain(secret); expect(h.calls).toHaveLength(1);
  });
  it("rejects an oversized page, declared body and streamed body without returning partial rows", async () => {
    for (const h of [harness({ rows: Array.from({ length: 101 }, (_, i) => ({ ...trade, id: String(i + 1) })) }), harness({ headers: { "content-length": "1048577" } }), harness({ body: " ".repeat(1048577) })]) {
      await expect(readGopaxSourceHistory(input(), h.deps)).rejects.toMatchObject({ code: "size" }); expect(h.calls).toHaveLength(1);
    }
  });
  it("rejects pre-aborted calls before the private request", async () => {
    const h = harness(), controller = new AbortController(); controller.abort();
    await expect(readGopaxSourceHistory(input(), { ...h.deps, signal: controller.signal })).rejects.toMatchObject({ code: "aborted" });
    expect(h.fetcher).not.toHaveBeenCalled();
  });
  it("cancels pending transport and clears temporary headers at timeout", async () => {
    vi.useFakeTimers(); const h = harness(); let init: RequestInit | undefined;
    h.fetcher.mockImplementation(async (_url, value) => { init = value; return new Promise<Response>(() => {}); });
    const outcome = readGopaxSourceHistory(input(), h.deps).catch(error => error);
    await vi.advanceTimersByTimeAsync(30_001);
    const error = await outcome; expect(error).toMatchObject({ code: "timeout" });
    expect(init?.signal?.aborted).toBe(true); expect(init?.headers).toEqual({});
  });
  it("binds source identity to app owner and API key while making no account-UID claim", async () => {
    const first = await readGopaxSourceHistory(input(), harness().deps);
    const second = await readGopaxSourceHistory(input({ ownerId: other }), { ...harness().deps, authenticatedOwnerId: other });
    const third = await readGopaxSourceHistory(input({ credentials: { apiKey: "synthetic-other-gopax-key", secret } }), harness().deps);
    expect(new Set([first, second, third].map(r => r.credentialFingerprint)).size).toBe(3);
    expect(first.source.accountOwnership).toBe("api-key-authenticated-not-independently-verified");
    expect(first.records[0].sourceId).toContain(first.credentialFingerprint);
  });
  it("revalidates projected values, native source, scope and metadata before JSON/CSV export", async () => {
    const original = await readGopaxSourceHistory(input(), harness().deps);
    const changes = [
      (r: typeof original) => { r.records[0].fee = "0"; },
      (r: typeof original) => { r.records[0].rawJson = r.records[0].rawJson.replace(trade.baseAmount, "999"); },
      (r: typeof original) => { r.records[0].jsonNumberPaths = ["/missing"]; },
      (r: typeof original) => { r.records[0].jsonNumberPaths = ["/feeAsset"]; },
      (r: typeof original) => { r.records[0].jsonNumberPaths = ["/id", "/id"]; },
      (r: typeof original) => { r.records[0].missingFields = ["fee"]; },
      (r: typeof original) => { r.scope.symbol = "ETH-KRW"; },
      (r: typeof original) => { r.nextPastmax = "1"; },
      (r: typeof original) => { r.recordsReceived = 0; },
      (r: typeof original) => { r.durationMs = 1; },
      (r: typeof original) => { Object.assign(r, { taxImport: true }); },
    ];
    for (const change of changes) {
      const r = structuredClone(original); change(r);
      expect(gopaxSourceHistoryResultSchema.safeParse(r).success).toBe(false);
      expect(() => gopaxSourceHistoryJson(r)).toThrow(); expect(() => gopaxSourceHistoryCsv(r)).toThrow();
    }
  });
  it.each(["apiKey", "access_token", "signature", "privateKey"])("rejects nested sensitive field %s rather than silently dropping source evidence", async field => {
    await expect(readGopaxSourceHistory(input(), harness({ rows: [{ ...trade, meta: { [field]: "provider-value" } }] }).deps)).rejects.toMatchObject({ code: "invalid" });
  });
  it("rejects a signing value echoed through an otherwise unrelated source field", async () => {
    const h = harness();
    h.fetcher.mockImplementation(async (_url, init) => new Response(JSON.stringify([{ ...trade, note: new Headers(init?.headers).get("signature") }])));
    await expect(readGopaxSourceHistory(input(), h.deps)).rejects.toMatchObject({ code: "invalid" });
  });
  it("preserves UTF8 source text across response chunk boundaries", async () => {
    const h = harness(), body = JSON.stringify([{ ...trade, note: "고팍스 체결 원문" }]), bytes = new TextEncoder().encode(body);
    let offset = 0;
    h.fetcher.mockImplementation(async () => new Response(new ReadableStream<Uint8Array>({ pull(controller) { if (offset === bytes.length) controller.close(); else controller.enqueue(bytes.slice(offset, ++offset)); } })));
    const r = await readGopaxSourceHistory(input(), h.deps);
    expect(JSON.parse(r.records[0].rawJson).note).toBe("고팍스 체결 원문"); expect(r.providerBytes).toBe(bytes.length);
  });
  it("cancels a pending body stream on caller abort", async () => {
    const h = harness(), controller = new AbortController(), cancel = vi.fn();
    h.fetcher.mockImplementation(async () => new Response(new ReadableStream<Uint8Array>({ cancel })));
    const outcome = readGopaxSourceHistory(input(), { ...h.deps, signal: controller.signal }).catch(error => error);
    await vi.waitFor(() => expect(h.fetcher).toHaveBeenCalledOnce()); controller.abort();
    expect(await outcome).toMatchObject({ code: "aborted" }); await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
  });

  it.each(["2000-01-01T00:00:00Z", "2035-01-01T00:00:00Z", "2026-08-01T09:00:00+09:00"])("retains timestamp %s as unverified source text rather than enforcing an inferred calendar window", async timestamp => {
    const r = await readGopaxSourceHistory(input(), harness({ rows: [{ ...trade, timestamp }] }).deps);
    expect(r.records[0].sourceTimeRaw).toBe(timestamp);
    expect(JSON.parse(r.records[0].rawJson).timestamp).toBe(timestamp);
    expect(r.timeBasis).toBe("source-time-unverified"); expect(r.dateFilter).toBe("not-applied");
    expect(r.coverage).toBe("incomplete"); expect(r.providerHasMore).toBeNull();
  });
  it.each([NaN, NOW - 1, NOW + 30_000, Number.MAX_SAFE_INTEGER + 1])("refuses signing when the clock changes unsafely to %j", async signedAt => {
    const h = harness(), now = vi.fn().mockReturnValueOnce(NOW).mockReturnValueOnce(NOW).mockReturnValue(signedAt);
    await expect(readGopaxSourceHistory(input(), { ...h.deps, now })).rejects.toMatchObject({ code: "timeout" });
    expect(h.fetcher).not.toHaveBeenCalled();
  });

  it("rejects an expanded source result above 2MB even when its response fits the 1MB bound", async () => {
    const rows = Array.from({ length: 100 }, (_, index) => ({ ...trade, id: String(index + 1), note: '\"'.repeat(4_830) }));
    const body = JSON.stringify(rows);
    expect(Buffer.byteLength(body)).toBeLessThan(1_000_000);
    const outcome = await readGopaxSourceHistory(input(), harness({ body }).deps).then(result => ({ bytes: Buffer.byteLength(JSON.stringify(result)) }), error => ({ code: error.code }));
    expect(outcome).toEqual({ code: "size" });
  });

});
