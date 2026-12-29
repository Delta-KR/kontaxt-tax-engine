import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { IncomingMessage, IncomingHttpHeaders } from "node:http";
import { fetchBitstampSourceHttps, HttpsSourceTransportError } from "./https-source-transport.server";

const { requestMock } = vi.hoisted(() => ({ requestMock: vi.fn() }));
vi.mock("node:https", () => ({ request: requestMock }));
const TARGET = "https://www.bitstamp.net/api/v2/user_transactions/btcusd/";
const MAX_BYTES = 3 * 1024 * 1024;
const INIT = { method: "POST", body: "limit=100&offset=0", headers: { "X-Auth": "BITSTAMP synthetic-key" } };
class TestResponse extends PassThrough {
  statusCode = 200;
  headers: IncomingHttpHeaders = {};
  rawHeaders: string[] = [];
  complete = false;
  finish(body: Buffer | string = "") { this.complete = true; this.end(body); }
}
class TestRequest extends EventEmitter {
  destroyed = false;
  destroy = vi.fn(() => { this.destroyed = true; return this; });
  end = vi.fn<(body?: string) => void>();
}
function transport(options: {
  body?: Buffer | string; status?: number; headers?: IncomingHttpHeaders; rawHeaders?: string[];
  automaticHeaders?: boolean; automaticBody?: boolean;
} = {}) {
  const response = new TestResponse();
  response.statusCode = options.status ?? 200;
  response.headers = options.headers ?? { "content-type": "application/json" };
  response.rawHeaders = options.rawHeaders ?? Object.entries(response.headers).flatMap(([name, value]) =>
    Array.isArray(value) ? value.flatMap(item => [name, item]) : value === undefined ? [] : [name, value]);
  const request = new TestRequest();
  let receive!: (response: IncomingMessage) => void;
  const sendHeaders = () => receive(response as unknown as IncomingMessage);
  request.end.mockImplementation(() => {
    if (options.automaticHeaders !== false) queueMicrotask(() => {
      sendHeaders();
      if (options.automaticBody !== false) queueMicrotask(() => response.finish(options.body ?? "[]"));
    });
  });
  requestMock.mockImplementation((_url, _options, callback) => { receive = callback; return request; });
  return { request, response, sendHeaders };
}
function fetchSigned(verifyResponse: (headers: readonly string[], body: Uint8Array) => void = vi.fn(), init: RequestInit = INIT) {
  return fetchBitstampSourceHttps(TARGET, init, { verifyResponse });
}
beforeEach(() => requestMock.mockReset());
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

