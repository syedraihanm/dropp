import { AlertCircle, CheckCircle2, FolderArchive, Loader2, X } from 'lucide-react';
import { formatBytes } from '../lib/format';
import type { UploadTask } from '../lib/types';

interface UploadQueueProps {
  tasks: UploadTask[];
  onDismiss: (id: string) => void;
  onCancel: (id: string) => void;
  onClearDone: () => void;
}

export function UploadQueue({ tasks, onDismiss, onCancel, onClearDone }: UploadQueueProps) {
  if (tasks.length === 0) return null;

  const activeCount = tasks.filter(
    (t) => t.status === 'zipping' || t.status === 'uploading'
  ).length;
  const doneCount = tasks.filter((t) => t.status === 'done' || t.status === 'cancelled').length;

  return (
    <div className="fixed right-4 bottom-4 z-40 w-[min(340px,calc(100vw-2rem))] overflow-hidden rounded-2xl border border-zinc-800/90 bg-zinc-900/95 shadow-2xl shadow-black/60 backdrop-blur-md">
      <div className="flex items-center justify-between border-b border-zinc-800/80 px-3 py-2">
        <span className="text-xs font-medium text-zinc-200">
          {activeCount > 0 ? `Uploading ${activeCount} item${activeCount > 1 ? 's' : ''}` : 'Uploads'}
        </span>
        {doneCount > 0 && (
          <button
            type="button"
            onClick={onClearDone}
            className="text-[11px] font-medium text-zinc-400 transition hover:text-zinc-200"
          >
            Clear done
          </button>
        )}
      </div>

      <ul className="max-h-60 divide-y divide-zinc-800/60 overflow-y-auto">
        {tasks.map((task) => (
          <li key={task.id} className="px-3 py-2.5">
            <div className="flex items-center gap-2">
              {task.status === 'zipping' ? (
                <FolderArchive className="h-4 w-4 shrink-0 animate-pulse text-indigo-400" />
              ) : task.status === 'uploading' ? (
                <Loader2 className="h-4 w-4 shrink-0 animate-spin text-indigo-400" />
              ) : task.status === 'done' ? (
                <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />
              ) : (
                <AlertCircle className="h-4 w-4 shrink-0 text-rose-400" />
              )}

              <div className="min-w-0 flex-1">
                <p className="truncate text-xs font-medium text-zinc-200">{task.name}</p>
                <p className="text-[11px] tabular-nums text-zinc-400">
                  {task.status === 'zipping' && 'Zipping folder client-side...'}
                  {task.status === 'uploading' &&
                    `${formatBytes(task.loaded)} / ${formatBytes(task.size)} (${Math.round(
                      task.progress
                    )}%)`}
                  {task.status === 'done' && `Uploaded · ${formatBytes(task.size)}`}
                  {task.status === 'cancelled' && 'Cancelled'}
                  {task.status === 'error' && (task.error || 'Failed')}
                </p>
              </div>

              {(task.status === 'uploading' && task.abort) ? (
                <button
                  type="button"
                  onClick={() => onCancel(task.id)}
                  className="rounded-md p-1 text-zinc-500 transition hover:bg-zinc-800 hover:text-zinc-200"
                  aria-label="Cancel upload"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              ) : task.status !== 'zipping' ? (
                <button
                  type="button"
                  onClick={() => onDismiss(task.id)}
                  className="rounded-md p-1 text-zinc-500 transition hover:bg-zinc-800 hover:text-zinc-200"
                  aria-label="Dismiss"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              ) : null}
            </div>

            {(task.status === 'uploading' || task.status === 'zipping') && (
              <div className="mt-1.5 h-1 overflow-hidden rounded-full bg-zinc-800">
                <div
                  className={`h-full rounded-full transition-all duration-150 ${
                    task.status === 'zipping'
                      ? 'w-1/2 animate-pulse bg-indigo-400/70'
                      : 'bg-indigo-500'
                  }`}
                  style={
                    task.status === 'uploading'
                      ? { width: `${Math.max(2, task.progress)}%` }
                      : undefined
                  }
                />
              </div>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
