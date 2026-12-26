import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../lib/api';
import type { ClipboardState, DropItem, StorageStats, SyncStatus } from '../lib/types';

export interface WsCallbacks {
  onWelcome: (channelId: string, clipboard: ClipboardState, storage: StorageStats) => void;
  onClipboardUpdated: (clipboard: ClipboardState, senderId?: string) => void;
  onClipboardAck: (clipboard: ClipboardState) => void;
  onItemCreated: (item: DropItem) => void;
  onItemUpdated: (item: DropItem) => void;
  onItemDeleted: (channelId: string, id: string, storage: StorageStats) => void;
  onItemsEvicted: (channelId: string, ids: string[], storage: StorageStats) => void;
  onStorageUpdated: (storage: StorageStats) => void;
  onChannelsUpdated: () => void;
  onReconnectResync: (channelId: string) => void;
  onChannelUnauthorized: (channelId: string) => void;
  onChannelDeleted: (channelId: string) => void;
}

export function useWebSocket(
  channelId: string | null,
  enabled: boolean,
  clientId: string,
  callbacks: WsCallbacks,
  reconnectEpoch = 0
) {
  const [status, setStatus] = useState<SyncStatus>('connecting');
  const cbRef = useRef(callbacks);
  cbRef.current = callbacks;

  const wsRef = useRef<WebSocket | null>(null);
  const reconnectTimerRef = useRef<number | null>(null);
  const pingTimerRef = useRef<number | null>(null);
  const backoffRef = useRef(500);
  const activeChannelRef = useRef<string | null>(null);
  const hasConnectedRef = useRef(false);
  const isUnmountedRef = useRef(false);
  const wakingRef = useRef(false);

  const clearTimers = () => {
    if (reconnectTimerRef.current !== null) {
      window.clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
    if (pingTimerRef.current !== null) {
      window.clearInterval(pingTimerRef.current);
      pingTimerRef.current = null;
    }
  };

  const connectRef = useRef<(targetChannelId: string) => void>(() => {});

  const scheduleReconnect = useCallback((targetChannelId: string, showWaking: boolean) => {
    if (isUnmountedRef.current || activeChannelRef.current !== targetChannelId) return;
    if (reconnectTimerRef.current !== null) return;
    if (showWaking) {
      setStatus('waking');
      wakingRef.current = true;
    }
    const delay = backoffRef.current;
    backoffRef.current = Math.min(15_000, Math.round(delay * 1.8));
    reconnectTimerRef.current = window.setTimeout(async () => {
      reconnectTimerRef.current = null;
      if (isUnmountedRef.current || activeChannelRef.current !== targetChannelId) return;
      try {
        await api.health();
        connectRef.current(targetChannelId);
      } catch {
        scheduleReconnect(targetChannelId, true);
      }
    }, delay);
  }, []);

  const connect = useCallback(
    (targetChannelId: string) => {
      if (isUnmountedRef.current || activeChannelRef.current !== targetChannelId) return;
      if (
        wsRef.current &&
        (wsRef.current.readyState === WebSocket.OPEN ||
          wsRef.current.readyState === WebSocket.CONNECTING)
      ) {
        return;
      }

      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const wsUrl = `${protocol}//${window.location.host}/ws/${encodeURIComponent(targetChannelId)}`;
      setStatus(wakingRef.current ? 'waking' : 'connecting');

      let ws: WebSocket;
      try {
        ws = new WebSocket(wsUrl);
      } catch {
        scheduleReconnect(targetChannelId, true);
        return;
      }
      wsRef.current = ws;

      ws.onopen = () => {
        if (isUnmountedRef.current || wsRef.current !== ws) {
          ws.close();
          return;
        }
        backoffRef.current = 500;
        const wasReconnect = hasConnectedRef.current;
        hasConnectedRef.current = true;
        wakingRef.current = false;
        setStatus('synced');

        if (pingTimerRef.current !== null) window.clearInterval(pingTimerRef.current);
        pingTimerRef.current = window.setInterval(() => {
          if (document.visibilityState === 'visible' && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'ping' }));
          }
        }, 25_000);

        if (wasReconnect) {
          cbRef.current.onReconnectResync(targetChannelId);
        }
      };

      ws.onmessage = (event) => {
        if (activeChannelRef.current !== targetChannelId) return;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(event.data as string) as Record<string, unknown>;
        } catch {
          return;
        }

        switch (msg.type) {
          case 'welcome':
            cbRef.current.onWelcome(
              targetChannelId,
              msg.clipboard as ClipboardState,
              msg.storage as StorageStats
            );
            break;
          case 'clipboard_updated':
            cbRef.current.onClipboardUpdated(
              {
                channel_id: msg.channel_id as string | undefined,
                content: msg.content as string,
                updated_at: msg.updated_at as string,
                version: msg.version as number,
              },
              msg.senderId as string | undefined
            );
            break;
          case 'clipboard_ack':
            cbRef.current.onClipboardAck({
              channel_id: msg.channel_id as string | undefined,
              content: msg.content as string,
              updated_at: msg.updated_at as string,
              version: msg.version as number,
            });
            break;
          case 'item_created':
            cbRef.current.onItemCreated(msg.item as DropItem);
            break;
          case 'item_updated':
            cbRef.current.onItemUpdated(msg.item as DropItem);
            break;
          case 'item_deleted':
            cbRef.current.onItemDeleted(
              (msg.channel_id as string) || targetChannelId,
              msg.id as string,
              msg.storage as StorageStats
            );
            break;
          case 'items_evicted':
            cbRef.current.onItemsEvicted(
              (msg.channel_id as string) || targetChannelId,
              msg.ids as string[],
              msg.storage as StorageStats
            );
            break;
          case 'storage_updated':
            cbRef.current.onStorageUpdated(msg.storage as StorageStats);
            break;
          case 'channels_updated':
            cbRef.current.onChannelsUpdated();
            break;
          default:
            break;
        }
      };

      ws.onclose = (event) => {
        if (wsRef.current === ws) wsRef.current = null;
        if (pingTimerRef.current !== null) {
          window.clearInterval(pingTimerRef.current);
          pingTimerRef.current = null;
        }
        if (isUnmountedRef.current || activeChannelRef.current !== targetChannelId) return;
        if (event.code === 4401) {
          setStatus('offline');
          cbRef.current.onChannelUnauthorized(targetChannelId);
          return;
        }
        if (event.code === 4404) {
          setStatus('offline');
          cbRef.current.onChannelDeleted(targetChannelId);
          return;
        }
        scheduleReconnect(targetChannelId, true);
      };

      ws.onerror = () => {
        // onclose handles reconnect cleanly
      };
    },
    [scheduleReconnect]
  );

  connectRef.current = connect;

  useEffect(() => {
    isUnmountedRef.current = false;
    clearTimers();
    if (wsRef.current) {
      const old = wsRef.current;
      wsRef.current = null;
      old.close();
    }
    hasConnectedRef.current = false;
    wakingRef.current = false;
    backoffRef.current = 500;

    if (!enabled || !channelId) {
      activeChannelRef.current = null;
      setStatus('offline');
      return;
    }

    activeChannelRef.current = channelId;
    connect(channelId);

    const handleVisibilityChange = () => {
      if (document.visibilityState !== 'visible') return;
      const ws = wsRef.current;
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        backoffRef.current = 500;
        scheduleReconnect(channelId, true);
      } else {
        api
          .health()
          .then(() => {
            if (activeChannelRef.current === channelId) {
              setStatus('synced');
              cbRef.current.onReconnectResync(channelId);
            }
          })
          .catch(() => {
            setStatus('waking');
            ws.close();
          });
      }
    };

    const handleOnline = () => {
      backoffRef.current = 500;
      scheduleReconnect(channelId, true);
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('online', handleOnline);

    return () => {
      isUnmountedRef.current = true;
      activeChannelRef.current = null;
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('online', handleOnline);
      clearTimers();
      if (wsRef.current) {
        const cur = wsRef.current;
        wsRef.current = null;
        cur.close();
      }
    };
  }, [channelId, enabled, reconnectEpoch, connect, scheduleReconnect]);

  const sendClipboardUpdate = useCallback(
    (content: string): boolean => {
      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'clipboard_update', content, clientId }));
        return true;
      }
      return false;
    },
    [clientId]
  );

  return { status, sendClipboardUpdate };
}
