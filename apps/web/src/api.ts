// The one way the web talks to the server's JSON endpoints. Cookies travel with same-origin requests, and the
// browser adds the Origin header the server's CSRF guard checks on every write.

/** An answer the server refused, or `status: 0` when there was no answer at all (code `network`). */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  /** How long the server says to wait before asking again (a 429 with `Retry-After`, or `details.retryAfterSeconds`). */
  retryAfterSeconds?: number;
  /** What the server added to the refusal (`details`), e.g. `{ maxBytes }`; never shown as it is. */
  details?: Record<string, unknown>;

  constructor(
    status: number,
    code: string,
    message: string,
    retryAfterSeconds?: number,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    if (retryAfterSeconds !== undefined) this.retryAfterSeconds = retryAfterSeconds;
    if (details !== undefined) this.details = details;
  }
}

export async function apiFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set('accept', 'application/json');
  if (init.body !== undefined && !headers.has('content-type')) {
    headers.set('content-type', 'application/json');
  }

  let res: Response;
  try {
    res = await fetch(path, { ...init, headers });
  } catch (cause) {
    // An aborted request is the caller's own doing: let it through unchanged.
    if (init.signal?.aborted) throw cause;
    throw new ApiError(0, 'network', 'The server could not be reached.');
  }

  const text = await res.text();
  let body: unknown;
  try {
    body = text === '' ? undefined : JSON.parse(text);
  } catch {
    body = undefined;
  }

  if (!res.ok) {
    const failure = (typeof body === 'object' && body !== null ? body : {}) as {
      error?: unknown;
      message?: unknown;
      details?: Record<string, unknown>;
    };
    const header = Number(res.headers.get('retry-after'));
    const detail = failure.details?.retryAfterSeconds;
    const wait =
      typeof detail === 'number' && Number.isFinite(detail) && detail >= 0
        ? detail
        : Number.isFinite(header) && res.headers.get('retry-after') !== null && header >= 0
          ? header
          : undefined;
    throw new ApiError(
      res.status,
      typeof failure.error === 'string' ? failure.error : 'unknown',
      typeof failure.message === 'string' ? failure.message : res.statusText,
      wait,
      typeof failure.details === 'object' && failure.details !== null ? failure.details : undefined,
    );
  }
  return body as T;
}
