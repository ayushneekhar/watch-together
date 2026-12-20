import { formatDisplayName } from '../../shared/syncplay-enrichment';
import type { VoiceReactionEvent } from '../../shared/voice';

/** Show a partner's reaction on the mpv HUD and as an in-app toast. */
export function presentIncomingReaction(
  evt: VoiceReactionEvent,
  onToast?: (message: string) => void,
): void {
  const senderName = formatDisplayName(evt.userName) || evt.userName;
  void window.watchTogether.voice.pushHudReaction({
    reactionId: evt.reactionId,
    emoji: evt.emoji,
    label: evt.label,
    senderName,
    fromSelf: false,
  });
  onToast?.(evt.label ? `${evt.emoji} ${senderName} · ${evt.label}` : `${evt.emoji} ${senderName}`);
}
