// Fetches one small JSON document from an address a stranger chose (a client's metadata document), without letting
// that address reach anything inside our network (SSRF). The address checks and the pinned connection are in
// `net/pinned-request.ts`; this file adds what is specific to a document: only status 200, only `application/json`, at
// most `maxBytes` read, no redirects, and one deadline for the whole operation (resolution, connection, headers and
// body): a body that trickles in is cut at `timeoutMs`.
import type { IncomingMessage } from 'node:http';
import type { LookupFunction } from 'node:net';
import { isPublicAddress, PinnedRequestError, pinnedRequest } from '../net/pinned-request.ts';

export { isPublicAddress };

export type SafeFetchErrorCode =
  | 'scheme'
  | 'address'
  | 'redirect'
  | 'status'
  | 'type'
  | 'size'
  | 'timeout'
  | 'json'
  | 'network';

export class SafeFetchError extends Error {
  override name = 'SafeFetchError';
  readonly code: SafeFetchErrorCode;
  constructor(code: SafeFetchErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

// --- The fetch ----------------------------------------------------------------------------------------------------

export type SafeFetchOptions = {
  /** One deadline for everything: resolution, connection, headers and the whole body. */
  timeoutMs: number;
  /** Most body bytes read; a longer body (declared or not) is refused. */
  maxBytes: number;
  /** The resolver; `dns.lookup` by default. Tests inject their own. */
  lookup?: LookupFunction;
  /**
   * Test code only. Allows non-public addresses and any port, so a test can talk to a server on 127.0.0.1. No
   * environment variable, configuration field or request input reaches it, and a test (`safe-fetch.test.ts`) fails
   * if any other file of the server names it.
   */
  allowPrivate?: boolean;
  /** Test code only: the certificate authority to trust instead of the system roots (a throw-away certificate). */
  ca?: string;
};

export function safeFetchJson(url: string, opts: SafeFetchOptions): Promise<unknown> {
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return Promise.reject(new SafeFetchError('scheme', 'the address is not a URL'));
  }

  return new Promise<unknown>((resolve, reject) => {
    let settled = false;
    let response: IncomingMessage | undefined;
    const timer = setTimeout(
      () => finish(new SafeFetchError('timeout', 'the metadata fetch took too long')),
      opts.timeoutMs,
    );

    function finish(error: SafeFetchError | null, value?: unknown) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      response?.destroy();
      if (error) reject(error);
      else resolve(value);
    }

    pinnedRequest(target, {
      headers: { accept: 'application/json', 'user-agent': 'client-metadata-fetch/1' },
      timeoutMs: opts.timeoutMs,
      ...(opts.lookup ? { lookup: opts.lookup } : {}),
      ...(opts.allowPrivate ? { allowPrivate: true } : {}),
      ...(opts.ca ? { ca: opts.ca } : {}),
    }).then(
      (answer) => {
        response = answer;
        if (settled) return answer.destroy();
        const status = answer.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          return finish(new SafeFetchError('redirect', 'redirects are not followed'));
        }
        if (status !== 200) return finish(new SafeFetchError('status', `status ${status}`));
        const mediaType = String(answer.headers['content-type'] ?? '')
          .split(';')[0]
          ?.trim()
          .toLowerCase();
        if (mediaType !== 'application/json') {
          return finish(new SafeFetchError('type', 'the document is not application/json'));
        }
        const declared = Number(answer.headers['content-length']);
        if (Number.isFinite(declared) && declared > opts.maxBytes) {
          return finish(new SafeFetchError('size', 'the document is too large'));
        }

        const chunks: Buffer[] = [];
        let received = 0;
        answer.on('data', (chunk: Buffer) => {
          received += chunk.length;
          if (received > opts.maxBytes) {
            return finish(new SafeFetchError('size', 'the document is too large'));
          }
          chunks.push(chunk);
        });
        answer.on('end', () => {
          try {
            const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
            finish(null, JSON.parse(text));
          } catch {
            finish(new SafeFetchError('json', 'the document is not valid JSON'));
          }
        });
        answer.on('error', () => finish(new SafeFetchError('network', 'the connection broke')));
        answer.on('aborted', () => finish(new SafeFetchError('network', 'the connection broke')));
      },
      (error: unknown) => {
        if (error instanceof PinnedRequestError && error.code !== 'aborted') {
          return finish(new SafeFetchError(error.code, error.message));
        }
        finish(new SafeFetchError('network', 'the connection failed'));
      },
    );
  });
}
