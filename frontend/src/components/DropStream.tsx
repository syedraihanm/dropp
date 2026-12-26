import { Inbox, Loader2, Upload } from 'lucide-react';
import type { DropItem, FilterKey } from '../lib/types';
import { ItemCard } from './ItemCard';

interface DropStreamProps {
  items: DropItem[];
  total: number;
  loading: boolean;
  filter: FilterKey;
  searchQuery: string;
  onFilterChange: (next: FilterKey) => void;
  onPreview: (item: DropItem) => void;
  onTogglePin: (item: DropItem) => void;
  onDelete: (item: DropItem) => void;
  onLoadMore: () => void;
  onPickFiles: () => void;
  onNotify: (text: string, tone?: 'neutral' | 'success' | 'error') => void;
}

const FILTERS: Array<{ key: FilterKey; label: string }> = [
  { key: 'all', label: 'All' },
  { key: 'text_code', label: 'Text & Code' },
  { key: 'images', label: 'Images' },
  { key: 'files', label: 'Files' },
  { key: 'links', label: 'Links' },
  { key: 'pinned', label: 'Pinned' },
];

export function DropStream({
  items,
  total,
  loading,
  filter,
  searchQuery,
  onFilterChange,
  onPreview,
  onTogglePin,
  onDelete,
  onLoadMore,
  onPickFiles,
  onNotify,
}: DropStreamProps) {
  const hasMore = items.length < total;

  return (
    <section className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          {FILTERS.map((chip) => {
            const active = filter === chip.key;
            return (
              <button
                key={chip.key}
                type="button"
                onClick={() => onFilterChange(chip.key)}
                className={`h-8 rounded-full border px-3 text-xs font-medium transition ${
                  active
                    ? 'border-indigo-500/50 bg-indigo-500/15 text-indigo-200'
                    : 'border-zinc-800/90 bg-zinc-900/60 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200'
                }`}
              >
                {chip.label}
              </button>
            );
          })}
        </div>

        <span className="text-[11px] tabular-nums text-zinc-500">
          {total} item{total === 1 ? '' : 's'}
        </span>
      </div>

      {loading && items.length === 0 ? (
        <div className="flex items-center justify-center rounded-2xl border border-zinc-800/70 bg-zinc-900/40 py-16 text-zinc-400">
          <Loader2 className="mr-2 h-4 w-4 animate-spin text-indigo-400" />
          <span className="text-sm">Loading drops...</span>
        </div>
      ) : items.length === 0 ? (
        <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-zinc-800 bg-zinc-900/30 px-6 py-16 text-center">
          <div className="mb-3 flex h-11 w-11 items-center justify-center rounded-xl border border-zinc-800 bg-zinc-900 text-zinc-500">
            <Inbox className="h-5 w-5" />
          </div>
          <p className="text-sm font-medium text-zinc-200">
            {searchQuery || filter !== 'all' ? 'No matching drops' : 'Your stream is empty'}
          </p>
          <p className="mt-1 max-w-sm text-xs text-zinc-500">
            {searchQuery || filter !== 'all'
              ? 'Try another search query or switch filter chips.'
              : 'Press Ctrl+V anywhere to drop text, code, URLs, or screenshots — or drag files & folders onto this window.'}
          </p>
          {!searchQuery && filter === 'all' && (
            <button
              type="button"
              onClick={onPickFiles}
              className="mt-4 inline-flex h-8 items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-800/80 px-3 text-xs font-medium text-zinc-200 transition hover:border-indigo-500/50 hover:bg-zinc-800"
            >
              <Upload className="h-3.5 w-3.5 text-indigo-400" />
              <span>Upload Files</span>
            </button>
          )}
        </div>
      ) : (
        <div className="space-y-3">
          {items.map((item) => (
            <ItemCard
              key={item.id}
              item={item}
              onPreview={onPreview}
              onTogglePin={onTogglePin}
              onDelete={onDelete}
              onNotify={onNotify}
            />
          ))}

          {hasMore && (
            <div className="flex justify-center pt-2">
              <button
                type="button"
                onClick={onLoadMore}
                disabled={loading}
                className="inline-flex h-9 items-center gap-2 rounded-xl border border-zinc-800 bg-zinc-900/70 px-4 text-xs font-medium text-zinc-300 transition hover:border-zinc-700 hover:bg-zinc-800 disabled:opacity-50"
              >
                {loading && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                <span>Load more ({total - items.length} remaining)</span>
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
