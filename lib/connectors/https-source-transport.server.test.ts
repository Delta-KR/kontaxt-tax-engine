import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { IncomingHttpHeaders, IncomingMessage } from "node:http";
import { brotliCompressSync, deflateSync, gzipSync } from "node:zlib";
import { fetchSourceHttps, fetchNdaxSourceHttps } from "./https-source-transport.server";
import { readSpotHistoryRaw, type SpotHistoryAdapter } from "./spot-history.server";

const { requestMock } = vi.hoisted(() => ({ requestMock: vi.fn() }));
vi.mock("node:https", () => ({ request: requestMock }));

const TARGET = "https://api.huobi.pro/v1/order/matchresults?AccessKeyId=synthetic-api-key&Signature=synthetic-signature";
const MAX_BYTES = 3 * 1024 * 1024;
class TestResponse extends PassThrough {
  statusCode = 200;
  headers: IncomingHttpHeaders = {};
  complete = false;
  finish(body: string | Buffer = "") { this.complete = true; this.end(body); }
}
class TestRequest extends EventEmitter {
  destroyed = false;
  destroy = vi.fn(() => { this.destroyed = true; return this; });
  end = vi.fn<(body?: string) => void>();
}
function transport(options: {
  body?: string | Buffer;
  status?: number;
  headers?: IncomingHttpHeaders;
  automaticHeaders?: boolean;
  automaticBody?: boolean;
} = {}) {
  const response = new TestResponse();
  response.statusCode = options.status ?? 200;
  response.headers = options.headers ?? {};
  const request = new TestRequest();
  let receive!: (response: IncomingMessage) => void;
  const sendHeaders = () => receive(response as unknown as IncomingMessage);
  request.end.mockImplementation(() => {
    if (options.automaticHeaders !== false) queueMicrotask(() => {
      sendHeaders();
      if (options.automaticBody !== false) queueMicrotask(() => response.finish(options.body ?? "[]"));
    });
  });
  requestMock.mockImplementation((_url, _options, callback) => {
    receive = callback;
    return request;
  });
  return { response, request, sendHeaders };
}
beforeEach(() => { requestMock.mockReset(); });
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

