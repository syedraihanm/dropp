import { useState } from 'react';
import {
  Check,
  Clipboard,
  Copy,
  Maximize2,
  Minimize2,
  Plus,
  Trash2,
} from 'lucide-react';
import { copyTextToClipboard } from '../lib/format';
import type { SyncStatus } from '../lib/types';

interface LiveClipboardProps {
  value: string;
  onChange: (next: string) => void;
  onClear: () => void;
  onSaveToStream: () => void;
  savingToStream: boolean;
  syncState: 'synced' | 'syncing' | 'pending';
  wsStatus: SyncStatus;
  onNotify: (text: string) => void;
}

export function LiveClipboard({
  value,
  onChange,
  onClear,
  onSaveToStream,
  savingToStream,
  syncState,
  wsStatus,
  onNotify,
}: LiveClipboardProps) {
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    if (!value) return;
    const ok = await copyTextToClipboard(value);
    if (ok) {
      setCopied(true);
      onNotify('Copied live clipboard');
      window.setTimeout(() => setCopied(false), 1500);
    }
  };

  const statusBadge = (() => {
    if (wsStatus === 'waking' || wsStatus === 'offline') {
      return {
        label: 'Waking server...',
        dot: 'bg-amber-400 animate-pulse',
        text: 'text-amber-300/90',
      };
    }
    if (wsStatus === 'connecting') {
      return {
        label: 'Connecting...',
        dot: 'bg-zinc-400 animate-pulse',
        text: 'text-zinc-400',
      };
    }
    if (syncState === 'pending' || syncState === 'syncing') {
      return {
        label: 'Syncing...',
        dot: 'bg-indigo-400 animate-pulse',
        text: 'text-indigo-300',
      };
    }
    return {
      label: 'Synced',
      dot: 'bg-emerald-400',
      text: 'text-zinc-400',
    };
  })();

  return (
    <section className="overflow-hidden rounded-2xl border border-zinc-800/90 bg-zinc-900/60 shadow-lg shadow-black/25 backdrop-blur-sm">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800/70 px-3.5 py-2">
        <div className="flex items-center gap-2.5">
          <div className="flex items-center gap-1.5 text-xs font-medium text-zinc-200">
            <Clipboard className="h-3.5 w-3.5 text-indigo-400" />
            <span>Live Clipboard</span>
          </div>
          <span
            className={`inline-flex items-center gap-1.5 rounded-full border border-zinc-800 bg-zinc-950/70 px-2 py-0.5 text-[11px] font-medium ${statusBadge.text}`}
          >
            <span className={`h-1.5 w-1.5 rounded-full ${statusBadge.dot}`} />
            {statusBadge.label}
          </span>
          {value.length > 0 && (
            <span className="hidden text-[11px] tabular-nums text-zinc-500 sm:inline">
              {value.length.toLocaleString()} chars
            </span>
          )}
        </div>

        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={handleCopy}
            disabled={!value}
            className="inline-flex h-7 items-center gap-1.5 rounded-lg px-2 text-xs font-medium text-zinc-300 transition hover:bg-zinc-800 hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
            title="Copy all"
          >
            {copied ? (
              <Check className="h-3.5 w-3.5 text-emerald-400" />
            ) : (
              <Copy className="h-3.5 w-3.5" />
            )}
            <span className="hidden sm:inline">{copied ? 'Copied' : 'Copy All'}</span>
          </button>

          <button
            type="button"
            onClick={onSaveToStream}
            disabled={!value.trim() || savingToStream}
            className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-indigo-500/30 bg-indigo-500/10 px-2 text-xs font-medium text-indigo-300 transition hover:bg-indigo-500/20 disabled:cursor-not-allowed disabled:opacity-40"
            title="Save clipboard to Drop Stream"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>Save to Stream</span>
          </button>

          <button
            type="button"
            onClick={onClear}
            disabled={!value}
            className="inline-flex h-7 items-center gap-1 rounded-lg px-2 text-xs font-medium text-zinc-400 transition hover:bg-zinc-800 hover:text-rose-300 disabled:cursor-not-allowed disabled:opacity-40"
            title="Clear clipboard"
          >
            <Trash2 className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">Clear</span>
          </button>

          <button
            type="button"
            onClick={() => setExpanded((e) => !e)}
            className="inline-flex h-7 w-7 items-center justify-center rounded-lg text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-200"
            title={expanded ? 'Collapse scratchpad' : 'Expand scratchpad'}
            aria-label={expanded ? 'Collapse scratchpad' : 'Expand scratchpad'}
          >
            {expanded ? (
              <Minimize2 className="h-3.5 w-3.5" />
            ) : (
              <Maximize2 className="h-3.5 w-3.5" />
            )}
          </button>
        </div>
      </div>

      <textarea
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder="Type or paste here to sync live across all your devices... (or press Ctrl+V outside to drop directly into the stream)"
        rows={expanded ? 9 : 3}
        spellCheck={false}
        className="w-full resize-none bg-transparent px-3.5 py-2.5 font-mono text-xs leading-relaxed text-zinc-100 placeholder:font-sans placeholder:text-zinc-500 focus:outline-none sm:text-[13px]"
      />
    </section>
  );
}
