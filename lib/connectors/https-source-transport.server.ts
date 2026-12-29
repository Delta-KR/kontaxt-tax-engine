import "server-only";
import { request as httpsRequest } from "node:https";
import type { ClientRequest, IncomingMessage } from "node:http";
import type { Readable, Transform } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";

const TIMEOUT_MS = 8_000;
const MAX_BODY_BYTES = 3 * 1024 * 1024;

export class HttpsSourceTransportError extends Error {
  constructor(readonly code: "transport" | "size" | "timeout" | "unavailable") {
    // Native socket, TLS and zlib errors can contain request details. Never retain
    // them as the message or cause of an error crossing the transport boundary.
    super("Source HTTPS request could not be completed.");
    this.name = "HttpsSourceTransportError";
  }
}

/** Internal source transport. The caller must enforce its provider host allowlist.
 * Uses node:https directly: Next's patched fetch records signed query strings in
 * fetch metrics/spans even for no-store requests. No redirects or shared agent.
 * Both compressed and decoded bytes are bounded; the consumer controls reads. */
export async function fetchSourceHttps(value: string, init: RequestInit = {}): Promise<Response> {
  return requestSourceHttps(value, init, false);
}

/** NDAX documents its REST gateway on this one non-default TLS origin. */
export async function fetchNdaxSourceHttps(value: string, init: RequestInit = {}): Promise<Response> {
  let url: URL;
  try { url = new URL(value); } catch { throw new HttpsSourceTransportError("transport"); }
  if (url.origin !== "https://api.ndax.io:8443" ||
      !["/AP/GetInstruments", "/AP/GetAccountTrades"].includes(url.pathname) ||
      (init.method ?? "GET") !== "GET" || init.body !== undefined)
    throw new HttpsSourceTransportError("transport");
  return requestSourceHttps(value, init, true);
}

type VerifyResponse = (rawHeaders: readonly string[], body: Uint8Array) => void;

/** Bitstamp signs the original response bytes and exact Content-Type value.
 * Buffer this bounded private response and authenticate it before exposing any
 * body. No decoding, decompression, redirects, or patched fetch is involved. */
export async function fetchBitstampSourceHttps(
  value: string,
  init: RequestInit,
  options: { verifyResponse: VerifyResponse },
): Promise<Response> {
  try {
    const url = new URL(value);
    const headers = new Headers(init.headers);
    if (url.origin !== "https://www.bitstamp.net" || url.search ||
        !/^\/api\/v2\/user_transactions\/[a-z0-9][a-z0-9_-]{0,127}\/$/.test(url.pathname) ||
        init.method !== "POST" || typeof options?.verifyResponse !== "function" ||
        (headers.has("host") && headers.get("host") !== "www.bitstamp.net") ||
        (headers.has("accept-encoding") && headers.get("accept-encoding") !== "identity"))
      throw new Error();
  } catch {
    throw new HttpsSourceTransportError("transport");
  }
  return requestSourceHttps(value, init, false, options.verifyResponse);
}

