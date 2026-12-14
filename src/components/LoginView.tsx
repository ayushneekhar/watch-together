import React, { useState } from 'react';
import { ChevronDown, ChevronRight, Lock, Play, Server } from 'lucide-react';
import {
  DEFAULT_JELLYFIN_URL,
  DEFAULT_SEERR_URL,
  DEFAULT_TRANSCODER_URL,
  type AppSettings,
  type AuthSession,
} from '../../shared/types';

interface LoginViewProps {
  initialSettings: AppSettings | null;
  onSuccess: (session: AuthSession) => void;
}

export const LoginView: React.FC<LoginViewProps> = ({ initialSettings, onSuccess }) => {
  const [jellyfinUrl, setJellyfinUrl] = useState(
    initialSettings?.jellyfinUrl || DEFAULT_JELLYFIN_URL,
  );
  const [seerrUrl, setSeerrUrl] = useState(initialSettings?.seerrUrl || DEFAULT_SEERR_URL);
  const [transcoderUrl, setTranscoderUrl] = useState(
    initialSettings?.transcoderUrl || DEFAULT_TRANSCODER_URL,
  );
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!username.trim()) {
      setError('Enter your Jellyfin username.');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const session = await window.watchTogether.auth.login({
        jellyfinUrl: jellyfinUrl.trim(),
        seerrUrl: seerrUrl.trim(),
        transcoderUrl: transcoderUrl.trim(),
        username: username.trim(),
        password,
      });
      setPassword('');
      onSuccess(session);
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'Could not sign in. Check that Tailscale is connected and your password is correct.',
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="flex h-full w-full flex-col bg-black">
      <div className="titlebar-drag h-10 w-full shrink-0" />
      <div className="flex flex-1 items-center justify-center px-6 pb-10">
      <div className="w-full max-w-md rounded-xl border border-[#242424] bg-[#141414] p-8">
        <div className="mb-7 flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-lg border border-[#2A2A2A] bg-black">
            <Play className="h-5 w-5 fill-[#3DDC97] text-[#3DDC97]" />
          </div>
          <div>
            <h1 className="text-lg font-semibold tracking-tight text-[#F5F5F5]">Watch Together</h1>
            <p className="text-xs text-[#9A9A9A]">
              One sign-in connects your library, requests, and synced playback
            </p>
          </div>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label className="mb-1.5 block text-xs font-medium text-[#9A9A9A]">
              Jellyfin Server
            </label>
            <div className="relative">
              <Server className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#666666]" />
              <input
                type="url"
                value={jellyfinUrl}
                onChange={(e) => setJellyfinUrl(e.target.value)}
                required
                className="w-full rounded-lg border border-[#262626] bg-black py-2.5 pl-9 pr-3 text-sm text-[#F5F5F5] placeholder-[#555555] outline-none transition-colors focus:border-[#3DDC97]"
                placeholder="https://..."
              />
            </div>
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-[#9A9A9A]">Username</label>
            <input
              type="text"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              autoFocus
              required
              autoComplete="username"
              className="w-full rounded-lg border border-[#262626] bg-black px-3 py-2.5 text-sm text-[#F5F5F5] placeholder-[#555555] outline-none transition-colors focus:border-[#3DDC97]"
              placeholder="amrita"
            />
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-[#9A9A9A]">Password</label>
            <input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete="current-password"
              className="w-full rounded-lg border border-[#262626] bg-black px-3 py-2.5 text-sm text-[#F5F5F5] placeholder-[#555555] outline-none transition-colors focus:border-[#3DDC97]"
              placeholder="••••••••"
            />
          </div>

          <div>
            <button
              type="button"
              onClick={() => setShowAdvanced((v) => !v)}
              className="flex items-center gap-1.5 text-xs text-[#9A9A9A] hover:text-[#F5F5F5]"
            >
              {showAdvanced ? (
                <ChevronDown className="h-3.5 w-3.5" />
              ) : (
                <ChevronRight className="h-3.5 w-3.5" />
              )}
              Companion server URLs (Seerr &amp; Transcoder)
            </button>
            {showAdvanced && (
              <div className="mt-3 space-y-3 rounded-lg border border-[#242424] bg-black p-3">
                <div>
                  <label className="mb-1 block text-[11px] text-[#9A9A9A]">Seerr (Requests)</label>
                  <input
                    type="url"
                    value={seerrUrl}
                    onChange={(e) => setSeerrUrl(e.target.value)}
                    className="w-full rounded border border-[#262626] bg-[#141414] px-2.5 py-1.5 text-xs text-[#F5F5F5] outline-none focus:border-[#3DDC97]"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-[#9A9A9A]">
                    Companion Transcoder (1080p / 720p / 540p)
                  </label>
                  <input
                    type="url"
                    value={transcoderUrl}
                    onChange={(e) => setTranscoderUrl(e.target.value)}
                    className="w-full rounded border border-[#262626] bg-[#141414] px-2.5 py-1.5 text-xs text-[#F5F5F5] outline-none focus:border-[#3DDC97]"
                  />
                </div>
              </div>
            )}
          </div>

          {error && (
            <div className="rounded-lg border border-[#4D1F1F] bg-[#1F0D0D] px-3 py-2 text-xs text-[#F28B82]">
              {error}
            </div>
          )}

          <button
            type="submit"
            disabled={submitting}
            className="w-full rounded-lg bg-[#3DDC97] px-4 py-2.5 text-sm font-semibold text-black transition-colors hover:bg-[#2EC584] disabled:cursor-not-allowed disabled:opacity-50"
          >
            {submitting ? 'Signing in…' : 'Sign In'}
          </button>

          <p className="flex items-center justify-center gap-1.5 pt-1 text-[11px] text-[#666666]">
            <Lock className="h-3 w-3" />
            Password is never saved. Tokens are encrypted locally.
          </p>
        </form>
      </div>
      </div>
    </div>
  );
};
