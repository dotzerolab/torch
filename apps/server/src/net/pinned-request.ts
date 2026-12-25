// One outbound HTTPS request that cannot be turned toward our own network (SSRF). It is the only way the server opens a
// connection to an address a stranger chose: a client's metadata document (`oauth/safe-fetch.ts`) and the files of an
// import (`import/files/download.ts`) both go through it, and neither can switch a check off.
//
// The guarantees, in the order the code applies them:
//  1. Only `https:`, only port 443, no credentials in the address.
//  2. The host is resolved ONCE, for every address (A and AAAA). If any answer is not a public address the request is
//     refused: a name that mixes public and private answers is an attack, not a configuration to be tolerated.
//     An address written in the URL itself (`https://10.0.0.1/`, `https://[::1]/`, `https://0x7f.1/`) is read after the
//     URL parser has normalised it, and checked the same way, with no resolution at all.
//  3. The connection is made to the checked answers: `https.request` gets a `lookup` that returns the addresses
//     already checked and never asks the resolver again, so there is no gap in which a second answer (DNS rebinding)
//     could replace the first. The host name stays the TLS server name and the `Host` header, so the certificate is
//     verified for the name. After the connection the remote address is compared with the checked ones.
//  4. No redirect is followed: the response is handed back as it is, and a caller that follows one makes a new request
//     (and so a new check) for the next address. No connection pool: one socket per request.
//  5. One deadline for resolution, connection and response headers. What the caller reads after that is the caller's.
import dns from 'node:dns';
import type { IncomingMessage } from 'node:http';
import https from 'node:https';
import { isIP, type LookupFunction } from 'node:net';

export type PinnedRequestErrorCode = 'scheme' | 'address' | 'timeout' | 'network' | 'aborted';

