import { useState } from 'react';
import {
  Check,
  Code2,
  Copy,
  Download,
  ExternalLink,
  Eye,
  File as FileIcon,
  FileArchive,
  FileAudio,
  FileText,
  FileVideo,
  Globe,
  Image as ImageIcon,
  Pin,
  PinOff,
  Trash2,
} from 'lucide-react';
import {
  copyImageUrlToClipboard,
  copyTextToClipboard,
  formatBytes,
  formatFullDate,
  formatRelativeTime,
  getDomain,
  getFileExtension,
  getPreviewMode,
} from '../lib/format';
import type { DropItem } from '../lib/types';

interface ItemCardProps {
  item: DropItem;
  onPreview: (item: DropItem) => void;
  onTogglePin: (item: DropItem) => void;
  onDelete: (item: DropItem) => void;
  onNotify: (text: string, tone?: 'neutral' | 'success' | 'error') => void;
}

function FileTypeGlyph({ item }: { item: DropItem }) {
  const mime = (item.mime_type || '').toLowerCase();
  const ext = getFileExtension(item.original_filename || item.title);
  if (mime === 'application/pdf' || ext === 'pdf') {
    return <FileText className="h-5 w-5 text-rose-400" />;
  }
  if (mime.startsWith('video/') || ['mp4', 'webm', 'mov', 'mkv'].includes(ext)) {
    return <FileVideo className="h-5 w-5 text-purple-400" />;
  }
  if (mime.startsWith('audio/') || ['mp3', 'wav', 'ogg', 'flac', 'm4a'].includes(ext)) {
    return <FileAudio className="h-5 w-5 text-amber-400" />;
  }
  if (['zip', 'tar', 'gz', 'bz2', 'xz', '7z', 'rar'].includes(ext)) {
    return <FileArchive className="h-5 w-5 text-emerald-400" />;
  }
  return <FileIcon className="h-5 w-5 text-indigo-400" />;
}

