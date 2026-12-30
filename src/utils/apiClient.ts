function buildAuthHeaders(extra?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    ...(extra ?? {}),
  };
  const apiKey = (
    import.meta as { env?: Record<string, string | undefined> }
  ).env?.VITE_AUDIT_API_KEY?.trim();
  if (apiKey) {
    headers['X-API-Key'] = apiKey;
  }
  return headers;
}

async function requestApiJson<T>(
  method: 'GET' | 'POST',
  url: string,
  body?: unknown,
  options?: { timeoutMs?: number; signal?: AbortSignal }
): Promise<T> {
  const timeoutMs = options?.timeoutMs ?? 45_000;
  const controller = new AbortController();
  let timedOut = false;

  const timer = window.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  const onExternalAbort = () => {
    controller.abort();
  };
  if (options?.signal) {
    if (options.signal.aborted) {
      window.clearTimeout(timer);
      const err = new Error('Request cancelled.');
      err.name = 'AbortError';
      throw err;
    }
    options.signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  let resp: Response;
  try {
    resp = await fetch(url, {
      method,
      headers: buildAuthHeaders(
        method === 'POST' ? { 'Content-Type': 'application/json' } : undefined
      ),
      ...(method === 'POST' ? { body: JSON.stringify(body) } : {}),
      signal: controller.signal,
    });
  } catch (err: unknown) {
    window.clearTimeout(timer);
    options?.signal?.removeEventListener('abort', onExternalAbort);
    if (timedOut) {
      throw new Error(
        `Request timed out after ${Math.round(timeoutMs / 1000)} seconds. For large or scanned PDFs, try uploading a CSV/Excel export or a shorter date range.`
      );
    }
    if (err instanceof Error && err.name === 'AbortError') {
      throw err;
    }
    throw new Error(
      err instanceof Error
        ? err.message
        : 'Network error while communicating with reconciliation server.'
    );
  }

  window.clearTimeout(timer);
  options?.signal?.removeEventListener('abort', onExternalAbort);

  const rawText = await resp.text();
  const trimmed = rawText.trim();

  if (
    trimmed.startsWith('<!doctype') ||
    trimmed.startsWith('<!DOCTYPE') ||
    trimmed.startsWith('<html') ||
    trimmed.startsWith('<HTML')
  ) {
    if (resp.status === 413) {
      throw new Error(
        'The uploaded file is too large for server processing. Try uploading a CSV/Excel export or a smaller PDF statement.'
      );
    }
    if (resp.status === 502 || resp.status === 503 || resp.status === 504) {
      throw new Error(
        `The server timed out or was temporarily unavailable (HTTP ${resp.status}). Please try again or upload a CSV/Excel statement.`
      );
    }
    throw new Error(
      `The server returned an unexpected HTML page (HTTP ${resp.status}) instead of JSON. Please refresh the page and try again.`
    );
  }

  let parsed: unknown;
  try {
    parsed = trimmed ? JSON.parse(trimmed) : {};
  } catch {
    throw new Error(
      `Unexpected non-JSON response from server (HTTP ${resp.status}). Please try again.`
    );
  }

  if (!resp.ok) {
    const errObj = parsed as { error?: unknown };
    let msg =
      typeof errObj?.error === 'string' && errObj.error.trim()
        ? errObj.error.trim()
        : `Server request failed (HTTP ${resp.status}).`;

    // Unwrap nested JSON error payloads cleanly if present
    if (msg.startsWith('{') && msg.includes('"message"')) {
      try {
        const inner = JSON.parse(msg) as { error?: { message?: string }; message?: string };
        msg = inner.error?.message || inner.message || msg;
      } catch {
        // Keep original message
      }
    }
    throw new Error(msg);
  }

  return parsed as T;
}

/**
 * Safely parses JSON from a POST API response with a strict request timeout, optional
 * X-API-Key header (VITE_AUDIT_API_KEY), and user cancellation signal.
 */
export async function postApiJson<T>(
  url: string,
  body: unknown,
  options?: { timeoutMs?: number; signal?: AbortSignal }
): Promise<T> {
  return requestApiJson<T>('POST', url, body, options);
}

/**
 * Safely parses JSON from a GET API response with a strict request timeout, optional
 * X-API-Key header (VITE_AUDIT_API_KEY), and user cancellation signal.
 */
export async function getApiJson<T>(
  url: string,
  options?: { timeoutMs?: number; signal?: AbortSignal }
): Promise<T> {
  return requestApiJson<T>('GET', url, undefined, options);
}
