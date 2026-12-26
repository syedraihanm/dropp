import { HardDrive } from 'lucide-react';
import { formatBytes } from '../lib/format';
import type { StorageStats } from '../lib/types';

interface StorageBarProps {
  stats: StorageStats | null;
}

export function StorageBar({ stats }: StorageBarProps) {
  if (!stats) return null;

  const pct = Math.min(100, Math.max(0, stats.percent));
  const barColor =
    pct >= 80
      ? 'bg-rose-500'
      : pct >= 60
        ? 'bg-amber-400'
        : 'bg-indigo-500';

  const tooltip = [
    `Used: ${formatBytes(stats.used_bytes)} / ${stats.max_storage_gb} GB (${pct.toFixed(1)}%)`,
    `Pinned: ${formatBytes(stats.pinned_bytes)} (protected)`,
    `Unpinned: ${formatBytes(stats.unpinned_bytes)}`,
    `Auto-evicts >${Math.round(stats.high_watermark * 100)}% down to ${Math.round(
      stats.low_watermark * 100
    )}% or unpinned >${stats.retention_days}d`,
  ].join('\n');

  return (
    <div
      title={tooltip}
      className="flex items-center gap-2 rounded-lg border border-zinc-800/80 bg-zinc-900/70 px-2.5 py-1.5"
    >
      <HardDrive className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
      <div className="flex flex-col gap-0.5">
        <div className="flex items-center gap-1.5 text-[11px] leading-none font-medium tabular-nums text-zinc-300">
          <span>{formatBytes(stats.used_bytes)}</span>
          <span className="text-zinc-600">/</span>
          <span className="text-zinc-400">{stats.max_storage_gb} GB</span>
        </div>
        <div className="h-1 w-20 overflow-hidden rounded-full bg-zinc-800 sm:w-24">
          <div
            className={`h-full rounded-full transition-all duration-300 ${barColor}`}
            style={{ width: `${Math.max(pct, stats.used_bytes > 0 ? 2 : 0)}%` }}
          />
        </div>
      </div>
    </div>
  );
}
