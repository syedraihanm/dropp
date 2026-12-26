import type { Channel, ClipboardState, DropItem, FilterKey, StorageStats } from './types';

export class ApiError extends Error {
  status: number;
  retryAfter?: number;

  constructor(message: string, status: number, retryAfter?: number) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const resp = await fetch(url, {
    credentials: 'include',
    ...init,
    headers: {
      ...(init?.body && !(init.body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}),
      ...init?.headers,
    },
  });

  if (!resp.ok) {
    let detail = `Request failed (${resp.status})`;
    try {
      const data = (await resp.json()) as { detail?: string };
      if (data.detail) detail = data.detail;
    } catch {
      // ignore non-JSON error bodies
    }
    const retryAfterHeader = resp.headers.get('Retry-After');
    const retryAfter = retryAfterHeader ? Number(retryAfterHeader) : undefined;
    throw new ApiError(detail, resp.status, retryAfter);
  }
  return (await resp.json()) as T;
}

export const api = {
  health: () => requestJson<{ status: string; timestamp: string }>('/api/health'),

  // Channels
  listChannels: () => requestJson<{ channels: Channel[] }>('/api/channels'),

  createChannel: (payload: { name: string; pin?: string | null }) =>
    requestJson<Channel>('/api/channels', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  unlockChannel: (channelId: string, pin: string) =>
    requestJson<{ ok: boolean; channel: Channel }>(
      `/api/channels/${encodeURIComponent(channelId)}/unlock`,
      {
        method: 'POST',
        body: JSON.stringify({ pin }),
      }
    ),

  lockChannel: (channelId: string) =>
    requestJson<{ ok: boolean; channel: Channel }>(
      `/api/channels/${encodeURIComponent(channelId)}/lock`,
      { method: 'POST' }
    ),

  updateChannel: (
    channelId: string,
    payload: { name?: string; pin?: string | null }
  ) =>
    requestJson<Channel>(`/api/channels/${encodeURIComponent(channelId)}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),

  deleteChannel: (channelId: string) =>
    requestJson<{ ok: boolean; id: string; deleted_files: number; storage: StorageStats }>(
      `/api/channels/${encodeURIComponent(channelId)}`,
      { method: 'DELETE' }
    ),

  // Items
  listItems: (params: {
    channelId: string;
    kind?: FilterKey;
    q?: string;
    limit?: number;
    offset?: number;
    after?: string;
  }) => {
    const sp = new URLSearchParams();
    sp.set('channel_id', params.channelId);
    if (params.kind && params.kind !== 'all') sp.set('kind', params.kind);
    if (params.q?.trim()) sp.set('q', params.q.trim());
    if (params.limit !== undefined) sp.set('limit', String(params.limit));
    if (params.offset !== undefined) sp.set('offset', String(params.offset));
    if (params.after) sp.set('after', params.after);
    return requestJson<{ items: DropItem[]; total: number; channel_id: string; storage: StorageStats }>(
      `/api/items?${sp.toString()}`
    );
  },

  createItem: (payload: {
    channel_id: string;
    content: string;
    kind?: 'text' | 'code' | 'link';
    title?: string;
    language?: string;
    is_pinned?: boolean;
  }) =>
    requestJson<DropItem>('/api/items', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  updateItem: (
    id: string,
    payload: Partial<Pick<DropItem, 'title' | 'content' | 'language' | 'is_pinned'>>
  ) =>
    requestJson<DropItem>(`/api/items/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),

  deleteItem: (id: string, keepalive = false) =>
    requestJson<{ ok: boolean; id: string; channel_id: string; storage: StorageStats }>(
      `/api/items/${id}`,
      {
        method: 'DELETE',
        keepalive,
      }
    ),

  // Per-channel clipboard
  getClipboard: (channelId: string) =>
    requestJson<ClipboardState>(`/api/clipboard?channel_id=${encodeURIComponent(channelId)}`),

  setClipboard: (channelId: string, content: string, clientId?: string) =>
    requestJson<ClipboardState>('/api/clipboard', {
      method: 'PUT',
      body: JSON.stringify({ channel_id: channelId, content, client_id: clientId }),
    }),

  getStorage: () => requestJson<StorageStats>('/api/storage'),

  getFileContent: (id: string) =>
    requestJson<{
      content: string;
      truncated: boolean;
      size_bytes: number;
      language: string;
      filename: string;
    }>(`/api/files/${id}/content`),
};

export interface UploadResult {
  items: DropItem[];
  item: DropItem;
  channel_id: string;
  storage: StorageStats;
}

export function uploadFileWithProgress(
  file: File,
  channelId: string,
  onProgress: (loaded: number, total: number) => void
): { promise: Promise<UploadResult>; abort: () => void } {
  const xhr = new XMLHttpRequest();

  const promise = new Promise<UploadResult>((resolve, reject) => {
    xhr.open('POST', `/api/uploads?channel_id=${encodeURIComponent(channelId)}`, true);
    xhr.withCredentials = true;

    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) {
        onProgress(event.loaded, event.total);
      }
    };

    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          resolve(JSON.parse(xhr.responseText) as UploadResult);
        } catch {
          reject(new ApiError('Invalid upload response', xhr.status));
        }
      } else {
        let detail = `Upload failed (${xhr.status})`;
        try {
          const body = JSON.parse(xhr.responseText) as { detail?: string };
          if (body.detail) detail = body.detail;
        } catch {
          // ignore
        }
        reject(new ApiError(detail, xhr.status));
      }
    };

    xhr.onerror = () => reject(new ApiError('Network error during upload', 0));
    xhr.onabort = () => reject(new ApiError('Upload cancelled', 0));

    const formData = new FormData();
    formData.append('channel_id', channelId);
    formData.append('file', file, file.name);
    xhr.send(formData);
  });

  return {
    promise,
    abort: () => xhr.abort(),
  };
}
