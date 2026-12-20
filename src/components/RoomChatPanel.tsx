import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Loader2, SendHorizontal } from 'lucide-react';
import { formatRoomChatTime, ROOM_CHAT_MAX_CHARS } from '../../shared/room-chat';
import { VOICE_REACTIONS, type VoiceReactionId } from '../../shared/voice';
import type { RoomChatController } from '../voice/useRoomChat';

interface RoomChatPanelProps {
  chat: RoomChatController;
  onReaction: (id: VoiceReactionId) => void;
  isMac: boolean;
}

const NEAR_BOTTOM_PX = 80;

export const RoomChatPanel: React.FC<RoomChatPanelProps> = ({ chat, onReaction, isMac }) => {
  const [draft, setDraft] = useState('');
  const listRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const stickToBottomRef = useRef(true);

  const connected = chat.status === 'connected';
  const lastEntry = chat.entries[chat.entries.length - 1];

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  // Auto-scroll on new entries unless the user scrolled up to read history
  useLayoutEffect(() => {
    const el = listRef.current;
    if (!el) return;
    if (stickToBottomRef.current || lastEntry?.fromSelf) {
      el.scrollTop = el.scrollHeight;
    }
  }, [chat.entries.length, lastEntry]);

  const handleScroll = () => {
    const el = listRef.current;
    if (!el) return;
    stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX;
  };

  const send = () => {
    if (!draft.trim()) return;
    if (chat.sendMessage(draft)) {
      setDraft('');
      stickToBottomRef.current = true;
    }
  };

  return (
    <div className="absolute bottom-full right-0 z-40 mb-2 flex h-[420px] max-h-[65vh] w-[340px] flex-col overflow-hidden rounded-xl border border-[#262626] bg-[#141414]">
      {/* Header */}
      <div className="flex items-center justify-between border-b border-[#262626] px-3.5 py-2.5">
        <span className="text-xs font-semibold text-[#F5F5F5]">Room chat</span>
        {connected ? (
          <span className="flex items-center gap-1.5 text-[10.5px] text-[#A8A8A8]">
            <span className="h-1.5 w-1.5 rounded-full bg-[#3DDC97]" />
            Live
          </span>
        ) : (
          <span className="flex items-center gap-1.5 text-[10.5px] text-[#F2B544]">
            <Loader2 className="h-3 w-3 animate-spin" />
            {chat.status === 'reconnecting' ? 'Reconnecting…' : 'Connecting…'}
          </span>
        )}
      </div>

      {/* Message list */}
      <div
        ref={listRef}
        onScroll={handleScroll}
        className="flex-1 space-y-2 overflow-y-auto bg-black px-3 py-3"
      >
        {chat.entries.length === 0 ? (
          <div className="flex h-full items-center justify-center text-center text-[11.5px] text-[#707070]">
            No messages yet. Messages also pop up in mpv while you watch.
          </div>
        ) : (
          chat.entries.map((entry) => {
            const time = formatRoomChatTime(entry.sentAt);
            if (entry.kind === 'reaction') {
              return (
                <div key={entry.key} className="text-center text-[10.5px] text-[#707070]">
                  {entry.fromSelf ? 'You' : entry.userName} reacted{' '}
                  <span className="text-[13px]">{entry.emoji}</span>
                  {entry.label ? ` ${entry.label}` : ''} · {time}
                </div>
              );
            }
            return (
              <div
                key={entry.key}
                className={`flex flex-col ${entry.fromSelf ? 'items-end' : 'items-start'}`}
              >
                <div className="mb-0.5 flex items-center gap-1.5 px-1 text-[10.5px]">
                  {!entry.fromSelf && (
                    <span className="font-medium text-[#A8A8A8]">{entry.userName}</span>
                  )}
                  <span className="tabular-nums text-[#707070]">{time}</span>
                </div>
                <div
                  className={`max-w-[85%] whitespace-pre-wrap break-words rounded-xl px-3 py-1.5 text-[12.5px] leading-snug text-[#F5F5F5] ${
                    entry.fromSelf
                      ? 'rounded-br-sm border border-[#3DDC97]/25 bg-[#3DDC97]/10'
                      : 'rounded-bl-sm bg-[#1F1F1F]'
                  } ${entry.kind === 'message' && entry.status === 'sending' ? 'opacity-60' : ''}`}
                >
                  {entry.text}
                </div>
                {entry.status === 'failed' && (
                  <span className="mt-0.5 px-1 text-[10px] text-[#F2685A]">Not delivered</span>
                )}
              </div>
            );
          })
        )}
      </div>

      {/* Quick reactions + input */}
      <div className="border-t border-[#262626] px-2.5 pb-2.5 pt-2">
        <div className="mb-2 flex items-center gap-1">
          {VOICE_REACTIONS.map((reaction) => (
            <button
              key={reaction.id}
              type="button"
              onClick={() => onReaction(reaction.id)}
              disabled={!connected}
              className="flex h-7 w-7 items-center justify-center rounded-md text-sm transition-colors hover:bg-[#1F1F1F] disabled:opacity-40"
              title={`${reaction.label} (${isMac ? `⌥${reaction.slot}` : `Alt+${reaction.slot}`} in mpv)`}
            >
              {reaction.emoji}
            </button>
          ))}
        </div>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            send();
          }}
          className="flex items-center gap-1.5"
        >
          <input
            ref={inputRef}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            maxLength={ROOM_CHAT_MAX_CHARS}
            disabled={!connected}
            placeholder={connected ? 'Message the room' : 'Connecting to room chat…'}
            className="min-w-0 flex-1 rounded-lg border border-[#262626] bg-black px-2.5 py-1.5 text-xs text-[#F5F5F5] outline-none placeholder:text-[#707070] focus:border-[#3DDC97] disabled:opacity-60"
          />
          <button
            type="submit"
            disabled={!connected || !draft.trim()}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-[#3DDC97] transition-colors hover:bg-[#1F1F1F] disabled:text-[#707070] disabled:hover:bg-transparent"
            title="Send (Enter)"
          >
            <SendHorizontal className="h-4 w-4" />
          </button>
        </form>
      </div>
    </div>
  );
};
