import React, { useEffect, useState } from 'react';
import { Hash, Loader2, Lock, X } from 'lucide-react';
import { ApiError, api } from '../lib/api';
import type { Channel } from '../lib/types';

interface NewChannelModalProps {
  open: boolean;
  onClose: () => void;
  onCreated: (channel: Channel) => void;
}

export function NewChannelModal({ open, onClose, onCreated }: NewChannelModalProps) {
  const [name, setName] = useState('');
  const [isPrivate, setIsPrivate] = useState(false);
  const [pin, setPin] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setName('');
    setIsPrivate(false);
    setPin('');
    setError(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed || busy) return;
    if (isPrivate && !pin.trim()) {
      setError('Enter a PIN or password, or turn off Private.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const created = await api.createChannel({
        name: trimmed,
        pin: isPrivate ? pin.trim() : null,
      });
      onCreated(created);
      onClose();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to create channel.');
    } finally {
      setBusy(false);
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
          <h2 className="text-sm font-semibold text-zinc-100">New Channel</h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close modal"
            className="rounded-lg p-1 text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4 p-4">
          <div className="space-y-1.5">
            <label htmlFor="new-channel-name" className="block text-xs font-medium text-zinc-300">
              Channel Name
            </label>
            <div className="relative">
              <span className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-zinc-500">
                {isPrivate ? <Lock className="h-3.5 w-3.5 text-amber-400" /> : <Hash className="h-4 w-4" />}
              </span>
              <input
                id="new-channel-name"
                type="text"
                value={name}
                onChange={(e) => {
                  setError(null);
                  setName(e.target.value);
                }}
                maxLength={64}
                autoFocus
                placeholder="e.g. Work, Secrets, Phone Photos"
                className="w-full rounded-xl border border-zinc-700/80 bg-zinc-900/80 py-2 pr-3 pl-9 text-sm text-zinc-100 placeholder:text-zinc-500 focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20 focus:outline-none"
              />
            </div>
          </div>

          <div className="flex items-center justify-between rounded-xl border border-zinc-800/90 bg-zinc-900/50 px-3.5 py-2.5">
            <div>
              <p className="text-xs font-medium text-zinc-200">Private Channel</p>
              <p className="text-[11px] text-zinc-500">
                Protect items &amp; live clipboard with a PIN or password
              </p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={isPrivate}
              onClick={() => {
                setError(null);
                setIsPrivate((v) => !v);
              }}
              className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition ${
                isPrivate ? 'bg-indigo-500' : 'bg-zinc-700'
              }`}
            >
              <span
                className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white transition ${
                  isPrivate ? 'translate-x-4.5' : 'translate-x-1'
                }`}
              />
            </button>
          </div>

          {isPrivate && (
            <div className="space-y-1.5">
              <label htmlFor="new-channel-pin" className="block text-xs font-medium text-zinc-300">
                PIN / Password
              </label>
              <input
                id="new-channel-pin"
                type="password"
                value={pin}
                onChange={(e) => {
                  setError(null);
                  setPin(e.target.value);
                }}
                maxLength={128}
                placeholder="Choose a PIN or password"
                className="w-full rounded-xl border border-zinc-700/80 bg-zinc-900/80 px-3.5 py-2 font-mono text-sm text-zinc-100 placeholder:font-sans placeholder:text-zinc-500 focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20 focus:outline-none"
              />
              <p className="text-[11px] text-zinc-500">
                This browser will be unlocked automatically after creation.
              </p>
            </div>
          )}

          {error && (
            <p className="rounded-lg border border-rose-500/25 bg-rose-500/10 px-3 py-1.5 text-xs text-rose-300">
              {error}
            </p>
          )}

          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={onClose}
              className="h-9 rounded-xl border border-zinc-800 px-3.5 text-xs font-medium text-zinc-300 transition hover:bg-zinc-800"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={!name.trim() || busy}
              className="inline-flex h-9 items-center gap-1.5 rounded-xl bg-indigo-500 px-4 text-xs font-medium text-white transition hover:bg-indigo-400 disabled:cursor-not-allowed disabled:opacity-45"
            >
              {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              <span>Create Channel</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