describe("Bitstamp signed native HTTPS response", () => {
  it("pins TLS and passes exact raw headers and original bytes before exposing a Response", async () => {
    const patchedFetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("must not run"));
    const rawHeaders = ["cOnTent-Type", "application/json; charset=UTF-8", "X-Server-Auth-Signature", "synthetic-signature"];
    const bytes = Buffer.from('\uFEFF[{"text":"한글","rate":0.000000000000000001}]');
    const fixture = transport({ automaticBody: false, rawHeaders, headers: { "content-type": rawHeaders[1], "x-server-auth-signature": rawHeaders[3] } });
    const verify = vi.fn((headers: readonly string[], body: Uint8Array) => {
      expect(headers).toEqual(rawHeaders);
      expect(Buffer.from(body)).toEqual(bytes);
      expect(Object.isFrozen(headers)).toBe(true);
    });
    let exposed = false;
    const pending = fetchSigned(verify).then(response => { exposed = true; return response; });
    await Promise.resolve();
    const split = bytes.indexOf(Buffer.from("한")) + 1;
    fixture.response.write(bytes.subarray(0, split)); // Split a multi-byte character.
    fixture.response.write(bytes.subarray(split, split + 1));
    await Promise.resolve();
    expect(exposed).toBe(false); expect(verify).not.toHaveBeenCalled();
    fixture.response.finish(bytes.subarray(split + 1));
    const result = await pending;
    expect(Buffer.from(await result.arrayBuffer())).toEqual(bytes);
    expect(verify).toHaveBeenCalledTimes(1);
    expect(requestMock).toHaveBeenCalledWith(new URL(TARGET), expect.objectContaining({
      method: "POST", agent: false, rejectUnauthorized: true, maxHeaderSize: 32_768,
      headers: { "x-auth": "BITSTAMP synthetic-key", "accept-encoding": "identity" },
    }), expect.any(Function));
    expect(fixture.request.end).toHaveBeenCalledWith(INIT.body);
    expect(patchedFetch).not.toHaveBeenCalled();
  });

  it("does not decode invalid UTF-8 before verification or alter verified bytes", async () => {
    const bytes = Buffer.from([0xef, 0xbb, 0xbf, 0x7b, 0xff, 0xc0, 0xaf, 0x7d]);
    transport({ body: bytes });
    const verify = vi.fn((_headers: readonly string[], body: Uint8Array) => {
      expect(Buffer.from(body)).toEqual(bytes);
      body.fill(0); // A verifier cannot mutate the subsequently exposed bytes.
    });
    const result = await fetchSigned(verify);
    const body = new Uint8Array(await result.arrayBuffer());
    expect(Buffer.from(body)).toEqual(bytes);
    expect(() => new TextDecoder("utf-8", { fatal: true }).decode(body)).toThrow();
  });

  it.each(["Content-Type", "X-Server-Auth-Signature"])("lets the verifier reject duplicate %s before Response construction", async name => {
    const raw = [name, "first", name.toLowerCase(), "second"];
    const fixture = transport({ rawHeaders: raw });
    const verify = vi.fn((headers: readonly string[]) => {
      expect(headers).toEqual(raw);
      throw new Error("synthetic-signature duplicate secret");
    });
    const failure = await fetchSigned(verify).catch(error => error);
    expect(failure).toBeInstanceOf(HttpsSourceTransportError);
    expect(failure).toMatchObject({ code: "transport", message: "Source HTTPS request could not be completed." });
    expect(failure.cause).toBeUndefined();
    expect(JSON.stringify(failure)).not.toMatch(/synthetic-signature|secret/);
    expect(fixture.request.destroyed).toBe(true); expect(fixture.response.destroyed).toBe(true);
  });

  it.each([undefined, "bad signature", new Error("signed URL synthetic-secret")])("sanitizes any verifier exception (%s)", async thrown => {
    transport();
    const failure = await fetchSigned(() => { throw thrown; }).catch(error => error);
    expect(failure).toMatchObject({ code: "transport", message: "Source HTTPS request could not be completed." });
    expect(failure.cause).toBeUndefined();
  });

  it.each([
    "http://www.bitstamp.net/api/v2/user_transactions/btcusd/",
    "https://bitstamp.net/api/v2/user_transactions/btcusd/",
    "https://www.bitstamp.net.evil.test/api/v2/user_transactions/btcusd/",
    "https://www.bitstamp.net:8443/api/v2/user_transactions/btcusd/",
    "https://name:secret@www.bitstamp.net/api/v2/user_transactions/btcusd/",
    "https://www.bitstamp.net/api/v2/user_transactions/btcusd/#fragment",
    "https://www.bitstamp.net/api/v2/user_transactions/btcusd/?limit=100",
    "https://www.bitstamp.net/api/v2/user_transactions/",
    "https://www.bitstamp.net/api/v2/buy/btcusd/",
    "https://www.bitstamp.net/api/v2/user_transactions/btc%2fusd/",
    "https://www.bitstamp.net/api/v2/user_transactions/BTCUSD/",
  ])("rejects an unapproved target %s without dispatch", async target => {
    await expect(fetchBitstampSourceHttps(target, INIT, { verifyResponse: vi.fn() })).rejects.toMatchObject({ code: "transport" });
    expect(requestMock).not.toHaveBeenCalled();
  });
  it.each([
    {}, { method: "GET" }, { method: "DELETE" }, { method: "POST", body: new Uint8Array([1]) },
    { method: "POST", body: "x".repeat(32_769) },
    { method: "POST", headers: { "Accept-Encoding": "gzip" } },
    { method: "POST", headers: { Host: "evil.test" } },
  ])("rejects invalid request options without dispatch", async init => {
    await expect(fetchSigned(vi.fn(), init as RequestInit)).rejects.toMatchObject({ code: "transport" });
    expect(requestMock).not.toHaveBeenCalled();
  });
  it("requires a verifier at runtime", async () => {
    await expect(fetchBitstampSourceHttps(TARGET, INIT, {} as never)).rejects.toMatchObject({ code: "transport" });
    expect(requestMock).not.toHaveBeenCalled();
  });

  it.each(["gzip", "br", "deflate", "unknown", "identity, identity"])("rejects Content-Encoding %s without decoding or verifying", async encoding => {
    const verify = vi.fn();
    const fixture = transport({ headers: { "content-encoding": encoding } });
    await expect(fetchSigned(verify)).rejects.toMatchObject({ code: "transport" });
    expect(verify).not.toHaveBeenCalled(); expect(fixture.response.destroyed).toBe(true);
  });
  it("rejects duplicate identity encoding or content length even if Node headers hide the duplicate", async () => {
    for (const name of ["Content-Encoding", "Content-Length"]) {
      const value = name === "Content-Length" ? "2" : "identity";
      transport({ rawHeaders: [name, value, name.toLowerCase(), value] });
      await expect(fetchSigned()).rejects.toMatchObject({ code: "transport" });
    }
  });
  it("supports a single explicit identity encoding", async () => {
    transport({ body: "[]", headers: { "content-encoding": "Identity" } });
    expect(await (await fetchSigned()).text()).toBe("[]");
  });
  it.each([301, 302, 307, 308])("rejects redirect status %i without following or verifying", async status => {
    const verify = vi.fn();
    transport({ status, headers: { location: "https://elsewhere.test" } });
    await expect(fetchSigned(verify)).rejects.toMatchObject({ code: "transport" });
    expect(verify).not.toHaveBeenCalled(); expect(requestMock).toHaveBeenCalledTimes(1);
  });
  it.each(["99999999", "not-a-length"])("rejects invalid/oversized declared length %s", async value => {
    const verify = vi.fn(); transport({ headers: { "content-length": value } });
    await expect(fetchSigned(verify)).rejects.toMatchObject({ code: "size" }); expect(verify).not.toHaveBeenCalled();
  });
  it("rejects mismatched declared byte length", async () => {
    const verify = vi.fn(); transport({ body: "[]", headers: { "content-length": "3" } });
    await expect(fetchSigned(verify)).rejects.toMatchObject({ code: "transport" }); expect(verify).not.toHaveBeenCalled();
  });
  it("accepts exactly 3 MiB but rejects streamed bytes beyond the cap before verification", async () => {
    transport({ body: Buffer.alloc(MAX_BYTES) });
    const verify = vi.fn((_headers: readonly string[], bytes: Uint8Array) => expect(bytes.byteLength).toBe(MAX_BYTES));
    expect((await (await fetchSigned(verify)).arrayBuffer()).byteLength).toBe(MAX_BYTES);
    const oversizedVerify = vi.fn(); const fixture = transport({ body: Buffer.alloc(MAX_BYTES + 1) });
    await expect(fetchSigned(oversizedVerify)).rejects.toMatchObject({ code: "size" });
    expect(oversizedVerify).not.toHaveBeenCalled(); expect(fixture.request.destroyed).toBe(true);
  });
  it.each([204, 205, 400, 401, 429, 500])("authenticates status %i including empty and error responses", async status => {
    transport({ status, body: "" }); const verify = vi.fn();
    const result = await fetchSigned(verify);
    expect(result.status).toBe(status); expect(verify).toHaveBeenCalledTimes(1);
    expect(await result.text()).toBe("");
  });
  it("rejects unexpected bytes for a no-content status", async () => {
    transport({ status: 204, body: "[]" });
    await expect(fetchSigned()).rejects.toMatchObject({ code: "transport" });
  });

  it("aborts before dispatch and while waiting for headers", async () => {
    const controller = new AbortController(); controller.abort();
    await expect(fetchSigned(vi.fn(), { ...INIT, signal: controller.signal })).rejects.toMatchObject({ code: "timeout" });
    expect(requestMock).not.toHaveBeenCalled();
    const fixture = transport({ automaticHeaders: false }); const controller2 = new AbortController();
    const verify = vi.fn(); const pending = fetchSigned(verify, { ...INIT, signal: controller2.signal });
    controller2.abort();
    await expect(pending).rejects.toMatchObject({ code: "timeout" });
    fixture.sendHeaders(); expect(fixture.response.destroyed).toBe(true);
    expect(fixture.request.destroyed).toBe(true); expect(verify).not.toHaveBeenCalled();
  });
  it("aborts a partial response without authenticating or exposing it", async () => {
    const fixture = transport({ automaticBody: false }); const controller = new AbortController();
    const verify = vi.fn(); const pending = fetchSigned(verify, { ...INIT, signal: controller.signal });
    await Promise.resolve(); fixture.response.write(Buffer.from("partial")); controller.abort();
    await expect(pending).rejects.toMatchObject({ code: "timeout" });
    expect(verify).not.toHaveBeenCalled(); expect(fixture.response.destroyed).toBe(true);
  });
  it("honors a synchronous abort during verification", async () => {
    transport(); const controller = new AbortController();
    await expect(fetchSigned(() => controller.abort(), { ...INIT, signal: controller.signal })).rejects.toMatchObject({ code: "timeout" });
  });
  it("enforces an absolute 8-second body deadline and removes the abort listener on success", async () => {
    vi.useFakeTimers();
    const fixture = transport({ automaticBody: false }); const verify = vi.fn();
    const pending = expect(fetchSigned(verify)).rejects.toMatchObject({ code: "timeout" });
    await Promise.resolve(); fixture.response.write(Buffer.from("part"));
    await vi.advanceTimersByTimeAsync(8_000); await pending;
    expect(verify).not.toHaveBeenCalled(); expect(fixture.request.destroyed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    transport(); const controller = new AbortController(); const remove = vi.spyOn(controller.signal, "removeEventListener");
    const result = await fetchSigned(vi.fn(), { ...INIT, signal: controller.signal });
    expect(remove).toHaveBeenCalledWith("abort", expect.any(Function)); expect(vi.getTimerCount()).toBe(0);
    controller.abort(); expect(await result.text()).toBe("[]");
  });
  it.each(["socket", "body", "aborted", "incomplete"])("sanitizes %s failures without invoking verification", async kind => {
    const fixture = transport({ automaticBody: false }); const verify = vi.fn();
    const pending = fetchSigned(verify); await Promise.resolve();
    if (kind === "socket") fixture.request.emit("error", new Error("synthetic request signature"));
    if (kind === "body") fixture.response.emit("error", new Error("synthetic response signature"));
    if (kind === "aborted") fixture.response.emit("aborted");
    if (kind === "incomplete") fixture.response.emit("close");
    const failure = await pending.catch(error => error);
    expect(failure).toMatchObject({ code: "unavailable", message: "Source HTTPS request could not be completed." });
    expect(failure.cause).toBeUndefined(); expect(verify).not.toHaveBeenCalled();
    expect(fixture.request.destroyed).toBe(true);
  });
});