export class PinnedRequestError extends Error {
  override name = 'PinnedRequestError';
  readonly code: PinnedRequestErrorCode;
  constructor(code: PinnedRequestErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

// --- Which addresses are public -------------------------------------------------------------------------------

function parseIpv4(text: string): number[] | null {
  if (isIP(text) !== 4) return null;
  return text.split('.').map(Number);
}

/** The eight 16-bit groups of an IPv6 address, or null. A zone (`%eth0`) is not an address of ours: null. */
function parseIpv6(text: string): number[] | null {
  if (text.includes('%') || isIP(text) !== 6) return null;
  let address = text;
  const lastColon = address.lastIndexOf(':');
  const tail = address.slice(lastColon + 1);
  if (tail.includes('.')) {
    const octets = parseIpv4(tail);
    if (!octets) return null;
    const [a = 0, b = 0, c = 0, d = 0] = octets;
    address = `${address.slice(0, lastColon + 1)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = address.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const fill = halves.length === 2 ? 8 - head.length - rest.length : 0;
  if (fill < 0 || (halves.length === 1 && head.length !== 8)) return null;
  const groups = [...head, ...Array<string>(fill).fill('0'), ...rest].map((g) =>
    Number.parseInt(g, 16),
  );
  return groups.length === 8 && groups.every((g) => g >= 0 && g <= 0xffff) ? groups : null;
}

function publicIpv4(octets: readonly number[]): boolean {
  const [a = 0, b = 0, c = 0] = octets;
  if (a === 0) return false; // "this network", unspecified
  if (a === 10) return false; // private
  if (a === 100 && b >= 64 && b <= 127) return false; // CGNAT
  if (a === 127) return false; // loopback
  if (a === 169 && b === 254) return false; // link-local, cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return false; // private
  if (a === 192 && b === 0 && c === 0) return false; // IETF protocol assignments
  if (a === 192 && b === 0 && c === 2) return false; // documentation
  if (a === 192 && b === 88 && c === 99) return false; // 6to4 relay (deprecated)
  if (a === 192 && b === 168) return false; // private
  if (a === 198 && (b === 18 || b === 19)) return false; // benchmarking
  if (a === 198 && b === 51 && c === 100) return false; // documentation
  if (a === 203 && b === 0 && c === 113) return false; // documentation
  return a < 224; // 224/4 multicast, 240/4 reserved and 255.255.255.255 broadcast
}

/**
 * True only for an address that can belong to a host on the public internet. IPv4: not "this network", private,
 * CGNAT, loopback, link-local, protocol-assignment, documentation, benchmarking, multicast, reserved or broadcast.
 * IPv6: only global unicast (2000::/3), minus the protocol-assignment block 2001::/23 (Teredo and friends), the
 * documentation blocks 2001:db8::/32 and 3fff::/20; an IPv4-mapped address (::ffff:a.b.c.d), a NAT64 address
 * (64:ff9b::/96) and a 6to4 address (2002::/16) are judged by the IPv4 address they carry. Text that is not exactly
 * one address (`127.1`, `0x7f.0.0.1`, `[::1]`, `fe80::1%eth0`, a name) is not public.
 */
export function isPublicAddress(ip: string): boolean {
  const v4 = parseIpv4(ip);
  if (v4) return publicIpv4(v4);
  const g = parseIpv6(ip);
  if (!g) return false;
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = g;
  const embedded = (hi: number, lo: number) => [hi >> 8, hi & 0xff, lo >> 8, lo & 0xff];
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0) {
    if (g5 === 0xffff) return publicIpv4(embedded(g6, g7)); // IPv4-mapped
    if (g5 === 0) return false; // ::/96: unspecified, loopback, the deprecated IPv4-compatible form
  }
  if (g0 === 0x64 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return publicIpv4(embedded(g6, g7)); // NAT64
  }
  if ((g0 & 0xe000) !== 0x2000) return false; // not global unicast: ULA, link-local, multicast, site-local, ...
  if (g0 === 0x2001 && g1 < 0x200) return false; // 2001::/23
  if (g0 === 0x2001 && g1 === 0x0db8) return false; // documentation
  if (g0 === 0x3fff && (g1 & 0xf000) === 0) return false; // documentation (3fff::/20)
  if (g0 === 0x2002) return publicIpv4(embedded(g1, g2)); // 6to4
  return true;
}

/** One spelling per address, so the address we checked and the one the socket reports compare equal. */
function canonicalAddress(ip: string): string {
  const v4 = parseIpv4(ip);
  if (v4) return v4.join('.');
  const g = parseIpv6(ip);
  if (!g) return ip;
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) {
    return [(g[6] ?? 0) >> 8, (g[6] ?? 0) & 0xff, (g[7] ?? 0) >> 8, (g[7] ?? 0) & 0xff].join('.');
  }
  return g.map((x) => x.toString(16)).join(':');
}

// --- The request ---------------------------------------------------------------------------------------------------

export type PinnedRequestOptions = {
  /** The request headers, exactly: nothing is added but `Host`. */
  headers: Record<string, string>;
  /** One deadline for resolution, connection and the response headers. */
  timeoutMs: number;
  /** The resolver; `dns.lookup` by default. Tests inject their own. */
  lookup?: LookupFunction;
  /**
   * Test code only. Allows non-public addresses and any port, so a test can talk to a server on 127.0.0.1. No
   * environment variable, configuration field or request input reaches it, and a test (`safe-fetch.test.ts`) fails
   * if any file of the server but the ones listed there names it.
   */
  allowPrivate?: boolean;
  /** Test code only: the certificate authority to trust instead of the system roots (a throw-away certificate). */
  ca?: string;
  /**
   * Test code only, and only with `allowPrivate`: the port to connect to instead of the one in the address, so a test
   * server on a free port can stand in for a host written without one. Anything else is refused.
   */
  port?: number;
  /** Ends the request (and the connection) when aborted. */
  signal?: AbortSignal;
};

type Resolved = { address: string; family: 4 | 6 };

function resolveAll(lookup: LookupFunction, hostname: string): Promise<Resolved[]> {
  return new Promise((resolve, reject) => {
    lookup(hostname, { all: true, verbatim: true }, (error, address, family) => {
      if (error) return reject(error);
      const list = Array.isArray(address)
        ? address
        : [{ address: address as string, family: family ?? isIP(address as string) }];
      resolve(
        list.map((entry) => ({
          address: entry.address,
          family: entry.family === 6 ? 6 : 4,
        })),
      );
    });
  });
}

/** A resolver that only ever says what was already checked. */
function pinnedLookup(addresses: readonly Resolved[]): LookupFunction {
  return (_hostname, options, callback) => {
    if (options.all) {
      callback(
        null,
        addresses.map((entry) => ({ ...entry })),
      );
      return;
    }
    const first = addresses[0] as Resolved;
    callback(null, first.address, first.family);
  };
}

/**
 * Sends a GET to `url` and resolves with the response as soon as its status line and headers are in (a 3xx included:
 * it is not followed). The caller reads or destroys the body. Rejects with a `PinnedRequestError`.
 */
export function pinnedRequest(url: URL, opts: PinnedRequestOptions): Promise<IncomingMessage> {
  if (url.protocol !== 'https:') {
    return Promise.reject(new PinnedRequestError('scheme', 'only https addresses are fetched'));
  }
  if (url.username !== '' || url.password !== '') {
    return Promise.reject(new PinnedRequestError('scheme', 'the address carries credentials'));
  }
  if (!opts.allowPrivate && url.port !== '' && url.port !== '443') {
    return Promise.reject(new PinnedRequestError('scheme', 'only port 443 is fetched'));
  }
  if (opts.port !== undefined && !opts.allowPrivate) {
    return Promise.reject(new PinnedRequestError('scheme', 'the port cannot be chosen'));
  }
  const port = opts.port ?? (url.port === '' ? 443 : Number(url.port));
  const hostname = url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname;
  const literal = isIP(hostname) !== 0;
  const signal = opts.signal;
  if (signal?.aborted) {
    return Promise.reject(new PinnedRequestError('aborted', 'the request was stopped'));
  }

  return new Promise<IncomingMessage>((resolve, reject) => {
    let settled = false;
    let request: ReturnType<typeof https.request> | undefined;
    const timer = setTimeout(
      () => finish(new PinnedRequestError('timeout', 'the request took too long')),
      opts.timeoutMs,
    );
    const onAbort = () => finish(new PinnedRequestError('aborted', 'the request was stopped'));
    signal?.addEventListener('abort', onAbort, { once: true });

    function finish(error: PinnedRequestError | null, response?: IncomingMessage) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (error) {
        request?.destroy();
        reject(error);
      } else {
        resolve(response as IncomingMessage);
      }
    }

    const lookup = opts.lookup ?? (dns.lookup as unknown as LookupFunction);
    (literal
      ? Promise.resolve<Resolved[]>([{ address: hostname, family: isIP(hostname) === 6 ? 6 : 4 }])
      : resolveAll(lookup, hostname)
    )
      .then((addresses) => {
        if (settled) return;
        if (addresses.length === 0)
          throw new PinnedRequestError('address', 'the host has no address');
        if (!opts.allowPrivate && !addresses.every((entry) => isPublicAddress(entry.address))) {
          throw new PinnedRequestError(
            'address',
            'the host resolves to an address that is not public',
          );
        }
        const checked = new Set(addresses.map((entry) => canonicalAddress(entry.address)));

        request = https.request(
          {
            host: hostname,
            port,
            path: `${url.pathname}${url.search}`,
            method: 'GET',
            // The name (and the port the address names) stays the Host, whatever port a test connects to.
            headers: { ...opts.headers, host: url.host },
            // No shared connection pool: one socket, one pinned answer, nothing reused for another host.
            agent: false,
            lookup: pinnedLookup(addresses),
            minVersion: 'TLSv1.2',
            // Written out: without it Node reads NODE_TLS_REJECT_UNAUTHORIZED, and a server run with it set to 0 (to reach an
            // internal storage) would send the key to any certificate. `ca` still works, for the throw-away one of a test.
            rejectUnauthorized: true,
            ...(opts.ca ? { ca: opts.ca } : {}),
          },
          (response: IncomingMessage) => {
            const remote = response.socket.remoteAddress;
            if (!remote || !checked.has(canonicalAddress(remote))) {
              response.destroy();
              return finish(
                new PinnedRequestError('address', 'connected to an address that was not checked'),
              );
            }
            finish(null, response);
          },
        );
        request.on('error', () =>
          finish(new PinnedRequestError('network', 'the connection failed')),
        );
        request.end();
      })
      .catch((error: unknown) => {
        if (error instanceof PinnedRequestError) return finish(error);
        finish(new PinnedRequestError('address', 'the host could not be resolved'));
      });
  });
}
