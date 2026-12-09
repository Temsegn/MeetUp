import { API_URL } from './apiUrl';
import { getAccessToken, refreshSession, notifySessionExpired } from '../services/auth/auth.service';

/**
 * Resumable chunked upload of a recording (see server upload-sessions.ts).
 *
 * Why chunks: one huge request fails on any proxy body limit (nginx default
 * 1 MB), on proxy timeouts over slow links, or on a single network blip.
 * Each chunk is small, retried with backoff, and idempotent (it carries its
 * byte offset). If a proxy rejects a chunk as too large (413), the chunk size
 * is halved automatically.
 */

export type ChunkedUploadResult = {
  success: boolean;
  status?: 'processing' | 'ready';
  recordingId?: string;
  bytes: number;
  path: string;
  filename: string;
  /** Set when the workspace is now over its recording storage limit. */
  storageWarning?: { usedBytes: number; limitBytes: number; planKey: string } | null;
};

type Options = {
  roomId: string;
  blob: Blob;
  workspaceId?: string | null;
  meetingId?: string | null;
  title?: string | null;
  onProgress?: (fraction: number) => void;
  signal?: AbortSignal;
};

const MIN_CHUNK = 256 * 1024;
const MAX_ATTEMPTS = 6;

class HttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body: Record<string, unknown>,
  ) {
    super(message);
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const t = window.setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        window.clearTimeout(t);
        reject(new DOMException('Upload cancelled', 'AbortError'));
      },
      { once: true },
    );
  });
}

async function request(
  path: string,
  init: { method: string; body?: BodyInit; json?: unknown; workspaceId?: string | null; signal?: AbortSignal },
): Promise<Record<string, unknown>> {
  const send = () => {
    const headers: Record<string, string> = { Authorization: `Bearer ${getAccessToken() ?? ''}` };
    if (init.workspaceId) headers['X-Workspace-Id'] = init.workspaceId;
    let body = init.body;
    if (init.json !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(init.json);
    } else if (body) {
      headers['Content-Type'] = 'application/octet-stream';
    }
    return fetch(`${API_URL}${path}`, {
      method: init.method,
      headers,
      body,
      credentials: 'include',
      signal: init.signal,
    });
  };

  let res = await send();
  if (res.status === 401) {
    if (!(await refreshSession())) {
      notifySessionExpired();
      throw new HttpError('Your session has expired. Please sign in again.', 401, {});
    }
    res = await send();
  }
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    throw new HttpError(String(body.error || `Upload failed (HTTP ${res.status})`), res.status, body);
  }
  return body;
}

/** Network errors and 5xx/429 are worth retrying; 4xx (except 409/413) are not. */
function isRetryable(err: unknown): boolean {
  if (err instanceof HttpError) return err.status >= 500 || err.status === 429 || err.status === 408;
  return !(err instanceof DOMException && err.name === 'AbortError');
}

export async function uploadRecordingChunked(opts: Options): Promise<ChunkedUploadResult> {
  const { blob, signal } = opts;
  const start = await request('/recordings/uploads', {
    method: 'POST',
    workspaceId: opts.workspaceId,
    json: { roomId: opts.roomId, size: blob.size, title: opts.title, meetingId: opts.meetingId },
    signal,
  });
  const uploadId = String(start.uploadId);
  let chunkSize = Number(start.chunkSize) || 8 * 1024 * 1024;

  let offset = 0;
  let failures = 0;
  opts.onProgress?.(0);
  while (offset < blob.size) {
    const piece = blob.slice(offset, Math.min(offset + chunkSize, blob.size));
    try {
      const ack = await request(
        `/recordings/uploads/${encodeURIComponent(uploadId)}/chunk?offset=${offset}`,
        { method: 'PUT', body: piece, signal },
      );
      offset = Number(ack.received);
      failures = 0;
      opts.onProgress?.(offset / blob.size);
    } catch (err) {
      if (err instanceof HttpError && err.status === 413 && chunkSize > MIN_CHUNK) {
        chunkSize = Math.max(MIN_CHUNK, Math.floor(chunkSize / 2)); // proxy body limit
        continue;
      }
      if (err instanceof HttpError && err.status === 409 && Number.isFinite(Number(err.body.received))) {
        offset = Number(err.body.received); // resume where the server is
        continue;
      }
      if (!isRetryable(err) || ++failures >= MAX_ATTEMPTS) throw err;
      await sleep(Math.min(15_000, 1000 * 2 ** (failures - 1)), signal);
    }
  }

  let done: Record<string, unknown> | null = null;
  for (let attempt = 1; !done; attempt += 1) {
    try {
      done = await request(`/recordings/uploads/${encodeURIComponent(uploadId)}/complete`, {
        method: 'POST',
        json: { size: blob.size },
        signal,
      });
    } catch (err) {
      // A retried "complete" whose first attempt succeeded (reply lost) finds
      // the session already consumed — the recording was saved.
      if (attempt > 1 && err instanceof HttpError && err.status === 404) {
        done = { success: true, status: 'processing', bytes: blob.size, path: '', filename: '' };
        break;
      }
      if (!isRetryable(err) || attempt >= MAX_ATTEMPTS) throw err;
      await sleep(Math.min(15_000, 1000 * 2 ** (attempt - 1)), signal);
    }
  }
  opts.onProgress?.(1);
  return done as unknown as ChunkedUploadResult;
}
