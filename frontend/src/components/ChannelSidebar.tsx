import {
  Hash,
  Lock,
  LockOpen,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
} from 'lucide-react';
import type { Channel } from '../lib/types';

interface ChannelSidebarProps {
  channels: Channel[];
  activeChannelId: string | null;
  collapsed: boolean;
  onToggleCollapse: () => void;
  onSelectChannel: (channel: Channel) => void;
  onOpenNewChannel: () => void;
}

function ChannelIcon({ channel, active }: { channel: Channel; active: boolean }) {
  if (!channel.is_private) {
    return (
      <Hash
        className={`h-4 w-4 shrink-0 ${
          active ? 'text-indigo-400' : 'text-zinc-500 group-hover:text-zinc-300'
        }`}
      />
    );
  }
  if (channel.is_unlocked) {
    return (
      <LockOpen
        className={`h-3.5 w-3.5 shrink-0 ${
          active ? 'text-emerald-400' : 'text-emerald-500/80 group-hover:text-emerald-400'
        }`}
      />
    );
  }
  return (
    <Lock
      className={`h-3.5 w-3.5 shrink-0 ${
        active ? 'text-amber-400' : 'text-amber-500/80 group-hover:text-amber-400'
      }`}
    />
  );
}

export function ChannelSidebar({
  channels,
  activeChannelId,
  collapsed,
  onToggleCollapse,
  onSelectChannel,
  onOpenNewChannel,
}: ChannelSidebarProps) {
  return (
    <>
      {/* Desktop collapsible left sidebar */}
      <aside
        className={`hidden shrink-0 flex-col border-r border-zinc-800/80 bg-zinc-950/75 transition-[width] duration-200 lg:flex ${
          collapsed ? 'w-14' : 'w-56'
        }`}
      >
        <div
          className={`flex items-center border-b border-zinc-800/60 px-2.5 py-2.5 ${
            collapsed ? 'justify-center' : 'justify-between'
          }`}
        >
          {!collapsed && (
            <span className="px-1 text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
              Channels
            </span>
          )}
          <button
            type="button"
            onClick={onToggleCollapse}
            title={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            className="inline-flex h-7 w-7 items-center justify-center rounded-lg text-zinc-500 transition hover:bg-zinc-800 hover:text-zinc-200"
          >
            {collapsed ? (
              <PanelLeftOpen className="h-4 w-4" />
            ) : (
              <PanelLeftClose className="h-4 w-4" />
            )}
          </button>
        </div>

        <nav className="flex-1 space-y-1 overflow-y-auto p-2" aria-label="Channels">
          {channels.map((ch) => {
            const active = ch.id === activeChannelId;
            return (
              <button
                key={ch.id}
                type="button"
                onClick={() => onSelectChannel(ch)}
                title={ch.name}
                className={`group flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-xs font-medium transition ${
                  active
                    ? 'bg-indigo-500/15 text-zinc-100 ring-1 ring-indigo-500/35'
                    : 'text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200'
                } ${collapsed ? 'justify-center px-0' : ''}`}
              >
                <ChannelIcon channel={ch} active={active} />
                {!collapsed && (
                  <>
                    <span className="min-w-0 flex-1 truncate">{ch.name}</span>
                    {ch.item_count !== null && (
                      <span
                        className={`shrink-0 rounded-md px-1.5 py-0.5 text-[10px] tabular-nums ${
                          active ? 'bg-indigo-500/20 text-indigo-200' : 'bg-zinc-900 text-zinc-500'
                        }`}
                      >
                        {ch.item_count}
                      </span>
                    )}
                  </>
                )}
              </button>
            );
          })}
        </nav>

        <div className="border-t border-zinc-800/60 p-2">
          <button
            type="button"
            onClick={onOpenNewChannel}
            title="New Channel"
            className={`flex w-full items-center gap-2 rounded-xl border border-dashed border-zinc-800 py-2 text-xs font-medium text-zinc-400 transition hover:border-indigo-500/50 hover:bg-indigo-500/10 hover:text-indigo-200 ${
              collapsed ? 'justify-center px-0' : 'px-2.5'
            }`}
          >
            <Plus className="h-3.5 w-3.5 shrink-0" />
            {!collapsed && <span>New Channel</span>}
          </button>
        </div>
      </aside>

      {/* Mobile horizontal scrollable channel bar */}
      <div className="flex items-center gap-1.5 overflow-x-auto border-b border-zinc-800/70 bg-zinc-950/60 px-3 py-2 lg:hidden">
        {channels.map((ch) => {
          const active = ch.id === activeChannelId;
          return (
            <button
              key={ch.id}
              type="button"
              onClick={() => onSelectChannel(ch)}
              className={`group inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border px-3 text-xs font-medium transition ${
                active
                  ? 'border-indigo-500/50 bg-indigo-500/15 text-zinc-100'
                  : 'border-zinc-800 bg-zinc-900/70 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200'
              }`}
            >
              <ChannelIcon channel={ch} active={active} />
              <span className="max-w-[130px] truncate">{ch.name}</span>
              {ch.item_count !== null && (
                <span className="text-[10px] tabular-nums text-zinc-500">{ch.item_count}</span>
              )}
            </button>
          );
        })}

        <button
          type="button"
          onClick={onOpenNewChannel}
          aria-label="New channel"
          title="New Channel"
          className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-dashed border-zinc-700 bg-zinc-900/60 text-zinc-400 transition hover:border-indigo-500/60 hover:text-indigo-300"
        >
          <Plus className="h-4 w-4" />
        </button>
      </div>
    </>
  );
}