export function ItemCard({
  item,
  onPreview,
  onTogglePin,
  onDelete,
  onNotify,
}: ItemCardProps) {
  const [copied, setCopied] = useState(false);
  const [faviconFailed, setFaviconFailed] = useState(false);
  const previewMode = getPreviewMode(item);

  const handleCopy = async () => {
    try {
      if (item.kind === 'image' && item.preview_url) {
        const ok = await copyImageUrlToClipboard(item.preview_url);
        if (ok) {
          setCopied(true);
          onNotify('Copied image to clipboard', 'success');
          window.setTimeout(() => setCopied(false), 1600);
        } else {
          onNotify('Image clipboard copy is unavailable in this browser context', 'error');
        }
        return;
      }

      const targetText =
        item.kind === 'link'
          ? item.url || item.content || ''
          : item.kind === 'file'
            ? item.download_url
              ? `${window.location.origin}${item.download_url}`
              : item.original_filename || ''
            : item.content || '';

      if (!targetText) return;
      const ok = await copyTextToClipboard(targetText);
      if (ok) {
        setCopied(true);
        onNotify(
          item.kind === 'link'
            ? 'Copied URL'
            : item.kind === 'file'
              ? 'Copied download link'
              : 'Copied to clipboard',
          'success'
        );
        window.setTimeout(() => setCopied(false), 1500);
      }
    } catch {
      onNotify('Copy failed', 'error');
    }
  };

  const kindBadge = (() => {
    switch (item.kind) {
      case 'code':
        return (
          <span className="inline-flex items-center gap-1 rounded-md border border-indigo-500/25 bg-indigo-500/10 px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-indigo-300">
            <Code2 className="h-3 w-3" />
            {item.language || 'code'}
          </span>
        );
      case 'text':
        return (
          <span className="inline-flex items-center gap-1 rounded-md border border-zinc-700/70 bg-zinc-800/70 px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-zinc-300">
            <FileText className="h-3 w-3" />
            text
          </span>
        );
      case 'image':
        return (
          <span className="inline-flex items-center gap-1 rounded-md border border-emerald-500/25 bg-emerald-500/10 px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-emerald-300">
            <ImageIcon className="h-3 w-3" />
            image
          </span>
        );
      case 'link':
        return (
          <span className="inline-flex items-center gap-1 rounded-md border border-sky-500/25 bg-sky-500/10 px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-sky-300">
            <Globe className="h-3 w-3" />
            link
          </span>
        );
      default: {
        const ext = getFileExtension(item.original_filename || item.title);
        return (
          <span className="inline-flex items-center gap-1 rounded-md border border-zinc-700/70 bg-zinc-800/70 px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-zinc-300">
            {ext || 'file'}
          </span>
        );
      }
    }
  })();

  const isLongText =
    (item.kind === 'text' || item.kind === 'code') &&
    ((item.content || '').split('\n').length > 6 || (item.content || '').length > 420);

  return (
    <article
      className={`group relative overflow-hidden rounded-2xl border bg-zinc-900/55 transition hover:border-zinc-700/90 hover:bg-zinc-900/80 ${
        item.is_pinned ? 'border-amber-500/35 ring-1 ring-amber-500/10' : 'border-zinc-800/85'
      }`}
    >
      {/* Top meta row */}
      <div className="flex items-center justify-between gap-2 px-3.5 pt-3 pb-2">
        <div className="flex min-w-0 items-center gap-2">
          {kindBadge}
          {item.is_pinned && (
            <span className="inline-flex items-center gap-1 rounded-md border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-medium text-amber-300">
              <Pin className="h-2.5 w-2.5" />
              Pinned
            </span>
          )}
          <span
            className="truncate text-[11px] tabular-nums text-zinc-500"
            title={formatFullDate(item.created_at)}
          >
            {formatRelativeTime(item.created_at)}
          </span>
          {item.file_path && (
            <span className="shrink-0 text-[11px] tabular-nums text-zinc-500">
              · {formatBytes(item.size_bytes)}
            </span>
          )}
        </div>

        {/* Action buttons */}
        <div className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            onClick={handleCopy}
            className="inline-flex h-7 items-center gap-1 rounded-lg px-2 text-xs text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-100"
            title={item.kind === 'image' ? 'Copy Image' : 'Copy'}
          >
            {copied ? (
              <Check className="h-3.5 w-3.5 text-emerald-400" />
            ) : (
              <Copy className="h-3.5 w-3.5" />
            )}
            <span className="hidden text-[11px] font-medium sm:inline">
              {item.kind === 'image' ? 'Copy Image' : 'Copy'}
            </span>
          </button>

          {previewMode && (
            <button
              type="button"
              onClick={() => onPreview(item)}
              className="inline-flex h-7 w-7 items-center justify-center rounded-lg text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-100"
              title="Preview"
              aria-label="Preview"
            >
              <Eye className="h-3.5 w-3.5" />
            </button>
          )}

          {item.download_url && (
            <a
              href={item.download_url}
              download={item.original_filename || undefined}
              className="inline-flex h-7 w-7 items-center justify-center rounded-lg text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-100"
              title="Download"
              aria-label="Download"
            >
              <Download className="h-3.5 w-3.5" />
            </a>
          )}

          <button
            type="button"
            onClick={() => onTogglePin(item)}
            className={`inline-flex h-7 w-7 items-center justify-center rounded-lg transition hover:bg-zinc-800 ${
              item.is_pinned ? 'text-amber-400 hover:text-amber-300' : 'text-zinc-400 hover:text-zinc-100'
            }`}
            title={item.is_pinned ? 'Unpin' : 'Pin (protects from auto-eviction)'}
            aria-label={item.is_pinned ? 'Unpin' : 'Pin'}
          >
            {item.is_pinned ? <PinOff className="h-3.5 w-3.5" /> : <Pin className="h-3.5 w-3.5" />}
          </button>

          <button
            type="button"
            onClick={() => onDelete(item)}
            className="inline-flex h-7 w-7 items-center justify-center rounded-lg text-zinc-400 transition hover:bg-rose-500/15 hover:text-rose-400"
            title="Delete"
            aria-label="Delete"
          >
            <Trash2 className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* Body */}
      <div className="px-3.5 pb-3.5">
        {(item.kind === 'text' || item.kind === 'code') && (
          <div
            onClick={() => onPreview(item)}
            className="cursor-pointer overflow-hidden rounded-xl border border-zinc-800/80 bg-zinc-950/75 p-3 transition hover:border-zinc-700"
          >
            {item.title && (
              <p className="mb-1.5 text-xs font-medium text-zinc-300">{item.title}</p>
            )}
            <pre
              className={`overflow-x-auto whitespace-pre-wrap break-words text-xs leading-relaxed text-zinc-200 sm:text-[13px] ${
                item.kind === 'code' ? 'font-mono' : 'font-sans'
              } ${isLongText ? 'line-clamp-6' : ''}`}
            >
              {item.content}
            </pre>
            {isLongText && (
              <p className="mt-2 text-[11px] font-medium text-indigo-400">
                Click to view full snippet →
              </p>
            )}
          </div>
        )}

        {item.kind === 'image' && item.preview_url && (
          <button
            type="button"
            onClick={() => onPreview(item)}
            className="block w-full overflow-hidden rounded-xl border border-zinc-800/80 bg-zinc-950/70 text-left transition hover:border-zinc-700"
          >
            <img
              src={item.preview_url}
              alt={item.original_filename || item.title || 'Dropped image'}
              loading="lazy"
              className="max-h-72 w-full object-contain"
            />
            <div className="flex items-center justify-between border-t border-zinc-800/70 px-3 py-1.5 text-xs text-zinc-400">
              <span className="truncate">{item.original_filename || item.title}</span>
              <span className="ml-2 shrink-0 tabular-nums text-[11px] text-zinc-500">
                {item.mime_type}
              </span>
            </div>
          </button>
        )}

        {item.kind === 'link' && (
          <div className="flex items-start gap-3 rounded-xl border border-zinc-800/80 bg-zinc-950/60 p-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-zinc-800 bg-zinc-900">
              {item.favicon_url && !faviconFailed ? (
                <img
                  src={item.favicon_url}
                  alt=""
                  loading="lazy"
                  referrerPolicy="no-referrer"
                  onError={() => setFaviconFailed(true)}
                  className="h-5 w-5 object-contain"
                />
              ) : (
                <Globe className="h-4 w-4 text-sky-400" />
              )}
            </div>
            <div className="min-w-0 flex-1">
              <a
                href={item.url || item.content || '#'}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex max-w-full items-center gap-1.5 text-sm font-medium text-zinc-100 transition hover:text-indigo-300"
              >
                <span className="truncate">
                  {item.title || getDomain(item.url) || item.url}
                </span>
                <ExternalLink className="h-3.5 w-3.5 shrink-0 text-zinc-500" />
              </a>
              <p className="mt-0.5 truncate text-xs text-zinc-500">
                {item.url || item.content}
              </p>
            </div>
          </div>
        )}

        {item.kind === 'file' && (
          <div
            onClick={() => (previewMode ? onPreview(item) : undefined)}
            className={`flex items-center gap-3 rounded-xl border border-zinc-800/80 bg-zinc-950/60 p-3 ${
              previewMode ? 'cursor-pointer transition hover:border-zinc-700' : ''
            }`}
          >
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-zinc-800 bg-zinc-900">
              <FileTypeGlyph item={item} />
            </div>
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-medium text-zinc-100">
                {item.original_filename || item.title}
              </p>
              <p className="mt-0.5 truncate text-xs text-zinc-500">
                {formatBytes(item.size_bytes)}
                {item.mime_type ? ` · ${item.mime_type}` : ''}
                {previewMode ? ' · Click to preview' : ''}
              </p>
            </div>
          </div>
        )}
      </div>
    </article>
  );
}
