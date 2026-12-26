import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDownToLine,
  Hash,
  Loader2,
  Lock,
  LockOpen,
  Search,
  Settings,
  Undo2,
  Upload,
  WifiOff,
  X,
} from 'lucide-react';
import { ChannelSettingsModal } from './components/ChannelSettingsModal';
import { ChannelSidebar } from './components/ChannelSidebar';
import { ChannelUnlockCard } from './components/ChannelUnlockCard';
import { DropStream } from './components/DropStream';
import { LiveClipboard } from './components/LiveClipboard';
import { NewChannelModal } from './components/NewChannelModal';
import { PreviewModal } from './components/PreviewModal';
import { StorageBar } from './components/StorageBar';
import { UploadQueue } from './components/UploadQueue';
import { useGlobalPaste } from './hooks/useGlobalPaste';
import { useWebSocket } from './hooks/useWebSocket';
import { ApiError, api, uploadFileWithProgress } from './lib/api';
import { extractDroppedEntries } from './lib/folderZip';
import type {
  Channel,
  ClipboardState,
  DropItem,
  FilterKey,
  StorageStats,
  ToastMessage,
  UploadTask,
} from './lib/types';

function readInitialChannelSlug(): string | null {
  const params = new URLSearchParams(window.location.search);
  const q = params.get('channel')?.trim();
  if (q) return q;
  const match = window.location.pathname.match(/^\/c\/([^/?#]+)/);
  if (match) return decodeURIComponent(match[1]);
  return null;
}

function itemMatchesFilter(item: DropItem, filter: FilterKey, query: string): boolean {
  if (filter === 'text_code' && item.kind !== 'text' && item.kind !== 'code') return false;
  if (filter === 'images' && item.kind !== 'image') return false;
  if (filter === 'files' && item.kind !== 'file') return false;
  if (filter === 'links' && item.kind !== 'link') return false;
  if (filter === 'pinned' && !item.is_pinned) return false;

  const q = query.trim().toLowerCase();
  if (!q) return true;
  const hay = [item.title, item.content, item.original_filename, item.url, item.language]
    .filter(Boolean)
    .join('\n')
    .toLowerCase();
  return hay.includes(q);
}

export default function App() {
  const clientId = useMemo(
    () =>
      typeof crypto !== 'undefined' && crypto.randomUUID
        ? crypto.randomUUID()
        : Math.random().toString(36).slice(2),
    []
  );

  const [bootState, setBootState] = useState<'loading' | 'ready'>('loading');
  const [serverWakingOnBoot, setServerWakingOnBoot] = useState(false);

  const [channels, setChannels] = useState<Channel[]>([]);
  const [activeChannelId, setActiveChannelId] = useState<string | null>(null);
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem('drop_sidebar_collapsed') === '1';
    } catch {
      return false;
    }
  });
  const [newChannelOpen, setNewChannelOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [wsEpoch, setWsEpoch] = useState(0);

  const [items, setItems] = useState<DropItem[]>([]);
  const [total, setTotal] = useState(0);
  const [loadingItems, setLoadingItems] = useState(false);
  const [filter, setFilter] = useState<FilterKey>('all');
  const [searchInput, setSearchInput] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [storage, setStorage] = useState<StorageStats | null>(null);

  const [clipboardText, setClipboardText] = useState('');
  const [clipboardSyncState, setClipboardSyncState] = useState<'synced' | 'syncing' | 'pending'>(
    'synced'
  );
  const [savingClipboard, setSavingClipboard] = useState(false);
  const clipboardVersionRef = useRef(0);
  const clipboardDirtyRef = useRef(false);
  const clipboardDebounceRef = useRef<number | null>(null);
  const pendingClipboardRef = useRef<{ channelId: string; text: string } | null>(null);

  const [previewItem, setPreviewItem] = useState<DropItem | null>(null);
  const [uploads, setUploads] = useState<UploadTask[]>([]);
  const [isDragging, setIsDragging] = useState(false);
  const [toasts, setToasts] = useState<ToastMessage[]>([]);

  const dragCounterRef = useRef(0);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const filterRef = useRef(filter);
  const queryRef = useRef(debouncedQuery);
  const activeChannelIdRef = useRef<string | null>(activeChannelId);
  filterRef.current = filter;
  queryRef.current = debouncedQuery;
  activeChannelIdRef.current = activeChannelId;

  const pendingDeletesRef = useRef<Map<string, { timer: number; item: DropItem }>>(new Map());
  const toastTimersRef = useRef<Map<string, number>>(new Map());

  const activeChannel = useMemo(
    () => channels.find((c) => c.id === activeChannelId) ?? null,
    [channels, activeChannelId]
  );
  const isLocked = Boolean(activeChannel && activeChannel.is_private && !activeChannel.is_unlocked);
  const canInteract = Boolean(bootState === 'ready' && activeChannel && !isLocked);

  const dismissToast = useCallback((id: string) => {
    const t = toastTimersRef.current.get(id);
    if (t !== undefined) {
      window.clearTimeout(t);
      toastTimersRef.current.delete(id);
    }
    setToasts((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const pushToast = useCallback(
    (toast: Omit<ToastMessage, 'id'>, durationMs = 3200) => {
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      setToasts((prev) => [...prev.slice(-3), { ...toast, id }]);
      const timer = window.setTimeout(() => dismissToast(id), durationMs);
      toastTimersRef.current.set(id, timer);
      return id;
    },
    [dismissToast]
  );

  const notify = useCallback(
    (text: string, tone: 'neutral' | 'success' | 'error' = 'neutral') => {
      pushToast({ text, tone }, tone === 'error' ? 4200 : 2600);
    },
    [pushToast]
  );

  const syncUrlToChannel = useCallback((channelId: string) => {
    const url = `/?channel=${encodeURIComponent(channelId)}`;
    if (window.location.pathname + window.location.search !== url) {
      window.history.replaceState({}, '', url);
    }
  }, []);

  const refreshChannels = useCallback(async (): Promise<Channel[]> => {
    const res = await api.listChannels();
    setChannels(res.channels);
    return res.channels;
  }, []);

  // Load channels immediately on startup (no global login prompt)
  useEffect(() => {
    let cancelled = false;
    let attempt = 0;

    const init = async () => {
      try {
        const [chRes, stRes] = await Promise.all([api.listChannels(), api.getStorage()]);
        if (cancelled) return;
        setServerWakingOnBoot(false);
        setChannels(chRes.channels);
        setStorage(stRes);

        const desired = readInitialChannelSlug();
        const found = desired ? chRes.channels.find((c) => c.id === desired) : undefined;
        const defaultCh = chRes.channels.find((c) => c.is_default) ?? chRes.channels[0];
        const chosen = found ?? defaultCh;
        if (chosen) {
          setActiveChannelId(chosen.id);
          syncUrlToChannel(chosen.id);
        }
        setBootState('ready');
      } catch {
        if (cancelled) return;
        setServerWakingOnBoot(true);
        attempt += 1;
        const delay = Math.min(8000, 600 * Math.pow(1.6, attempt));
        window.setTimeout(() => {
          if (!cancelled) void init();
        }, delay);
      }
    };

    void init();
    return () => {
      cancelled = true;
    };
  }, [syncUrlToChannel]);

  // Show feedback after PWA share-target redirect
  useEffect(() => {
    if (bootState !== 'ready') return;
    const params = new URLSearchParams(window.location.search);
    if (params.get('shared') === '1') {
      notify('Shared to Public channel', 'success');
      params.delete('shared');
      const qs = params.toString();
      window.history.replaceState({}, '', qs ? `/?${qs}` : '/');
    }
  }, [bootState, notify]);

  const toggleSidebar = useCallback(() => {
    setSidebarCollapsed((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem('drop_sidebar_collapsed', next ? '1' : '0');
      } catch {
        // ignore storage errors
      }
      return next;
    });
  }, []);

  // Flush any pending debounced clipboard edit to its original channel before switching
  const flushPendingClipboard = useCallback(
    (fallbackSend?: (text: string) => boolean) => {
      if (clipboardDebounceRef.current !== null) {
        window.clearTimeout(clipboardDebounceRef.current);
        clipboardDebounceRef.current = null;
      }
      const pending = pendingClipboardRef.current;
      if (!pending) return;
      pendingClipboardRef.current = null;
      clipboardDirtyRef.current = false;

      if (fallbackSend && pending.channelId === activeChannelIdRef.current) {
        if (fallbackSend(pending.text)) return;
      }
      void api.setClipboard(pending.channelId, pending.text, clientId).catch(() => {});
    },
    [clientId]
  );

  const selectChannel = useCallback(
    (channelId: string) => {
      if (channelId === activeChannelIdRef.current) return;
      flushPendingClipboard();
      setActiveChannelId(channelId);
      setItems([]);
      setTotal(0);
      setClipboardText('');
      setClipboardSyncState('synced');
      clipboardVersionRef.current = 0;
      clipboardDirtyRef.current = false;
      setPreviewItem(null);
      setSearchInput('');
      setDebouncedQuery('');
      setFilter('all');
      setIsDragging(false);
      dragCounterRef.current = 0;
      syncUrlToChannel(channelId);
    },
    [flushPendingClipboard, syncUrlToChannel]
  );

  // Debounce search query
  useEffect(() => {
    const t = window.setTimeout(() => setDebouncedQuery(searchInput), 180);
    return () => window.clearTimeout(t);
  }, [searchInput]);

  // Global Ctrl+K / Cmd+K search shortcut (when active channel is unlocked)
  useEffect(() => {
    if (!canInteract) return;
    const handleKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      }
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [canInteract]);

  const markChannelLocked = useCallback((channelId: string) => {
    setChannels((prev) =>
      prev.map((c) => (c.id === channelId ? { ...c, is_unlocked: false, item_count: null } : c))
    );
    if (activeChannelIdRef.current === channelId) {
      setItems([]);
      setTotal(0);
      setClipboardText('');
      setPreviewItem(null);
      clipboardVersionRef.current = 0;
      clipboardDirtyRef.current = false;
    }
  }, []);

  const fetchItems = useCallback(
    async (channelId: string, opts?: { offset?: number; append?: boolean; silent?: boolean }) => {
      const offset = opts?.offset ?? 0;
      const append = opts?.append ?? false;
      if (!opts?.silent) setLoadingItems(true);
      try {
        const res = await api.listItems({
          channelId,
          kind: filterRef.current,
          q: queryRef.current,
          limit: 50,
          offset,
        });
        if (activeChannelIdRef.current !== channelId) return;
        setStorage(res.storage);
        setTotal(res.total);
        const hiddenIds = pendingDeletesRef.current;
        const visible = res.items.filter((i) => !hiddenIds.has(i.id));
        if (append) {
          setItems((prev) => {
            const seen = new Set(prev.map((x) => x.id));
            return [...prev, ...visible.filter((x) => !seen.has(x.id))];
          });
        } else {
          setItems(visible);
        }
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          markChannelLocked(channelId);
        }
      } finally {
        if (!opts?.silent && activeChannelIdRef.current === channelId) {
          setLoadingItems(false);
        }
      }
    },
    [markChannelLocked]
  );

  // Refetch items whenever active unlocked channel, filter, or search changes
  useEffect(() => {
    if (!canInteract || !activeChannelId) return;
    void fetchItems(activeChannelId, { offset: 0, append: false });
  }, [canInteract, activeChannelId, filter, debouncedQuery, fetchItems]);

  // Load initial per-channel clipboard when channel is active & unlocked
  useEffect(() => {
    if (!canInteract || !activeChannelId) return;
    const cid = activeChannelId;
    api
      .getClipboard(cid)
      .then((cb) => {
        if (
          activeChannelIdRef.current === cid &&
          !clipboardDirtyRef.current &&
          cb.version >= clipboardVersionRef.current
        ) {
          clipboardVersionRef.current = cb.version;
          setClipboardText(cb.content);
        }
      })
      .catch((err) => {
        if (err instanceof ApiError && err.status === 401) {
          markChannelLocked(cid);
        }
      });
  }, [canInteract, activeChannelId, markChannelLocked]);

  const upsertIncomingItem = useCallback((incoming: DropItem, isNew = false) => {
    if (incoming.channel_id !== activeChannelIdRef.current) return;
    if (pendingDeletesRef.current.has(incoming.id)) return;
    const matches = itemMatchesFilter(incoming, filterRef.current, queryRef.current);
    setItems((prev) => {
      const idx = prev.findIndex((x) => x.id === incoming.id);
      if (idx >= 0) {
        if (!matches) {
          setTotal((t) => Math.max(0, t - 1));
          return prev.filter((x) => x.id !== incoming.id);
        }
        const next = [...prev];
        next[idx] = incoming;
        return next;
      }
      if (!matches) return prev;
      if (isNew) {
        setTotal((t) => t + 1);
        return [incoming, ...prev];
      }
      return prev;
    });
    setPreviewItem((cur) => (cur && cur.id === incoming.id ? incoming : cur));
  }, []);

  const applyRemoteClipboard = useCallback(
    (cb: ClipboardState, senderId?: string) => {
      if (cb.channel_id && cb.channel_id !== activeChannelIdRef.current) return;
      if (senderId && senderId === clientId) {
        clipboardVersionRef.current = Math.max(clipboardVersionRef.current, cb.version);
        return;
      }
      if (cb.version >= clipboardVersionRef.current && !clipboardDirtyRef.current) {
        clipboardVersionRef.current = cb.version;
        setClipboardText(cb.content);
        setClipboardSyncState('synced');
      }
    },
    [clientId]
  );

  const { status: wsStatus, sendClipboardUpdate } = useWebSocket(
    activeChannelId,
    canInteract,
    clientId,
    {
      onWelcome: (cid, cb, stats) => {
        if (cid !== activeChannelIdRef.current) return;
        setStorage(stats);
        applyRemoteClipboard(cb);
      },
      onClipboardUpdated: (cb, senderId) => {
        applyRemoteClipboard(cb, senderId);
      },
      onClipboardAck: (cb) => {
        if (cb.channel_id && cb.channel_id !== activeChannelIdRef.current) return;
        clipboardVersionRef.current = Math.max(clipboardVersionRef.current, cb.version);
        if (!clipboardDirtyRef.current) setClipboardSyncState('synced');
      },
      onItemCreated: (item) => {
        upsertIncomingItem(item, true);
        api.getStorage().then(setStorage).catch(() => {});
      },
      onItemUpdated: (item) => {
        upsertIncomingItem(item, false);
      },
      onItemDeleted: (cid, id, stats) => {
        setStorage(stats);
        if (cid !== activeChannelIdRef.current) return;
        setItems((prev) => {
          const exists = prev.some((x) => x.id === id);
          if (exists) setTotal((t) => Math.max(0, t - 1));
          return prev.filter((x) => x.id !== id);
        });
        setPreviewItem((cur) => (cur && cur.id === id ? null : cur));
      },
      onItemsEvicted: (cid, ids, stats) => {
        setStorage(stats);
        if (cid !== activeChannelIdRef.current) return;
        const evictedSet = new Set(ids);
        setItems((prev) => {
          const next = prev.filter((x) => !evictedSet.has(x.id));
          const removed = prev.length - next.length;
          if (removed > 0) setTotal((t) => Math.max(0, t - removed));
          return next;
        });
        setPreviewItem((cur) => (cur && evictedSet.has(cur.id) ? null : cur));
        if (ids.length > 0) {
          notify(`Auto-evicted ${ids.length} old unpinned file${ids.length > 1 ? 's' : ''}`);
        }
      },
      onStorageUpdated: (stats) => {
        setStorage(stats);
      },
      onChannelsUpdated: () => {
        void refreshChannels().then((list) => {
          const curId = activeChannelIdRef.current;
          if (!curId) return;
          const stillThere = list.find((c) => c.id === curId);
          if (!stillThere) {
            const fallback = list.find((c) => c.is_default) ?? list[0];
            if (fallback) selectChannel(fallback.id);
          }
        });
      },
      onReconnectResync: (cid) => {
        if (cid !== activeChannelIdRef.current) return;
        void refreshChannels().catch(() => {});
        api
          .getClipboard(cid)
          .then((cb) => applyRemoteClipboard(cb))
          .catch(() => {});
        void fetchItems(cid, { offset: 0, append: false, silent: true });
      },
      onChannelUnauthorized: (cid) => {
        // Re-check /api/channels first: if THIS browser just changed the password,
        // its cookie is already valid so reconnect cleanly without flashing locked UI.
        void refreshChannels()
          .then((list) => {
            const target = list.find((c) => c.id === cid);
            if (!target) {
              const fallback = list.find((c) => c.is_default) ?? list[0];
              if (fallback) selectChannel(fallback.id);
            } else if (target.is_private && !target.is_unlocked) {
              markChannelLocked(cid);
            } else {
              window.setTimeout(() => setWsEpoch((n) => n + 1), 150);
            }
          })
          .catch(() => {
            markChannelLocked(cid);
          });
      },
      onChannelDeleted: (cid) => {
        void refreshChannels().then((list) => {
          if (activeChannelIdRef.current === cid) {
            const fallback = list.find((c) => c.is_default) ?? list[0];
            if (fallback) selectChannel(fallback.id);
          }
        });
      },
    },
    wsEpoch
  );

  // Flush clipboard updates over WS (with REST fallback)
  const commitClipboard = useCallback(
    (targetChannelId: string, nextText: string) => {
      pendingClipboardRef.current = null;
      if (targetChannelId === activeChannelIdRef.current) {
        clipboardDirtyRef.current = false;
        setClipboardSyncState('syncing');
        const sentViaWs = sendClipboardUpdate(nextText);
        if (sentViaWs) return;
      }
      api
        .setClipboard(targetChannelId, nextText, clientId)
        .then((cb) => {
          if (targetChannelId === activeChannelIdRef.current) {
            clipboardVersionRef.current = Math.max(clipboardVersionRef.current, cb.version);
            if (!clipboardDirtyRef.current) setClipboardSyncState('synced');
          }
        })
        .catch((err) => {
          if (err instanceof ApiError && err.status === 401) {
            markChannelLocked(targetChannelId);
          } else if (targetChannelId === activeChannelIdRef.current) {
            setClipboardSyncState('pending');
          }
        });
    },
    [sendClipboardUpdate, clientId, markChannelLocked]
  );

  const handleClipboardChange = useCallback(
    (next: string) => {
      const cid = activeChannelIdRef.current;
      if (!cid || !canInteract) return;
      setClipboardText(next);
      clipboardDirtyRef.current = true;
      pendingClipboardRef.current = { channelId: cid, text: next };
      setClipboardSyncState('pending');
      if (clipboardDebounceRef.current !== null) {
        window.clearTimeout(clipboardDebounceRef.current);
      }
      clipboardDebounceRef.current = window.setTimeout(() => {
        clipboardDebounceRef.current = null;
        commitClipboard(cid, next);
      }, 250);
    },
    [canInteract, commitClipboard]
  );

  const handleClipboardClear = useCallback(() => {
    const cid = activeChannelIdRef.current;
    if (!cid || !canInteract) return;
    if (clipboardDebounceRef.current !== null) {
      window.clearTimeout(clipboardDebounceRef.current);
      clipboardDebounceRef.current = null;
    }
    setClipboardText('');
    commitClipboard(cid, '');
  }, [canInteract, commitClipboard]);

  const handleSaveClipboardToStream = useCallback(async () => {
    const cid = activeChannelIdRef.current;
    const trimmed = clipboardText.trim();
    if (!cid || !trimmed || savingClipboard || !canInteract) return;
    setSavingClipboard(true);
    try {
      const created = await api.createItem({ channel_id: cid, content: clipboardText });
      upsertIncomingItem(created, true);
      void refreshChannels().catch(() => {});
      notify(`Saved as ${created.kind}`, 'success');
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        markChannelLocked(cid);
      } else {
        notify('Failed to save to stream', 'error');
      }
    } finally {
      setSavingClipboard(false);
    }
  }, [clipboardText, savingClipboard, canInteract, upsertIncomingItem, refreshChannels, markChannelLocked, notify]);

  // Upload queue helpers (scoped to target channel)
  const updateUploadTask = useCallback((id: string, patch: Partial<UploadTask>) => {
    setUploads((prev) => prev.map((t) => (t.id === id ? { ...t, ...patch } : t)));
  }, []);

  const startFileUpload = useCallback(
    (file: File, targetChannelId: string, existingTaskId?: string) => {
      const id = existingTaskId || `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const { promise, abort } = uploadFileWithProgress(file, targetChannelId, (loaded, totalSize) => {
        const pct = totalSize > 0 ? (loaded / totalSize) * 100 : 0;
        updateUploadTask(id, { loaded, size: totalSize, progress: pct, status: 'uploading' });
      });

      if (existingTaskId) {
        updateUploadTask(id, {
          name: file.name,
          size: file.size,
          loaded: 0,
          progress: 0,
          status: 'uploading',
          abort,
        });
      } else {
        setUploads((prev) => [
          ...prev,
          {
            id,
            channelId: targetChannelId,
            name: file.name,
            size: file.size,
            loaded: 0,
            progress: 0,
            status: 'uploading',
            abort,
          },
        ]);
      }

      promise
        .then((res) => {
          updateUploadTask(id, { loaded: file.size, progress: 100, status: 'done', abort: undefined });
          setStorage(res.storage);
          for (const created of res.items) {
            upsertIncomingItem(created, true);
          }
          void refreshChannels().catch(() => {});
          window.setTimeout(() => {
            setUploads((prev) => prev.filter((t) => !(t.id === id && t.status === 'done')));
          }, 4000);
        })
        .catch((err) => {
          if (err instanceof ApiError && err.status === 401) {
            markChannelLocked(targetChannelId);
          }
          const cancelled = err instanceof ApiError && err.message === 'Upload cancelled';
          updateUploadTask(id, {
            status: cancelled ? 'cancelled' : 'error',
            error: cancelled ? undefined : err instanceof Error ? err.message : 'Upload failed',
            abort: undefined,
          });
        });
    },
    [updateUploadTask, upsertIncomingItem, refreshChannels, markChannelLocked]
  );

  const enqueueFiles = useCallback(
    (files: File[]) => {
      const cid = activeChannelIdRef.current;
      if (!cid || !canInteract) return;
      for (const file of files) {
        startFileUpload(file, cid);
      }
    },
    [canInteract, startFileUpload]
  );

  const enqueueDroppedEntries = useCallback(
    (dataTransfer: DataTransfer) => {
      const cid = activeChannelIdRef.current;
      if (!cid || !canInteract) return;
      const { files, folders } = extractDroppedEntries(dataTransfer);
      for (const file of files) startFileUpload(file, cid);
      for (const folder of folders) {
        const taskId = `zip-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        setUploads((prev) => [
          ...prev,
          {
            id: taskId,
            channelId: cid,
            name: folder.name,
            size: 0,
            loaded: 0,
            progress: 0,
            status: 'zipping',
          },
        ]);
        folder
          .prepare()
          .then((zipFile) => {
            startFileUpload(zipFile, cid, taskId);
          })
          .catch(() => {
            updateUploadTask(taskId, { status: 'error', error: 'Could not zip folder' });
          });
      }
    },
    [canInteract, startFileUpload, updateUploadTask]
  );

  // Global Ctrl+V disabled when viewing a locked channel
  useGlobalPaste({
    enabled: canInteract,
    onPasteFiles: (files) => {
      enqueueFiles(files);
      notify(`Uploading ${files.length} pasted item${files.length > 1 ? 's' : ''}`);
    },
    onPasteText: (text) => {
      const cid = activeChannelIdRef.current;
      if (!cid) return;
      api
        .createItem({ channel_id: cid, content: text })
        .then((created) => {
          upsertIncomingItem(created, true);
          void refreshChannels().catch(() => {});
          notify(
            created.kind === 'link'
              ? 'Dropped link (fetching title...)'
              : created.kind === 'code'
                ? `Dropped ${created.language || 'code'} snippet`
                : 'Dropped text note',
            'success'
          );
        })
        .catch((err) => {
          if (err instanceof ApiError && err.status === 401) {
            markChannelLocked(cid);
          } else {
            notify('Failed to save pasted content', 'error');
          }
        });
    },
  });

  // Full-window drag-and-drop disabled when viewing a locked channel
  useEffect(() => {
    if (!canInteract) {
      setIsDragging(false);
      dragCounterRef.current = 0;
      return;
    }

    const hasFiles = (e: DragEvent) =>
      Boolean(e.dataTransfer && Array.from(e.dataTransfer.types).includes('Files'));

    const onDragEnter = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragCounterRef.current += 1;
      setIsDragging(true);
    };

    const onDragOver = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    };

    const onDragLeave = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragCounterRef.current = Math.max(0, dragCounterRef.current - 1);
      if (dragCounterRef.current === 0) setIsDragging(false);
    };

    const onDrop = (e: DragEvent) => {
      if (!e.dataTransfer) return;
      e.preventDefault();
      dragCounterRef.current = 0;
      setIsDragging(false);
      enqueueDroppedEntries(e.dataTransfer);
    };

    window.addEventListener('dragenter', onDragEnter);
    window.addEventListener('dragover', onDragOver);
    window.addEventListener('dragleave', onDragLeave);
    window.addEventListener('drop', onDrop);

    return () => {
      window.removeEventListener('dragenter', onDragEnter);
      window.removeEventListener('dragover', onDragOver);
      window.removeEventListener('dragleave', onDragLeave);
      window.removeEventListener('drop', onDrop);
    };
  }, [canInteract, enqueueDroppedEntries]);

  // Flush pending delayed deletes on page unload
  useEffect(() => {
    const flushDeletes = () => {
      for (const [id, entry] of pendingDeletesRef.current.entries()) {
        window.clearTimeout(entry.timer);
        void api.deleteItem(id, true).catch(() => {});
      }
      pendingDeletesRef.current.clear();
    };
    window.addEventListener('pagehide', flushDeletes);
    return () => window.removeEventListener('pagehide', flushDeletes);
  }, []);

  const handleTogglePin = useCallback(
    async (item: DropItem) => {
      const nextPin = !item.is_pinned;
      try {
        const updated = await api.updateItem(item.id, { is_pinned: nextPin });
        upsertIncomingItem(updated, false);
        api.getStorage().then(setStorage).catch(() => {});
        notify(nextPin ? 'Pinned (protected from auto-eviction)' : 'Unpinned');
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          markChannelLocked(item.channel_id);
        } else {
          notify('Could not update pin state', 'error');
        }
      }
    },
    [upsertIncomingItem, markChannelLocked, notify]
  );

  const handleDeleteWithUndo = useCallback(
    (item: DropItem) => {
      setItems((prev) => prev.filter((x) => x.id !== item.id));
      setTotal((t) => Math.max(0, t - 1));
      setPreviewItem((cur) => (cur && cur.id === item.id ? null : cur));

      const timer = window.setTimeout(() => {
        pendingDeletesRef.current.delete(item.id);
        api
          .deleteItem(item.id)
          .then((res) => {
            setStorage(res.storage);
            void refreshChannels().catch(() => {});
          })
          .catch(() => {
            upsertIncomingItem(item, true);
            notify('Failed to delete item', 'error');
          });
      }, 5000);

      pendingDeletesRef.current.set(item.id, { timer, item });

      const toastId = pushToast(
        {
          text: `Deleted ${item.original_filename || item.title || item.kind}`,
          undoLabel: 'Undo',
          onUndo: () => {
            const pending = pendingDeletesRef.current.get(item.id);
            if (!pending) return;
            window.clearTimeout(pending.timer);
            pendingDeletesRef.current.delete(item.id);
            dismissToast(toastId);
            if (item.channel_id === activeChannelIdRef.current) {
              setItems((prev) => {
                if (!itemMatchesFilter(item, filterRef.current, queryRef.current)) return prev;
                return [...prev, item].sort((a, b) => b.created_at.localeCompare(a.created_at));
              });
              setTotal((t) => t + 1);
            }
            notify('Restored', 'success');
          },
        },
        5000
      );
    },
    [pushToast, dismissToast, upsertIncomingItem, refreshChannels, notify]
  );

  const handleQuickLock = async () => {
    if (!activeChannel || !activeChannel.is_private) return;
    flushPendingClipboard();
    try {
      const res = await api.lockChannel(activeChannel.id);
      setChannels((prev) => prev.map((c) => (c.id === res.channel.id ? res.channel : c)));
      markChannelLocked(activeChannel.id);
      notify(`Locked ${activeChannel.name}`);
    } catch {
      notify('Could not lock channel', 'error');
    }
  };

  if (bootState === 'loading') {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-3 text-zinc-400">
        <Loader2 className="h-5 w-5 animate-spin text-indigo-400" />
        <p className="text-xs font-medium">
          {serverWakingOnBoot ? 'Waking server...' : 'Loading Drop...'}
        </p>
      </div>
    );
  }

  return (
    <div className="flex min-h-screen flex-col">
      {/* Hidden manual file picker */}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={(e: React.ChangeEvent<HTMLInputElement>) => {
          if (e.target.files && e.target.files.length > 0) {
            enqueueFiles(Array.from(e.target.files));
            e.target.value = '';
          }
        }}
      />

      {/* Sticky Top Header */}
      <header className="sticky top-0 z-30 border-b border-zinc-800/80 bg-zinc-950/85 backdrop-blur-md">
        <div className="flex items-center gap-2.5 px-3 py-2.5 sm:gap-3 sm:px-5">
          <div className="flex shrink-0 items-center gap-2">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg border border-indigo-500/35 bg-indigo-500/15 text-indigo-400">
              <ArrowDownToLine className="h-4 w-4" />
            </div>
            <span className="hidden text-sm font-semibold tracking-tight text-zinc-100 sm:inline">
              Drop
            </span>
          </div>

          {/* Instant Search scoped to active channel (Ctrl+K) */}
          <div className="relative min-w-0 flex-1 max-w-2xl">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-zinc-500" />
            <input
              ref={searchInputRef}
              type="text"
              value={searchInput}
              disabled={!canInteract}
              onChange={(e) => setSearchInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  if (searchInput) setSearchInput('');
                  else searchInputRef.current?.blur();
                }
              }}
              placeholder={
                isLocked
                  ? `Unlock ${activeChannel?.name ?? 'channel'} to search...`
                  : `Search in #${activeChannel?.name ?? 'channel'}...`
              }
              className="h-8 w-full rounded-lg border border-zinc-800/90 bg-zinc-900/75 pr-14 pl-8 text-xs text-zinc-100 placeholder:text-zinc-500 focus:border-indigo-500/70 focus:ring-2 focus:ring-indigo-500/20 focus:outline-none disabled:cursor-not-allowed disabled:opacity-50"
            />
            {searchInput ? (
              <button
                type="button"
                onClick={() => setSearchInput('')}
                className="absolute top-1/2 right-2 -translate-y-1/2 rounded p-0.5 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200"
                aria-label="Clear search"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            ) : (
              <kbd className="pointer-events-none absolute top-1/2 right-2 hidden -translate-y-1/2 rounded border border-zinc-700/80 bg-zinc-800/80 px-1.5 py-0.5 font-mono text-[10px] text-zinc-400 sm:inline-block">
                Ctrl+K
              </kbd>
            )}
          </div>

          <div className="ml-auto flex shrink-0 items-center gap-2">
            <div className="hidden md:block">
              <StorageBar stats={storage} />
            </div>

            <button
              type="button"
              disabled={!canInteract}
              onClick={() => fileInputRef.current?.click()}
              className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg bg-indigo-500 px-2.5 text-xs font-medium text-white transition hover:bg-indigo-400 disabled:cursor-not-allowed disabled:opacity-45 sm:px-3"
            >
              <Upload className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">Upload</span>
            </button>
          </div>
        </div>

        {/* Compact mobile storage bar */}
        <div className="flex justify-center border-t border-zinc-800/60 px-3 py-1.5 md:hidden">
          <StorageBar stats={storage} />
        </div>
      </header>

      {/* Body Layout: Collapsible Channel Sidebar + Main Workspace */}
      <div className="flex flex-1 flex-col lg:flex-row">
        <ChannelSidebar
          channels={channels}
          activeChannelId={activeChannelId}
          collapsed={sidebarCollapsed}
          onToggleCollapse={toggleSidebar}
          onSelectChannel={(ch) => selectChannel(ch.id)}
          onOpenNewChannel={() => setNewChannelOpen(true)}
        />

        {/* Non-intrusive Wake Pill */}
        {canInteract && (wsStatus === 'waking' || wsStatus === 'offline') && (
          <div className="pointer-events-none fixed top-16 left-1/2 z-40 -translate-x-1/2">
            <div className="inline-flex items-center gap-2 rounded-full border border-amber-500/35 bg-zinc-900/95 px-3.5 py-1.5 text-xs font-medium text-amber-300 shadow-xl backdrop-blur-md">
              <WifiOff className="h-3.5 w-3.5 animate-pulse" />
              <span>Waking server...</span>
            </div>
          </div>
        )}

        <main className="min-w-0 flex-1 pb-24">
          {activeChannel && (
            <div className="mx-auto max-w-5xl space-y-5 px-3 pt-4 sm:px-5 sm:pt-5">
              {/* Active Channel Header Bar */}
              <div className="flex items-center justify-between gap-3">
                <div className="flex min-w-0 items-center gap-2.5">
                  <div
                    className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-xl border ${
                      !activeChannel.is_private
                        ? 'border-indigo-500/30 bg-indigo-500/10 text-indigo-400'
                        : activeChannel.is_unlocked
                          ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-400'
                          : 'border-amber-500/30 bg-amber-500/10 text-amber-400'
                    }`}
                  >
                    {!activeChannel.is_private ? (
                      <Hash className="h-4 w-4" />
                    ) : activeChannel.is_unlocked ? (
                      <LockOpen className="h-4 w-4" />
                    ) : (
                      <Lock className="h-4 w-4" />
                    )}
                  </div>
                  <div className="min-w-0">
                    <h1 className="truncate text-base font-semibold tracking-tight text-zinc-100">
                      {activeChannel.name}
                    </h1>
                    <p className="text-[11px] text-zinc-500">
                      {!activeChannel.is_private
                        ? activeChannel.is_default
                          ? 'Public · Default channel (Share Sheet target)'
                          : 'Public channel · No PIN required'
                        : activeChannel.is_unlocked
                          ? 'Private · Unlocked on this browser'
                          : 'Private · Locked'}
                    </p>
                  </div>
                </div>

                {!isLocked && (
                  <div className="flex shrink-0 items-center gap-1.5">
                    {activeChannel.is_private && activeChannel.is_unlocked && (
                      <button
                        type="button"
                        onClick={() => void handleQuickLock()}
                        title="Lock channel now"
                        className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 text-xs font-medium text-amber-300 transition hover:bg-amber-500/20"
                      >
                        <Lock className="h-3.5 w-3.5" />
                        <span className="hidden sm:inline">Lock</span>
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={() => setSettingsOpen(true)}
                      title="Channel settings"
                      aria-label="Channel settings"
                      className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-zinc-800/90 bg-zinc-900/70 text-zinc-400 transition hover:border-zinc-700 hover:text-zinc-100"
                    >
                      <Settings className="h-4 w-4" />
                    </button>
                  </div>
                )}
              </div>

              {isLocked ? (
                <ChannelUnlockCard
                  channel={activeChannel}
                  onUnlocked={(unlockedChannel) => {
                    setChannels((prev) =>
                      prev.map((c) => (c.id === unlockedChannel.id ? unlockedChannel : c))
                    );
                    notify(`Unlocked ${unlockedChannel.name}`, 'success');
                  }}
                />
              ) : (
                <>
                  <LiveClipboard
                    value={clipboardText}
                    onChange={handleClipboardChange}
                    onClear={handleClipboardClear}
                    onSaveToStream={() => void handleSaveClipboardToStream()}
                    savingToStream={savingClipboard}
                    syncState={clipboardSyncState}
                    wsStatus={wsStatus}
                    onNotify={(text) => notify(text, 'success')}
                  />

                  <div className="flex flex-wrap items-center justify-between gap-2 px-1 text-[11px] text-zinc-500">
                    <span>
                      Press{' '}
                      <kbd className="rounded border border-zinc-800 bg-zinc-900 px-1 py-0.5 font-mono text-[10px] text-zinc-300">
                        Ctrl+V
                      </kbd>{' '}
                      anywhere to drop into <strong>{activeChannel.name}</strong>
                    </span>
                    <span className="hidden sm:inline">
                      Drag files or folders onto this window to upload (folders auto-zip)
                    </span>
                  </div>

                  <DropStream
                    items={items}
                    total={total}
                    loading={loadingItems}
                    filter={filter}
                    searchQuery={debouncedQuery}
                    onFilterChange={setFilter}
                    onPreview={setPreviewItem}
                    onTogglePin={(item) => void handleTogglePin(item)}
                    onDelete={handleDeleteWithUndo}
                    onLoadMore={() =>
                      activeChannelId && void fetchItems(activeChannelId, { offset: items.length, append: true })
                    }
                    onPickFiles={() => fileInputRef.current?.click()}
                    onNotify={notify}
                  />
                </>
              )}
            </div>
          )}
        </main>
      </div>

      {/* Full-Window Drag-and-Drop Overlay */}
      {isDragging && canInteract && activeChannel && (
        <div className="pointer-events-none fixed inset-0 z-50 flex items-center justify-center bg-zinc-950/80 p-6 backdrop-blur-sm">
          <div className="flex max-w-md flex-col items-center rounded-3xl border-2 border-dashed border-indigo-400/80 bg-indigo-500/10 px-10 py-12 text-center shadow-2xl">
            <div className="mb-3 flex h-14 w-14 items-center justify-center rounded-2xl bg-indigo-500/20 text-indigo-300">
              <Upload className="h-7 w-7" />
            </div>
            <p className="text-lg font-semibold text-white">Drop into {activeChannel.name}</p>
            <p className="mt-1 text-xs text-indigo-200/80">
              Files stream straight to disk · Folders are zipped automatically
            </p>
          </div>
        </div>
      )}

      {/* Upload Queue */}
      <UploadQueue
        tasks={uploads}
        onDismiss={(id) => setUploads((prev) => prev.filter((t) => t.id !== id))}
        onCancel={(id) => {
          const target = uploads.find((t) => t.id === id);
          target?.abort?.();
        }}
        onClearDone={() =>
          setUploads((prev) =>
            prev.filter((t) => t.status === 'zipping' || t.status === 'uploading')
          )
        }
      />

      {/* Preview Modal */}
      <PreviewModal item={previewItem} onClose={() => setPreviewItem(null)} onNotify={notify} />

      {/* New Channel Modal */}
      <NewChannelModal
        open={newChannelOpen}
        onClose={() => setNewChannelOpen(false)}
        onCreated={(created) => {
          setChannels((prev) => [...prev, created]);
          selectChannel(created.id);
          notify(`Created ${created.name}`, 'success');
        }}
      />

      {/* Channel Settings Modal */}
      <ChannelSettingsModal
        channel={activeChannel}
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        onUpdated={(updated) => {
          setChannels((prev) => prev.map((c) => (c.id === updated.id ? updated : c)));
        }}
        onLocked={(lockedChannel) => {
          setChannels((prev) => prev.map((c) => (c.id === lockedChannel.id ? lockedChannel : c)));
          markChannelLocked(lockedChannel.id);
        }}
        onDeleted={(deletedId) => {
          setChannels((prev) => {
            const next = prev.filter((c) => c.id !== deletedId);
            if (activeChannelIdRef.current === deletedId) {
              const fallback = next.find((c) => c.is_default) ?? next[0];
              if (fallback) {
                window.setTimeout(() => selectChannel(fallback.id), 0);
              }
            }
            return next;
          });
          api.getStorage().then(setStorage).catch(() => {});
        }}
        onNotify={notify}
      />

      {/* Toasts (including 5s Undo for deletes) */}
      {toasts.length > 0 && (
        <div className="fixed bottom-4 left-1/2 z-50 flex -translate-x-1/2 flex-col items-center gap-2 sm:left-4 sm:translate-x-0 sm:items-start">
          {toasts.map((toast) => (
            <div
              key={toast.id}
              className={`flex items-center gap-3 rounded-xl border px-3.5 py-2 text-xs font-medium shadow-xl backdrop-blur-md ${
                toast.tone === 'error'
                  ? 'border-rose-500/35 bg-zinc-900/95 text-rose-200'
                  : toast.tone === 'success'
                    ? 'border-emerald-500/30 bg-zinc-900/95 text-emerald-200'
                    : 'border-zinc-700/80 bg-zinc-900/95 text-zinc-100'
              }`}
            >
              <span>{toast.text}</span>
              {toast.onUndo && (
                <button
                  type="button"
                  onClick={toast.onUndo}
                  className="inline-flex items-center gap-1 rounded-md bg-indigo-500/20 px-2 py-0.5 text-[11px] font-semibold text-indigo-300 transition hover:bg-indigo-500/35"
                >
                  <Undo2 className="h-3 w-3" />
                  {toast.undoLabel || 'Undo'}
                </button>
              )}
              <button
                type="button"
                onClick={() => dismissToast(toast.id)}
                className="text-zinc-500 transition hover:text-zinc-200"
                aria-label="Dismiss notification"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
