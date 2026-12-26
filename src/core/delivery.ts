import http from 'node:http';
import https from 'node:https';

/** How a gateway delivers callbacks. */
export interface CallbackPolicy {
  timeoutMs: number;
  /** Wait before each retry, in real gateway time. Empty means "send once". */
  retryDelaysMs: readonly number[];
  isDelivered(httpStatus: number): boolean;
}

export interface Delivery {
  time: string;
  kind: 'callback' | 'duplicate' | 'resend';
  attempt: number;
  url: string | null;
  httpStatus?: number;
  error?: string;
  delivered: boolean;
}

/** Runs fn after ms, unless the signal is aborted first. */
export function after(ms: number, signal: AbortSignal, fn: () => void): void {
  if (signal.aborted) return;
  const cancel = () => clearTimeout(timer);
  const timer = setTimeout(() => {
    signal.removeEventListener('abort', cancel);
    fn();
  }, ms);
  signal.addEventListener('abort', cancel, { once: true });
}

/** Removes credentials and the query string, which may hold secrets. */
export function safeUrl(url: string): string {
  const { origin, pathname } = new URL(url);
  return origin + pathname;
}

export type PostResult = { httpStatus: number } | { error: string };

/**
 * One POST on its own connection. Never throws and never follows redirects.
 * Uses node:http because fetch keeps connections open, which can block
 * single-threaded development servers.
 */
export function post(
  url: string,
  body: string,
  timeoutMs: number,
  signal: AbortSignal,
  extraHeaders: Record<string, string> = {},
): Promise<PostResult> {
  return new Promise((resolve) => {
    const client = url.startsWith('https:') ? https : http;
    const req = client.request(url, {
      method: 'POST',
      agent: false,
      signal,
      headers: { ...extraHeaders, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
    });
    const timer = setTimeout(() => {
      req.destroy(new Error(`no response within ${timeoutMs / 1000}s`));
    }, timeoutMs);
    const finish = (result: PostResult) => {
      clearTimeout(timer);
      resolve(result);
    };
    req.on('response', (res) => {
      res.on('error', () => {});
      res.resume();
      finish({ httpStatus: res.statusCode ?? 0 });
    });
    req.on('error', (err: NodeJS.ErrnoException) => finish({ error: err.code ?? err.message }));
    req.end(body);
  });
}
