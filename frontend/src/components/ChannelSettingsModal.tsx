import React, { useEffect, useState } from 'react';
import { Loader2, Lock, ShieldCheck, Trash2, X } from 'lucide-react';
import { ApiError, api } from '../lib/api';
import type { Channel } from '../lib/types';

interface ChannelSettingsModalProps {
  channel: Channel | null;
  open: boolean;
  onClose: () => void;
  onUpdated: (channel: Channel) => void;
  onLocked: (channel: Channel) => void;
  onDeleted: (channelId: string) => void;
  onNotify: (text: string, tone?: 'neutral' | 'success' | 'error') => void;
}

export function ChannelSettingsModal({
  channel,
  open,
  onClose,
  onUpdated,
  onLocked,
  onDeleted,
  onNotify,
}: ChannelSettingsModalProps) {
  const [name, setName] = useState('');
  const [newPin, setNewPin] = useState('');
  const [savingName, setSavingName] = useState(false);
  const [savingPin, setSavingPin] = useState(false);
  const [locking, setLocking] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open || !channel) return;
    setName(channel.name);
    setNewPin('');
    setConfirmDelete(false);
    setError(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, channel, onClose]);

  if (!open || !channel) return null;

  const handleRename = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed || trimmed === channel.name || savingName) return;
    setSavingName(true);
    setError(null);
    try {
      const updated = await api.updateChannel(channel.id, { name: trimmed });
      onUpdated(updated);
      onNotify(`Renamed to ${updated.name}`, 'success');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Rename failed.');
    } finally {
      setSavingName(false);
    }
  };

  const handleSetPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newPin.trim();
    if (!trimmed || savingPin) return;
    setSavingPin(true);
    setError(null);
    try {
      const updated = await api.updateChannel(channel.id, { pin: trimmed });
      setNewPin('');
      onUpdated(updated);
      onNotify(
        channel.is_private
          ? 'Password updated (other browsers must re-unlock)'
          : 'Channel is now private',
        'success'
      );
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not update password.');
    } finally {
      setSavingPin(false);
    }
  };

  const handleRemovePassword = async () => {
    if (savingPin) return;
    setSavingPin(true);
    setError(null);
    try {
      const updated = await api.updateChannel(channel.id, { pin: null });
      setNewPin('');
      onUpdated(updated);
      onNotify('Password removed — channel is now public', 'success');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not remove password.');
    } finally {
      setSavingPin(false);
    }
  };

  const handleLockNow = async () => {
    if (locking) return;
    setLocking(true);
    setError(null);
    try {
      const res = await api.lockChannel(channel.id);
      onLocked(res.channel);
      onClose();
      onNotify(`Locked ${channel.name}`);
    } catch {
      setError('Failed to lock channel.');
    } finally {
      setLocking(false);
    }
  };

  const handleDelete = async () => {
    if (deleting) return;
    setDeleting(true);
    setError(null);
    try {
      await api.deleteChannel(channel.id);
      onDeleted(channel.id);
      onClose();
      onNotify(`Deleted channel "${channel.name}"`);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to delete channel.');
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full max-w-md overflow-hidden rounded-2xl border border-zinc-800 bg-zinc-950 shadow-2xl shadow-black/60">
        <div className="flex items-center justify-between border-b border-zinc-800/80 bg-zinc-900/60 px-4 py-3">
          <div className="min-w-0">
            <h2 className="truncate text-sm font-semibold text-zinc-100">
              Channel Settings · {channel.name}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close settings"
            className="rounded-lg p-1 text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-5 p-4">
          {error && (
            <p className="rounded-lg border border-rose-500/25 bg-rose-500/10 px-3 py-1.5 text-xs text-rose-300">
              {error}
            </p>
          )}

          {/* Rename */}
          <form onSubmit={handleRename} className="space-y-2">
            <label htmlFor="settings-channel-name" className="block text-xs font-medium text-zinc-300">
              Rename Channel
            </label>
            <div className="flex gap-2">
              <input
                id="settings-channel-name"
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                maxLength={64}
                className="min-w-0 flex-1 rounded-xl border border-zinc-700/80 bg-zinc-900/80 px-3 py-2 text-xs text-zinc-100 focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20 focus:outline-none"
              />
              <button
                type="submit"
                disabled={!name.trim() || name.trim() === channel.name || savingName}
                className="inline-flex h-9 shrink-0 items-center gap-1 rounded-xl border border-zinc-700 bg-zinc-800 px-3 text-xs font-medium text-zinc-100 transition hover:bg-zinc-700 disabled:cursor-not-allowed disabled:opacity-45"
              >
                {savingName && <Loader2 className="h-3 w-3 animate-spin" />}
                <span>Save</span>
              </button>
            </div>
          </form>

          {/* Password / Privacy */}
          <div className="space-y-2.5 border-t border-zinc-800/80 pt-4">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-zinc-300">Access Protection</span>
              <span
                className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium ${
                  channel.is_private
                    ? 'border-amber-500/30 bg-amber-500/10 text-amber-300'
                    : 'border-emerald-500/25 bg-emerald-500/10 text-emerald-300'
                }`}
              >
                {channel.is_private ? (
                  <>
                    <Lock className="h-2.5 w-2.5" /> Private
                  </>
                ) : (
                  <>
                    <ShieldCheck className="h-2.5 w-2.5" /> Public
                  </>
                )}
              </span>
            </div>

            {channel.is_default ? (
              <p className="rounded-xl border border-zinc-800 bg-zinc-900/50 px-3 py-2 text-[11px] text-zinc-400">
                The default Public channel stays open so the app and mobile Share Sheet always work instantly without a PIN.
              </p>
            ) : (
              <>
                <form onSubmit={handleSetPassword} className="flex gap-2">
                  <input
                    type="password"
                    value={newPin}
                    onChange={(e) => setNewPin(e.target.value)}
                    maxLength={128}
                    placeholder={
                      channel.is_private ? 'New PIN / password' : 'Set PIN / password to make private'
                    }
                    className="min-w-0 flex-1 rounded-xl border border-zinc-700/80 bg-zinc-900/80 px-3 py-2 font-mono text-xs text-zinc-100 placeholder:font-sans placeholder:text-zinc-500 focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20 focus:outline-none"
                  />
                  <button
                    type="submit"
                    disabled={!newPin.trim() || savingPin}
                    className="inline-flex h-9 shrink-0 items-center gap-1 rounded-xl bg-indigo-500 px-3 text-xs font-medium text-white transition hover:bg-indigo-400 disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    {savingPin && <Loader2 className="h-3 w-3 animate-spin" />}
                    <span>{channel.is_private ? 'Change' : 'Set PIN'}</span>
                  </button>
                </form>

                {channel.is_private && (
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={handleLockNow}
                      disabled={locking}
                      className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 text-xs font-medium text-amber-200 transition hover:bg-amber-500/20"
                    >
                      <Lock className="h-3.5 w-3.5" />
                      <span>Lock Now</span>
                    </button>
                    <button
                      type="button"
                      onClick={handleRemovePassword}
                      disabled={savingPin}
                      className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-zinc-700/80 bg-zinc-900 px-3 text-xs font-medium text-zinc-300 transition hover:bg-zinc-800 hover:text-white"
                    >
                      <span>Remove Password (Make Public)</span>
                    </button>
                  </div>
                )}
              </>
            )}
          </div>

          {/* Danger Zone: Delete Channel */}
          <div className="space-y-2 border-t border-zinc-800/80 pt-4">
            <span className="block text-xs font-medium text-zinc-300">Delete Channel</span>
            {channel.is_default ? (
              <p className="text-[11px] text-zinc-500">
                The default Public channel cannot be deleted.
              </p>
            ) : !confirmDelete ? (
              <button
                type="button"
                onClick={() => setConfirmDelete(true)}
                className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 text-xs font-medium text-rose-300 transition hover:bg-rose-500/20"
              >
                <Trash2 className="h-3.5 w-3.5" />
                <span>Delete Channel &amp; Files</span>
              </button>
            ) : (
              <div className="rounded-xl border border-rose-500/35 bg-rose-500/10 p-3">
                <p className="text-xs text-rose-200">
                  Permanently delete <strong>{channel.name}</strong> and all its items and uploaded files?
                </p>
                <div className="mt-2.5 flex items-center gap-2">
                  <button
                    type="button"
                    onClick={handleDelete}
                    disabled={deleting}
                    className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-rose-500 px-3 text-xs font-medium text-white transition hover:bg-rose-400 disabled:opacity-50"
                  >
                    {deleting && <Loader2 className="h-3 w-3 animate-spin" />}
                    <span>Yes, Delete Everything</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmDelete(false)}
                    className="h-8 rounded-lg border border-zinc-700 bg-zinc-900 px-3 text-xs font-medium text-zinc-300 hover:bg-zinc-800"
                  >
                    Cancel
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
