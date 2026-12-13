import React from 'react';
import { ExternalLink, Loader2, RefreshCw, ShieldAlert, Wifi } from 'lucide-react';
import type { TailscaleStatus } from '../../shared/types';

export type TailscaleBusyState = 'connecting' | 'disconnecting' | 'reconnecting' | null;

export interface TailscaleControlProps {
  status: TailscaleStatus | null;
  busy: TailscaleBusyState;
  permissionDenied: boolean;
  onConnect: () => Promise<boolean>;
  onReconnect: () => Promise<boolean>;
  onOpenLogin: () => Promise<void>;
  onOpenGui: () => Promise<void>;
}

interface TailscaleRecoveryButtonProps extends TailscaleControlProps {
  onAfterRecovered?: () => Promise<void> | void;
  compact?: boolean;
}

export const TailscaleRecoveryButton: React.FC<TailscaleRecoveryButtonProps> = ({
  status,
  busy,
  permissionDenied,
  onConnect,
  onReconnect,
  onOpenLogin,
  onOpenGui,
  onAfterRecovered,
  compact = false,
}) => {
  if (status && !status.installed) {
    return null;
  }

  const isDenied = permissionDenied || Boolean(status?.permissionDenied);
  const isBusy = busy !== null;

  if (isDenied) {
    return (
      <div className="flex flex-wrap items-center gap-2">
        <span className="inline-flex items-center gap-1.5 text-[11px] text-[#E6C56B]">
          <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
          Tailscale needs admin permission to toggle from here.
        </span>
        <button
          type="button"
          onClick={() => void onOpenGui()}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-[#3DDC97]/50 bg-[#0D261B] px-3 py-1.5 text-xs font-semibold text-[#3DDC97] hover:bg-[#133526]"
        >
          <ExternalLink className="h-3.5 w-3.5" />
          Open Tailscale App
        </button>
      </div>
    );
  }

  if (status?.state === 'needs_login') {
    return (
      <button
        type="button"
        disabled={isBusy}
        onClick={() => void onOpenLogin()}
        className={`inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-[#E6C56B]/50 bg-[#1F1A0D] font-semibold text-[#E6C56B] hover:bg-[#2B2412] disabled:opacity-60 ${
          compact ? 'px-3 py-1.5 text-xs' : 'px-3.5 py-2 text-xs'
        }`}
      >
        <ExternalLink className="h-3.5 w-3.5" />
        Sign in to Tailscale
      </button>
    );
  }

  const isRunning = status?.state === 'running';

  const handleClick = async () => {
    const ok = isRunning ? await onReconnect() : await onConnect();
    if (ok && onAfterRecovered) {
      await onAfterRecovered();
    }
  };

  return (
    <button
      type="button"
      disabled={isBusy}
      onClick={() => void handleClick()}
      className={`inline-flex shrink-0 items-center gap-1.5 rounded-lg font-semibold transition-colors disabled:opacity-60 ${
        isRunning
          ? 'border border-[#3DDC97]/50 bg-[#0D261B] text-[#3DDC97] hover:bg-[#133526]'
          : 'bg-[#3DDC97] text-black hover:bg-[#2EC584]'
      } ${compact ? 'px-3 py-1.5 text-xs' : 'px-3.5 py-2 text-xs'}`}
    >
      {isBusy ? (
        <Loader2 className="h-3.5 w-3.5 animate-spin" />
      ) : isRunning ? (
        <RefreshCw className="h-3.5 w-3.5" />
      ) : (
        <Wifi className="h-3.5 w-3.5" />
      )}
      {busy === 'connecting'
        ? 'Connecting Tailscale…'
        : busy === 'reconnecting'
          ? 'Reconnecting Tailscale…'
          : isRunning
            ? 'Reconnect Tailscale'
            : 'Connect Tailscale'}
    </button>
  );
};