describe("native source HTTPS transport", () => {
  it("uses verified TLS with an isolated agent and never invokes global/Next fetch", async () => {
    const patchedFetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Next fetch must not run"));
    const fixture = transport({ body: '{"id":"exact"}' });
    const result = await fetchSourceHttps(TARGET, { method: "POST", headers: { "X-API-KEY": "synthetic-api-key" }, body: "symbol=BTCUSDT", cache: "no-store" });
    expect(await result.text()).toBe('{"id":"exact"}');
    expect(requestMock).toHaveBeenCalledWith(new URL(TARGET), expect.objectContaining({
      method: "POST", agent: false, rejectUnauthorized: true, maxHeaderSize: 32_768,
      headers: { "x-api-key": "synthetic-api-key", "accept-encoding": "identity" },
    }), expect.any(Function));
    expect(fixture.request.end).toHaveBeenCalledWith("symbol=BTCUSDT");
    expect(patchedFetch).not.toHaveBeenCalled();
  });

  it.each([
    "http://api.huobi.pro/history", "https://name:secret@api.huobi.pro/history",
    "https://api.huobi.pro:8443/history", "https://api.huobi.pro/history#fragment",
  ])("rejects invalid transport URL %s without dispatch", async value => {
    await expect(fetchSourceHttps(value)).rejects.toMatchObject({ code: "transport" });
    expect(requestMock).not.toHaveBeenCalled();
  });
  it("rejects unsupported methods/body types and excessive request bodies", async () => {
    for (const init of [{ method: "DELETE" }, { body: new Uint8Array([1]) }, { body: "x".repeat(32_769) }])
      await expect(fetchSourceHttps(TARGET, init)).rejects.toMatchObject({ code: "transport" });
    expect(requestMock).not.toHaveBeenCalled();
  });
  it("rejects redirects before reading their body or following Location", async () => {
    const fixture = transport({ status: 302, headers: { location: "https://elsewhere.example" }, automaticBody: false });
    await expect(fetchSourceHttps(TARGET)).rejects.toMatchObject({ code: "transport" });
    expect(requestMock).toHaveBeenCalledTimes(1);
    expect(fixture.request.destroyed).toBe(true);
    expect(fixture.response.destroyed).toBe(true);
  });
  it.each(["99999999", "not-a-length"])("rejects invalid or oversized Content-Length %s", async length => {
    const fixture = transport({ headers: { "content-length": length }, automaticBody: false });
    await expect(fetchSourceHttps(TARGET)).rejects.toMatchObject({ code: "size" });
    expect(fixture.response.destroyed).toBe(true);
  });
  it("caps an undeclared streamed response and destroys the native request", async () => {
    const fixture = transport({ body: Buffer.alloc(MAX_BYTES + 1) });
    const result = await fetchSourceHttps(TARGET);
    await expect(result.text()).rejects.toMatchObject({ code: "size" });
    expect(fixture.request.destroyed).toBe(true);
    expect(fixture.response.destroyed).toBe(true);
  });
  it("keeps source data paused until read and cancels the socket when the consumer stops", async () => {
    const fixture = transport({ automaticBody: false });
    const result = await fetchSourceHttps(TARGET);
    fixture.response.write(Buffer.from("first"));
    expect(fixture.response.readableFlowing).toBe(false);
    expect(fixture.response.readableLength).toBe(5);
    const reader = result.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("first");
    expect(fixture.response.readableFlowing).toBe(false);
    await reader.cancel();
    expect(fixture.request.destroyed).toBe(true);
    expect(fixture.response.destroyed).toBe(true);
  });
  it.each([
    ["gzip", gzipSync], ["deflate", deflateSync], ["br", brotliCompressSync],
  ] as const)("decodes %s without retaining stale encoded-length metadata", async (encoding, compress) => {
    const payload = compress(Buffer.from('{"text":"가나다"}'));
    transport({ body: payload, headers: { "content-encoding": encoding, "content-length": String(payload.length) } });
    const result = await fetchSourceHttps(TARGET);
    expect(await result.text()).toBe('{"text":"가나다"}');
    expect(result.headers.has("content-encoding")).toBe(false);
    expect(result.headers.has("content-length")).toBe(false);
  });
  it("caps decompressed bytes even when the compressed body is small", async () => {
    const compressed = gzipSync(Buffer.alloc(MAX_BYTES + 1));
    expect(compressed.byteLength).toBeLessThan(10_000);
    const fixture = transport({ body: compressed, headers: { "content-encoding": "gzip" } });
    const result = await fetchSourceHttps(TARGET);
    await expect(result.text()).rejects.toMatchObject({ code: "size" });
    expect(fixture.request.destroyed).toBe(true);
  });
  it("sanitizes compressed-body and socket failures without request details", async () => {
    const fixture = transport({ automaticHeaders: false });
    const pending = fetchSourceHttps(TARGET);
    fixture.request.emit("error", new Error(TARGET + " synthetic-secret"));
    await expect(pending).rejects.toMatchObject({ code: "unavailable", message: "Source HTTPS request could not be completed." });
    transport({ body: "not-gzip", headers: { "content-encoding": "gzip" } });
    const result = await fetchSourceHttps(TARGET);
    const failure = await result.text().catch(error => error);
    expect(failure).toMatchObject({ code: "unavailable", message: "Source HTTPS request could not be completed." });
    expect(failure.cause).toBeUndefined();
  });
  it("rejects unsupported encodings and incomplete native responses", async () => {
    transport({ headers: { "content-encoding": "unknown" }, automaticBody: false });
    await expect(fetchSourceHttps(TARGET)).rejects.toMatchObject({ code: "transport" });
    const fixture = transport({ automaticBody: false });
    const result = await fetchSourceHttps(TARGET);
    fixture.response.emit("aborted");
    await expect(result.text()).rejects.toMatchObject({ code: "unavailable" });
  });
  it("handles empty successful responses and exposes error statuses for the caller", async () => {
    transport({ body: "" });
    expect(await (await fetchSourceHttps(TARGET)).text()).toBe("");
    transport({ status: 204, automaticBody: false });
    expect((await fetchSourceHttps(TARGET)).body).toBeNull();
    transport({ status: 401, body: "denied" });
    const denied = await fetchSourceHttps(TARGET);
    expect(denied.status).toBe(401);
    await denied.body!.cancel();
  });
  it("aborts before dispatch, while awaiting headers, and while reading a body", async () => {
    const controller = new AbortController(); controller.abort();
    await expect(fetchSourceHttps(TARGET, { signal: controller.signal })).rejects.toMatchObject({ code: "timeout" });
    expect(requestMock).not.toHaveBeenCalled();
    const waiting = transport({ automaticHeaders: false });
    const pendingController = new AbortController();
    const pending = fetchSourceHttps(TARGET, { signal: pendingController.signal });
    pendingController.abort();
    await expect(pending).rejects.toMatchObject({ code: "timeout" });
    expect(waiting.request.destroyed).toBe(true);
    const streaming = transport({ automaticBody: false });
    const streamController = new AbortController();
    const response = await fetchSourceHttps(TARGET, { signal: streamController.signal });
    streamController.abort();
    await expect(response.text()).rejects.toMatchObject({ code: "timeout" });
    expect(streaming.response.destroyed).toBe(true);
  });
  it("enforces an absolute eight-second timeout and cleans up after a successful response", async () => {
    vi.useFakeTimers();
    const waiting = transport({ automaticHeaders: false });
    const pending = expect(fetchSourceHttps(TARGET)).rejects.toMatchObject({ code: "timeout" });
    await vi.advanceTimersByTimeAsync(8_000); await pending;
    expect(waiting.request.destroyed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    transport({ body: "[]" });
    const response = await fetchSourceHttps(TARGET);
    expect(await response.text()).toBe("[]");
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("generic reader default transport", () => {
  it("routes a signed private history URL through native HTTPS while retaining result/error contracts", async () => {
    const patchedFetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Next fetch must not run"));
    transport({ body: "[]" });
    let adapter: SpotHistoryAdapter;
    const createAdapter = async () => {
      adapter = {
        has: { spot: true, fetchMyTrades: true }, requiredCredentials: { apiKey: true, secret: true }, options: {},
        parseJson: JSON.parse,
        handleRestResponse: async response => adapter.parseJson(await response.text()),
        loadMarkets: async () => undefined, market: () => ({ symbol: "BTC/USDT", spot: true }),
        fetch: async () => { throw new Error("Not installed"); },
        fetchMyTrades: async () => adapter.fetch("https://api.phemex.com/exchange/spot/order/trades?symbol=sBTCUSDT&signature=synthetic", "GET"),
      };
      return adapter;
    };
    const input = { ownerId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", exchangeSlug: "phemex", symbol: "BTC/USDT", startDate: "2026-09-08", endDate: "2026-09-08", credentials: { apiKey: "synthetic-api-key", secret: "synthetic-secret" }, readOnlyConfirmation: true };
    const dependencies = { createAdapter, now: () => Date.parse("2026-09-09T00:00:00Z"), requestBudget: async () => ({ ok: true }) };
    const result = await readSpotHistoryRaw(input, dependencies);
    expect(result.records).toEqual([]);
    expect(result.taxImport).toBe(false);
    expect(requestMock).toHaveBeenCalledTimes(1);
    expect(patchedFetch).not.toHaveBeenCalled();
    transport({ status: 302, automaticBody: false });
    await expect(readSpotHistoryRaw(input, dependencies)).rejects.toMatchObject({ code: "transport" });
    transport({ headers: { "content-length": "99999999" }, automaticBody: false });
    await expect(readSpotHistoryRaw(input, dependencies)).rejects.toMatchObject({ code: "size" });
  });
});

describe("NDAX fixed TLS gateway", () => {
  it("permits only the two declared read paths on the documented origin", async () => {
    for (const path of ["GetInstruments", "GetAccountTrades"]) {
      transport(); const url=`https://api.ndax.io:8443/AP/${path}?OMSId=1`;
      const response=await fetchNdaxSourceHttps(url); expect(await response.text()).toBe("[]");
      expect(requestMock).toHaveBeenLastCalledWith(new URL(url),expect.objectContaining({method:"GET",rejectUnauthorized:true,agent:false}),expect.any(Function));
    }
  });
  it.each([
    "https://api.ndax.io/AP/GetAccountTrades", "https://api.ndax.io:8444/AP/GetAccountTrades",
    "https://elsewhere.test:8443/AP/GetAccountTrades", "https://api.ndax.io:8443/AP/SendOrder",
    "https://api.ndax.io:8443/AP/AuthenticateUser", "https://user:secret@api.ndax.io:8443/AP/GetAccountTrades",
    "https://api.ndax.io:8443/AP/GetAccountTrades#fragment",
  ])("rejects a different target %s", async url => {
    await expect(fetchNdaxSourceHttps(url)).rejects.toMatchObject({code:"transport"});expect(requestMock).not.toHaveBeenCalled();
  });
  it("does not grant non-default port access to other source callers", async () => {
    await expect(fetchSourceHttps("https://api.ndax.io:8443/AP/GetAccountTrades")).rejects.toMatchObject({code:"transport"});
    await expect(fetchNdaxSourceHttps("https://api.ndax.io:8443/AP/GetAccountTrades",{method:"POST"})).rejects.toMatchObject({code:"transport"});
    await expect(fetchNdaxSourceHttps("https://api.ndax.io:8443/AP/GetAccountTrades",{body:""})).rejects.toMatchObject({code:"transport"});
    expect(requestMock).not.toHaveBeenCalled();
  });
});