async function requestSourceHttps(value: string, init: RequestInit, ndaxOrigin: boolean, verifyResponse?: VerifyResponse): Promise<Response> {
  let url: URL;
  let headers: Record<string, string>;
  const method = init.method ?? "GET";
  try {
    url = new URL(value);
    if (url.protocol !== "https:" || (url.port && !ndaxOrigin) || url.username || url.password || url.hash ||
        !["GET", "POST"].includes(method) ||
        (init.body !== undefined && (typeof init.body !== "string" || init.body.length > 32_768))) {
      throw new Error();
    }
    headers = Object.fromEntries(new Headers(init.headers));
    // Most source responses are small JSON. Still decode supported encodings if
    // a provider sends one, as the previous fetch transport did.
    headers["accept-encoding"] ??= "identity";
  } catch {
    throw new HttpsSourceTransportError("transport");
  }
  if (init.signal?.aborted) throw new HttpsSourceTransportError("timeout");

  return new Promise<Response>((resolve, reject) => {
    let request: ClientRequest | undefined;
    let response: IncomingMessage | undefined;
    let source: Readable | undefined;
    let decoderStream: Transform | undefined;
    let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
    let settled = false;
    let finished = false;
    let wireBytes = 0;
    let decodedBytes = 0;
    const cleanup = () => {
      clearTimeout(timer);
      init.signal?.removeEventListener("abort", onAbort);
    };
    const destroy = () => {
      if (decoderStream) response?.unpipe(decoderStream);
      source?.destroy();
      response?.destroy();
      request?.destroy();
    };
    const fail = (code: HttpsSourceTransportError["code"]) => {
      if (finished) return;
      finished = true;
      cleanup();
      const error = new HttpsSourceTransportError(code);
      if (settled) controller?.error(error);
      else reject(error);
      destroy();
    };
    const onAbort = () => fail("timeout");
    const timer = setTimeout(onAbort, TIMEOUT_MS);
    init.signal?.addEventListener("abort", onAbort, { once: true });

    try {
      request = httpsRequest(url, {
        method,
        headers,
        agent: false,
        rejectUnauthorized: true,
        maxHeaderSize: 32_768,
      }, (incoming) => {
        response = incoming;
        // The request could have been aborted while headers were being delivered.
        if (finished) { incoming.destroy(); return; }
        incoming.on("error", () => fail("unavailable"));
        incoming.on("aborted", () => fail("unavailable"));
        incoming.on("close", () => {
          if (!incoming.complete) fail("unavailable");
        });
        const status = incoming.statusCode;
        if (!status || status < 200 || status > 599 || (status >= 300 && status < 400)) {
          fail("transport"); return;
        }
        const declared = incoming.headers["content-length"];
        if (declared !== undefined &&
            (typeof declared !== "string" || !/^\d+$/.test(declared) || Number(declared) > MAX_BODY_BYTES)) {
          fail("size"); return;
        }
        try {
          const responseHeaders = new Headers();
          for (const [name, entry] of Object.entries(incoming.headers)) {
            if (Array.isArray(entry)) for (const item of entry) responseHeaders.append(name, item);
            else if (entry !== undefined) responseHeaders.set(name, entry);
          }
          if (verifyResponse) {
            const rawHeaders = [...incoming.rawHeaders];
            const encodingValues: string[] = [];
            let lengths = 0;
            for (let i = 0; i < rawHeaders.length; i += 2) {
              const name = rawHeaders[i].toLowerCase();
              if (name === "content-encoding") encodingValues.push(rawHeaders[i + 1]);
              if (name === "content-length") lengths++;
            }
            if (rawHeaders.length % 2 || lengths > 1 || encodingValues.length > 1 ||
                encodingValues.some(value => value.trim().toLowerCase() !== "identity") ||
                (responseHeaders.has("content-encoding") && responseHeaders.get("content-encoding")!.trim().toLowerCase() !== "identity")) {
              fail("transport"); return;
            }
            const chunks: Buffer[] = [];
            incoming.on("data", (chunk: Buffer) => {
              if (finished) return;
              wireBytes += chunk.byteLength;
              if (wireBytes > MAX_BODY_BYTES) { fail("size"); return; }
              // Own the bytes even if a stream producer reuses its buffer.
              chunks.push(Buffer.from(chunk));
            });
            incoming.on("end", () => {
              if (finished) return;
              if (!incoming.complete || (declared !== undefined && Number(declared) !== wireBytes) ||
                  ((status === 204 || status === 205) && wireBytes !== 0)) {
                fail("transport"); return;
              }
              const bytes = Buffer.concat(chunks, wireBytes);
              try {
                // The verifier receives untouched Node header values, including
                // duplicates. Its errors must not leak signatures or credentials.
                verifyResponse(Object.freeze(rawHeaders), new Uint8Array(bytes));
              } catch { fail("transport"); return; }
              if (finished) return;
              try {
                const result = new Response(status === 204 || status === 205 ? null : bytes, { status, headers: responseHeaders });
                finished = true;
                settled = true;
                cleanup();
                resolve(result);
              } catch { fail("unavailable"); }
            });
            return;
          }
          if (status === 204 || status === 205) {
            const empty = new Response(null, { status, headers: responseHeaders });
            settled = true;
            finished = true;
            cleanup();
            destroy();
            resolve(empty);
            return;
          }
          const encoding = responseHeaders.get("content-encoding")?.trim().toLowerCase();
          const decoder = !encoding || encoding === "identity" ? undefined
            : encoding === "gzip" ? createGunzip()
            : encoding === "deflate" ? createInflate()
            : encoding === "br" ? createBrotliDecompress()
            : null;
          if (decoder === null) { fail("transport"); return; }
          decoderStream = decoder;
          source = decoder ?? incoming;
          source.pause();
          if (decoder) {
            decoder.on("error", () => fail("unavailable"));
            responseHeaders.delete("content-encoding");
            responseHeaders.delete("content-length");
          }
          const readable = source;
          const body = new ReadableStream<Uint8Array>({
            start(streamController) { controller = streamController; },
            pull() { if (!finished) readable.resume(); },
            cancel() {
              if (finished) return;
              finished = true;
              cleanup();
              destroy();
            },
          }, { highWaterMark: 0 });
          // A decoded chunk is handed to the consumer only when it has requested
          // another read. Node pipe applies backpressure to compressed input too.
          readable.on("data", (chunk: Buffer) => {
            readable.pause();
            if (finished) return;
            decodedBytes += chunk.byteLength;
            if (decodedBytes > MAX_BODY_BYTES) { fail("size"); return; }
            controller!.enqueue(new Uint8Array(chunk));
          });
          readable.on("end", () => {
            if (finished) return;
            finished = true;
            cleanup();
            controller!.close();
          });
          readable.pause();
          incoming.on("data", (chunk: Buffer) => {
            wireBytes += chunk.byteLength;
            if (wireBytes > MAX_BODY_BYTES) fail("size");
          });
          if (decoder) incoming.pipe(decoder);
          else incoming.pause();
          const result = new Response(body, { status, headers: responseHeaders });
          settled = true;
          resolve(result);
        } catch {
          fail("unavailable");
        }
      });
      request.on("error", () => fail("unavailable"));
      if (init.signal?.aborted) { onAbort(); return; }
      request.end(init.body as string | undefined);
    } catch {
      fail("unavailable");
    }
  });
}
