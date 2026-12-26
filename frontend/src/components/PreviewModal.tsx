import { useEffect, useMemo, useState } from 'react';
import DOMPurify from 'dompurify';
import hljs from 'highlight.js/lib/common';
import { marked } from 'marked';
import {
  Check,
  Copy,
  Download,
  ExternalLink,
  Loader2,
  RotateCcw,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { api } from '../lib/api';
import {
  copyImageUrlToClipboard,
  copyTextToClipboard,
  formatBytes,
  getPreviewMode,
} from '../lib/format';
import type { DropItem } from '../lib/types';

interface PreviewModalProps {
  item: DropItem | null;
  onClose: () => void;
  onNotify: (text: string, tone?: 'neutral' | 'success' | 'error') => void;
}

export function PreviewModal({ item, onClose, onNotify }: PreviewModalProps) {
  const [zoom, setZoom] = useState(1);
  const [copied, setCopied] = useState(false);
  const [fileText, setFileText] = useState<string | null>(null);
  const [fileLang, setFileLang] = useState<string | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [loadingText, setLoadingText] = useState(false);
  const [mdRendered, setMdRendered] = useState(true);

  const mode = item ? getPreviewMode(item) : null;

  useEffect(() => {
    setZoom(1);
    setCopied(false);
    setFileText(null);
    setFileLang(null);
    setTruncated(false);
    setMdRendered(true);
  }, [item?.id]);

  useEffect(() => {
    if (!item || mode !== 'text-file') return;
    let active = true;
    setLoadingText(true);
    api
      .getFileContent(item.id)
      .then((res) => {
        if (!active) return;
        setFileText(res.content);
        setFileLang(res.language);
        setTruncated(res.truncated);
      })
      .catch(() => {
        if (active) onNotify('Failed to load file preview', 'error');
      })
      .finally(() => {
        if (active) setLoadingText(false);
      });
    return () => {
      active = false;
    };
  }, [item, mode, onNotify]);

  useEffect(() => {
    if (!item) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [item, onClose]);

  const rawCode = mode === 'code' ? item?.content || '' : fileText || '';
  const detectedLang = mode === 'code' ? item?.language || undefined : fileLang || undefined;
  const isMarkdown =
    detectedLang === 'markdown' ||
    (item?.original_filename || '').toLowerCase().endsWith('.md') ||
    (item?.original_filename || '').toLowerCase().endsWith('.markdown');

  const highlightedHtml = useMemo(() => {
    if (!rawCode || (mode !== 'code' && mode !== 'text-file')) return '';
    try {
      if (detectedLang && hljs.getLanguage(detectedLang)) {
        return hljs.highlight(rawCode, { language: detectedLang }).value;
      }
      return hljs.highlightAuto(rawCode).value;
    } catch {
      return rawCode
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
    }
  }, [rawCode, detectedLang, mode]);

  const markdownHtml = useMemo(() => {
    if (!isMarkdown || !rawCode) return '';
    const raw = marked.parse(rawCode, { async: false, breaks: true, gfm: true }) as string;
    return DOMPurify.sanitize(raw);
  }, [isMarkdown, rawCode]);

  if (!item || !mode) return null;

  const handleCopy = async () => {
    try {
      if (mode === 'image' && item.preview_url) {
        const ok = await copyImageUrlToClipboard(item.preview_url);
        if (ok) {
          setCopied(true);
          onNotify('Copied image to clipboard', 'success');
          window.setTimeout(() => setCopied(false), 1500);
        } else {
          onNotify('Image clipboard copy is unavailable in this browser context', 'error');
        }
        return;
      }
      const ok = await copyTextToClipboard(rawCode);
      if (ok) {
        setCopied(true);
        onNotify('Copied content', 'success');
        window.setTimeout(() => setCopied(false), 1500);
      }
    } catch {
      onNotify('Copy failed', 'error');
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-3 backdrop-blur-sm sm:p-6"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="flex max-h-[92vh] w-full max-w-5xl flex-col overflow-hidden rounded-2xl border border-zinc-800 bg-zinc-950 shadow-2xl shadow-black/70">
        {/* Modal Header */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800/90 bg-zinc-900/70 px-4 py-2.5">
          <div className="min-w-0 flex-1">
            <h2 className="truncate text-sm font-medium text-zinc-100">
              {item.original_filename || item.title || `${item.kind} snippet`}
            </h2>
            <p className="text-[11px] tabular-nums text-zinc-500">
              {formatBytes(item.size_bytes)}
              {detectedLang ? ` · ${detectedLang}` : ''}
              {item.mime_type ? ` · ${item.mime_type}` : ''}
            </p>
          </div>

          <div className="flex items-center gap-1">
            {mode === 'image' && (
              <>
                <button
                  type="button"
                  onClick={() => setZoom((z) => Math.max(0.25, +(z - 0.25).toFixed(2)))}
                  className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-100"
                  title="Zoom out"
                >
                  <ZoomOut className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  onClick={() => setZoom(1)}
                  className="inline-flex h-8 items-center gap-1 rounded-lg px-2 text-xs tabular-nums text-zinc-300 transition hover:bg-zinc-800"
                  title="Reset zoom"
                >
                  <RotateCcw className="h-3 w-3" />
                  {Math.round(zoom * 100)}%
                </button>
                <button
                  type="button"
                  onClick={() => setZoom((z) => Math.min(4, +(z + 0.25).toFixed(2)))}
                  className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-100"
                  title="Zoom in"
                >
                  <ZoomIn className="h-4 w-4" />
                </button>
              </>
            )}

            {(mode === 'code' || mode === 'text-file') && isMarkdown && (
              <button
                type="button"
                onClick={() => setMdRendered((m) => !m)}
                className="h-8 rounded-lg border border-zinc-700/80 bg-zinc-800/70 px-2.5 text-xs font-medium text-zinc-200 transition hover:bg-zinc-800"
              >
                {mdRendered ? 'Raw' : 'Rendered'}
              </button>
            )}

            {(mode === 'image' || mode === 'code' || mode === 'text-file') && (
              <button
                type="button"
                onClick={handleCopy}
                className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-zinc-700/80 bg-zinc-800/70 px-2.5 text-xs font-medium text-zinc-100 transition hover:bg-zinc-700"
              >
                {copied ? (
                  <Check className="h-3.5 w-3.5 text-emerald-400" />
                ) : (
                  <Copy className="h-3.5 w-3.5" />
                )}
                <span>{copied ? 'Copied' : mode === 'image' ? 'Copy Image' : 'Copy'}</span>
              </button>
            )}

            {item.download_url && (
              <a
                href={item.download_url}
                download={item.original_filename || undefined}
                className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-indigo-500 px-2.5 text-xs font-medium text-white transition hover:bg-indigo-400"
              >
                <Download className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">Download</span>
              </a>
            )}

            {mode === 'pdf' && item.preview_url && (
              <a
                href={item.preview_url}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-100"
                title="Open in new tab"
              >
                <ExternalLink className="h-4 w-4" />
              </a>
            )}

            <button
              type="button"
              onClick={onClose}
              className="ml-1 inline-flex h-8 w-8 items-center justify-center rounded-lg text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-100"
              aria-label="Close preview"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Modal Body */}
        <div className="flex-1 overflow-auto bg-zinc-950 p-4">
          {mode === 'image' && item.preview_url && (
            <div
              className="flex min-h-[300px] items-center justify-center overflow-auto"
              onWheel={(e) => {
                if (e.ctrlKey || e.metaKey) {
                  e.preventDefault();
                  const delta = e.deltaY < 0 ? 0.15 : -0.15;
                  setZoom((z) => Math.min(4, Math.max(0.25, +(z + delta).toFixed(2))));
                }
              }}
            >
              <img
                src={item.preview_url}
                alt={item.original_filename || item.title || 'Preview'}
                style={{ transform: `scale(${zoom})`, transformOrigin: 'center' }}
                className="max-h-[75vh] max-w-full rounded-lg transition-transform duration-150"
              />
            </div>
          )}

          {(mode === 'code' || mode === 'text-file') && (
            <>
              {loadingText ? (
                <div className="flex items-center justify-center py-20 text-zinc-400">
                  <Loader2 className="mr-2 h-4 w-4 animate-spin text-indigo-400" />
                  <span className="text-sm">Loading file content...</span>
                </div>
              ) : (
                <>
                  {truncated && (
                    <p className="mb-3 rounded-lg border border-amber-500/25 bg-amber-500/10 px-3 py-2 text-xs text-amber-300">
                      Showing first 2 MiB of this file. Download to view the full file.
                    </p>
                  )}
                  {isMarkdown && mdRendered ? (
                    <div
                      className="drop-markdown mx-auto max-w-3xl py-1"
                      dangerouslySetInnerHTML={{ __html: markdownHtml }}
                    />
                  ) : (
                    <pre className="overflow-x-auto rounded-xl border border-zinc-800/80 bg-zinc-900/50 p-4 font-mono text-xs leading-relaxed sm:text-[13px]">
                      <code
                        className="hljs"
                        dangerouslySetInnerHTML={{ __html: highlightedHtml }}
                      />
                    </pre>
                  )}
                </>
              )}
            </>
          )}

          {mode === 'pdf' && item.preview_url && (
            <iframe
              src={item.preview_url}
              title={item.original_filename || 'PDF preview'}
              className="h-[76vh] w-full rounded-xl border border-zinc-800 bg-zinc-900"
            />
          )}

          {mode === 'video' && item.download_url && (
            <div className="flex items-center justify-center">
              <video
                src={item.preview_url || item.download_url}
                controls
                playsInline
                preload="metadata"
                className="max-h-[75vh] w-full rounded-xl border border-zinc-800 bg-black"
              />
            </div>
          )}

          {mode === 'audio' && item.download_url && (
            <div className="flex flex-col items-center justify-center gap-4 py-14">
              <p className="text-sm font-medium text-zinc-200">
                {item.original_filename || item.title}
              </p>
              <audio
                src={item.preview_url || item.download_url}
                controls
                preload="metadata"
                className="w-full max-w-lg"
              />
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
