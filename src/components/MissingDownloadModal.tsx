import React, { useEffect, useState } from 'react';
import { Download, Gauge, Link2, Radio, X } from 'lucide-react';
import { estimateQualitySizeBytes, formatBytes } from '../../shared/format';
import type { ConnectionAdvice, MediaItem, QualityProfile } from '../../shared/types';

interface MissingDownloadModalProps {
  item: MediaItem;
  defaultQuality: QualityProfile;
  advice: ConnectionAdvice | null;
  description: string;
  onDownloadFirst: (itemId: string, quality: QualityProfile) => Promise<void>;
  onLinkExisting: (itemId: string) => Promise<void>;
  onStreamFallback: (itemId: string) => Promise<void>;
  onDismiss: () => Promise<void>;
}

export const MissingDownloadModal: React.FC<MissingDownloadModalProps> = ({
  item,
  defaultQuality,
  advice,
  description,
  onDownloadFirst,
  onLinkExisting,
  onStreamFallback,
  onDismiss,
}) => {
  const [quality, setQuality] = useState<QualityProfile>(
    advice?.suggestedQuality || defaultQuality,
  );
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (advice?.suggestedQuality) {
      setQuality(advice.suggestedQuality);
    }
  }, [advice?.suggestedQuality]);

  const recommendStream = advice?.recommendation === 'stream';

  const title =
    item.type === 'Episode' && item.seriesName
      ? `${item.seriesName} — ${item.name}`
      : item.name;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-6">
      <div className="w-full max-w-md rounded-xl border border-[#262626] bg-[#141414] p-6">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-[#F5F5F5]">Not Downloaded Yet</h2>
            <p className="mt-1 text-xs text-[#9A9A9A]">{title}</p>
          </div>
          <button
            type="button"
            onClick={() => void onDismiss()}
            className="rounded-lg p-1 text-[#888888] hover:text-[#F5F5F5]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {advice?.measuredMbps !== null && advice?.measuredMbps !== undefined && (
          <div className="mt-3 inline-flex items-center gap-1.5 rounded-md border border-[#262626] bg-black px-2.5 py-1 text-[11px] tabular-nums text-[#CCCCCC]">
            <Gauge className="h-3.5 w-3.5 text-[#3DDC97]" />
            <span>
              Server speed: ~
              {advice.measuredMbps >= 100
                ? Math.round(advice.measuredMbps)
                : advice.measuredMbps}{' '}
              Mbps
            </span>
            {advice.itemBitrateMbps ? (
              <span className="text-[#777777]">· video ~{advice.itemBitrateMbps} Mbps</span>
            ) : null}
          </div>
        )}

        <p className="mt-3 text-xs leading-relaxed text-[#CCCCCC]">
          {advice?.reason || description}
        </p>

        <div className="mt-4 grid grid-cols-2 gap-2">
          {(['540p', '720p', '1080p', 'original'] as QualityProfile[]).map((q) => {
            const est = estimateQualitySizeBytes(q, item.runtimeTicks, item.fileSizeBytes);
            return (
              <button
                key={q}
                type="button"
                onClick={() => setQuality(q)}
                className={`rounded-lg border px-2.5 py-2 text-left text-xs font-medium ${
                  quality === q
                    ? 'border-[#3DDC97] bg-[#0D261B] text-[#3DDC97]'
                    : 'border-[#242424] bg-black text-[#9A9A9A]'
                }`}
              >
                <div>{q === 'original' ? 'Original' : q}</div>
                <div className="mt-0.5 text-[10px] tabular-nums opacity-80">
                  {est
                    ? `${q === 'original' ? '' : '~'}${formatBytes(est)}`
                    : q === '540p'
                      ? '~0.7 Mbps'
                      : q === '720p'
                        ? '~1.1 Mbps'
                        : q === '1080p'
                          ? '~2.2 Mbps'
                          : 'Source'}
                </div>
              </button>
            );
          })}
        </div>

        <div className="mt-5 flex flex-col gap-2">
          {recommendStream ? (
            <>
              <button
                type="button"
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  try {
                    await onStreamFallback(item.id);
                  } finally {
                    setBusy(false);
                  }
                }}
                className="flex w-full items-center justify-center gap-2 rounded-lg bg-[#3DDC97] px-4 py-2.5 text-xs font-semibold text-black hover:bg-[#2EC584] disabled:opacity-50"
              >
                <Radio className="h-4 w-4" />
                Stream Now (Recommended)
              </button>

              <button
                type="button"
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  try {
                    await onLinkExisting(item.id);
                  } finally {
                    setBusy(false);
                  }
                }}
                className="flex w-full items-center justify-center gap-2 rounded-lg border border-[#333333] bg-black px-4 py-2.5 text-xs font-medium text-[#CCCCCC] hover:border-[#3DDC97] hover:text-[#F5F5F5] disabled:opacity-50"
              >
                <Link2 className="h-4 w-4 text-[#3DDC97]" />
                I Already Have This File (Link &amp; Watch)
              </button>

              <button
                type="button"
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  try {
                    await onDownloadFirst(item.id, quality);
                    await onDismiss();
                  } finally {
                    setBusy(false);
                  }
                }}
                className="flex w-full items-center justify-center gap-2 rounded-lg border border-[#2A2A2A] bg-black px-4 py-2.5 text-xs font-medium text-[#9A9A9A] hover:border-[#3DDC97] hover:text-[#F5F5F5] disabled:opacity-50"
              >
                <Download className="h-4 w-4" />
                Download First ({quality})
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  try {
                    await onDownloadFirst(item.id, quality);
                    await onDismiss();
                  } finally {
                    setBusy(false);
                  }
                }}
                className="flex w-full items-center justify-center gap-2 rounded-lg bg-[#3DDC97] px-4 py-2.5 text-xs font-semibold text-black hover:bg-[#2EC584] disabled:opacity-50"
              >
                <Download className="h-4 w-4" />
                Download First ({quality} · Recommended)
              </button>

              <button
                type="button"
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  try {
                    await onLinkExisting(item.id);
                  } finally {
                    setBusy(false);
                  }
                }}
                className="flex w-full items-center justify-center gap-2 rounded-lg border border-[#3DDC97]/60 bg-[#0D261B] px-4 py-2.5 text-xs font-medium text-[#3DDC97] hover:bg-[#133526] disabled:opacity-50"
              >
                <Link2 className="h-4 w-4" />
                I Already Have This File (Link &amp; Watch)
              </button>

              <button
                type="button"
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  try {
                    await onStreamFallback(item.id);
                  } finally {
                    setBusy(false);
                  }
                }}
                className="flex w-full items-center justify-center gap-2 rounded-lg border border-[#333333] bg-black px-4 py-2.5 text-xs font-medium text-[#CCCCCC] hover:border-[#3DDC97] hover:text-[#F5F5F5] disabled:opacity-50"
              >
                <Radio className="h-4 w-4" />
                Stream Now Instead
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
