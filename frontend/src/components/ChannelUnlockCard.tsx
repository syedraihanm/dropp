import React, { useEffect, useRef, useState } from 'react';
import { Eye, EyeOff, Loader2, Lock } from 'lucide-react';
import { ApiError, api } from '../lib/api';
import type { Channel } from '../lib/types';

interface ChannelUnlockCardProps {
  channel: Channel;
  onUnlocked: (channel: Channel) => void;
}

export function ChannelUnlockCard({ channel, onUnlocked }: ChannelUnlockCardProps) {
  const [pin, setPin] = useState('');
  const [showPin, setShowPin] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [shake, setShake] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setPin('');
    setError(null);
    setShowPin(false);
    inputRef.current?.focus();
  }, [channel.id]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pin || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await api.unlockChannel(channel.id, pin);
      onUnlocked(res.channel);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not reach server. Retry.');
      setShake(true);
      setPin('');
      window.setTimeout(() => setShake(false), 380);
      inputRef.current?.focus();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex min-h-[55vh] items-center justify-center px-4 py-10">
      <div
        className={`w-full max-w-sm rounded-2xl border border-zinc-800/90 bg-zinc-900/75 p-6 shadow-2xl shadow-black/45 backdrop-blur-sm ${
          shake ? 'animate-shake' : ''
        }`}
      >
        <div className="mb-5 flex flex-col items-center text-center">
          <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-2xl border border-amber-500/30 bg-amber-500/10 text-amber-400">
            <Lock className="h-5 w-5" />
          </div>
          <h2 className="text-base font-semibold text-zinc-100">{channel.name}</h2>
          <p className="mt-1 text-xs text-zinc-400">
            Enter this channel&apos;s PIN or password to unlock it on this browser for 1 year.
          </p>
        </div>

        <form onSubmit={handleSubmit} className="space-y-3">
          <div className="relative">
            <input
              ref={inputRef}
              type={showPin ? 'text' : 'password'}
              value={pin}
              onChange={(e) => {
                setError(null);
                setPin(e.target.value);
              }}
              placeholder="Channel PIN or password"
              autoComplete="current-password"
              className="w-full rounded-xl border border-zinc-700/80 bg-zinc-950/90 py-2.5 pr-10 pl-3.5 text-center font-mono text-sm tracking-wider text-zinc-100 placeholder:font-sans placeholder:tracking-normal placeholder:text-zinc-500 focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/25 focus:outline-none"
            />
            <button
              type="button"
              onClick={() => setShowPin((s) => !s)}
              className="absolute top-1/2 right-2.5 -translate-y-1/2 rounded-md p-1 text-zinc-500 transition hover:bg-zinc-800 hover:text-zinc-200"
              aria-label={showPin ? 'Hide password' : 'Show password'}
            >
              {showPin ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
            </button>
          </div>

          {error && (
            <p className="rounded-lg border border-rose-500/25 bg-rose-500/10 px-3 py-1.5 text-center text-xs text-rose-300">
              {error}
            </p>
          )}

          <button
            type="submit"
            disabled={!pin || busy}
            className="flex h-10 w-full items-center justify-center gap-2 rounded-xl bg-indigo-500 text-sm font-medium text-white transition hover:bg-indigo-400 disabled:cursor-not-allowed disabled:opacity-45"
          >
            {busy && <Loader2 className="h-4 w-4 animate-spin" />}
            <span>{busy ? 'Unlocking...' : 'Unlock Channel'}</span>
          </button>
        </form>
      </div>
    </div>
  );
}
