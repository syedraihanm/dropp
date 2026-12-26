export type ItemKind = 'text' | 'code' | 'link' | 'image' | 'file';

export type FilterKey = 'all' | 'text_code' | 'images' | 'files' | 'links' | 'pinned';

export interface Channel {
  id: string;
  name: string;
  is_default: boolean;
  is_private: boolean;
  is_unlocked: boolean;
  item_count: number | null;
  created_at: string;
}

export interface DropItem {
  id: string;
  channel_id: string;
  kind: ItemKind;
  title: string | null;
  content: string | null;
  language: string | null;
  url: string | null;
  favicon_url: string | null;
  file_path: string | null;
  original_filename: string | null;
  mime_type: string | null;
  size_bytes: number;
  sha256: string | null;
  is_pinned: boolean;
  created_at: string;
  updated_at: string;
  download_url: string | null;
  preview_url: string | null;
}

export interface ClipboardState {
  channel_id?: string;
  content: string;
  updated_at: string;
  version: number;
}

export interface StorageStats {
  used_bytes: number;
  max_bytes: number;
  max_storage_gb: number;
  pinned_bytes: number;
  unpinned_bytes: number;
  percent: number;
  high_watermark: number;
  low_watermark: number;
  retention_days: number;
  item_count: number;
  file_count: number;
  fs_free_bytes: number;
  fs_total_bytes: number;
}

export type SyncStatus = 'synced' | 'connecting' | 'waking' | 'offline';

export interface UploadTask {
  id: string;
  channelId: string;
  name: string;
  size: number;
  loaded: number;
  progress: number;
  status: 'zipping' | 'uploading' | 'done' | 'error' | 'cancelled';
  error?: string;
  abort?: () => void;
}

export interface ToastMessage {
  id: string;
  text: string;
  tone?: 'neutral' | 'success' | 'error';
  undoLabel?: string;
  onUndo?: () => void;
}
