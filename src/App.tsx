import React, { useEffect, useState } from 'react';
import {
  Check,
  Compass,
  Download,
  Home,
  Loader2,
  Play,
  RefreshCw,
  Settings,
  Users,
  WifiOff,
} from 'lucide-react';
import { getPartnerCopy } from '../shared/partner';
import { formatDisplayName, getRoomLocalCopyBadge } from '../shared/syncplay-enrichment';
import type {
  AppSettings,
  AuthSession,
  DownloadEntry,
  MediaItem,
  PlayerState,
  QualityProfile,
  SyncPlayState,
  UpdateState,
} from '../shared/types';
import { DiscoverView } from './components/DiscoverView';
import { DownloadsView } from './components/DownloadsView';
import { HomeView } from './components/HomeView';
import { ItemDetailModal } from './components/ItemDetailModal';
import { LoginView } from './components/LoginView';
import { MissingDownloadModal } from './components/MissingDownloadModal';
import { OfflineLibraryView } from './components/OfflineLibraryView';
import { SettingsView } from './components/SettingsView';
import { SyncPlayBar } from './components/SyncPlayBar';
import { useVoiceChat } from './voice/useVoiceChat';

type NavTab = 'home' | 'discover' | 'downloads' | 'settings';

const EMPTY_PLAYER: PlayerState = {
  running: false,
  itemId: null,
  itemTitle: null,
  sourceMode: null,
  filePath: null,
  paused: true,
  positionSec: 0,
  durationSec: 0,
  speed: 1,
  buffering: false,
  tracks: [],
  activeAudioId: null,
  activeSubId: null,
  mpvAvailable: false,
  mpvPath: null,
};

const EMPTY_SYNCPLAY: SyncPlayState = {
  connected: false,
  reconnecting: false,
  inGroup: false,
  groupId: null,
  groupName: null,
  groupState: 'Idle',
  participants: [],
  currentItemId: null,
  currentPlaylistItemId: null,
  currentItemTitle: null,
  serverTimeOffsetMs: 0,
  rttMs: 0,
  driftSec: 0,
  correctionMode: 'none',
  waitingForDownloadItem: null,
  connectionAdvice: null,
  availableGroups: [],
  lastEventMessage: null,
};

export const App: React.FC = () => {
  const [booting, setBooting] = useState(true);
  const [session, setSession] = useState<AuthSession | null>(null);
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [tab, setTab] = useState<NavTab>('home');
  const [downloads, setDownloads] = useState<DownloadEntry[]>([]);
  const [player, setPlayer] = useState<PlayerState>(EMPTY_PLAYER);
  const [syncPlay, setSyncPlay] = useState<SyncPlayState>(EMPTY_SYNCPLAY);
  const [updateState, setUpdateState] = useState<UpdateState>({ status: 'idle' });
  const [selectedItem, setSelectedItem] = useState<MediaItem | null>(null);
  const [reconnectingSession, setReconnectingSession] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

  const showToast = (msg: string) => {
    setToast(msg);
    setTimeout(() => {
      setToast((prev) => (prev === msg ? null : prev));
    }, 3500);
  };

  const voice = useVoiceChat({
    syncPlay,
    offline: Boolean(session?.offline),
    authenticated: Boolean(session),
    onToast: showToast,
  });

  useEffect(() => {
    let active = true;
    const init = async () => {
      try {
        const [cfg, sess, dls, pState, spState, uState] = await Promise.all([
          window.watchTogether.settings.get(),
          window.watchTogether.auth.getSession(),
          window.watchTogether.downloads.list(),
          window.watchTogether.player.getState(),
          window.watchTogether.syncPlay.getState(),
          window.watchTogether.updates.getState(),
        ]);
        if (!active) return;
        setSettings(cfg);
        setSession(sess);
        setDownloads(dls);
        setPlayer(pState);
        setSyncPlay(spState);
        setUpdateState(uState);
      } finally {
        if (active) setBooting(false);
      }
    };
    void init();

    const unsubSession = window.watchTogether.auth.onSessionChanged((nextSession) => {
      setSession((prev) => {
        if (prev?.offline && nextSession && !nextSession.offline) {
          showToast('Back online — synced with Jellyfin');
        }
        return nextSession;
      });
    });
    const unsubDl = window.watchTogether.downloads.onUpdated(setDownloads);
    const unsubPlayer = window.watchTogether.player.onStateChanged(setPlayer);
    const unsubSync = window.watchTogether.syncPlay.onStateChanged(setSyncPlay);
    const unsubUpdate = window.watchTogether.updates.onStateChanged(setUpdateState);

    return () => {
      active = false;
      unsubSession();
      unsubDl();
      unsubPlayer();
      unsubSync();
      unsubUpdate();
    };
  }, []);

  const handleReconnect = async () => {
    setReconnectingSession(true);
    try {
      const next = await window.watchTogether.auth.reconnect();
      if (!next) {
        setSession(null);
      } else if (!next.offline) {
        setSession(next);
        showToast('Back online — synced with Jellyfin');
      } else {
        setSession(next);
        showToast('Still offline — check Wi-Fi or Tailscale');
      }
    } catch {
      showToast('Could not reach server yet');
    } finally {
      setReconnectingSession(false);
    }
  };

  const handleStartDownload = async (itemId: string, quality: QualityProfile) => {
    await window.watchTogether.downloads.start({ itemId, quality });
    showToast(`Added to Downloads (${quality})`);
  };

  const handleLinkFile = async (itemId: string): Promise<boolean> => {
    const linked = await window.watchTogether.downloads.linkFile({ itemId });
    if (linked) {
      showToast(`Linked local file for ${linked.title}`);
      return true;
    }
    return false;
  };

  const handlePlaySolo = async (itemId: string, allowStreamFallback = false) => {
    try {
      await window.watchTogether.player.playSolo({ itemId, allowStreamFallback });
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Could not start playback');
    }
  };

  const handleWatchTogether = async (itemId: string) => {
    try {
      await window.watchTogether.syncPlay.watchTogether({ itemId });
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Could not start Watch Together');
    }
  };

  const handleLogout = async () => {
    voice.leaveVoice();
    await window.watchTogether.auth.logout();
    setSession(null);
    setTab('home');
  };

  if (booting) {
    return (
      <div className="flex h-full w-full items-center justify-center bg-black">
        <div className="flex items-center gap-2 text-xs text-[#9A9A9A]">
          <Loader2 className="h-4 w-4 animate-spin text-[#3DDC97]" />
          Starting Watch Together…
        </div>
      </div>
    );
  }

  if (!session || !settings) {
    return (
      <LoginView
        initialSettings={settings}
        onSuccess={async (nextSession) => {
          setSession(nextSession);
          const cfg = await window.watchTogether.settings.get();
          setSettings(cfg);
        }}
      />
    );
  }

  const activeDownloadCount = downloads.filter(
    (d) => d.status === 'queued' || d.status === 'transcoding' || d.status === 'downloading',
  ).length;

  const isOffline = Boolean(session.offline);
  const openRoomToJoin = !isOffline && !syncPlay.inGroup ? syncPlay.availableGroups[0] : undefined;
  const openRoomLocalBadge = openRoomToJoin
    ? getRoomLocalCopyBadge(openRoomToJoin.currentItemId, downloads)
    : null;
  const partner = getPartnerCopy(session.username);
  const isMac = window.watchTogether.platform === 'darwin';

  return (
    <div className="flex h-full w-full flex-col bg-black text-[#F5F5F5]">
      <div className="flex min-h-0 flex-1">
        {/* Sidebar */}
        <aside className="flex w-56 shrink-0 flex-col border-r border-[#1F1F1F] bg-[#0A0A0A]">
          {/* macOS traffic light drag clearance */}
          {isMac && <div className="titlebar-drag h-10 shrink-0" />}
          <div className="titlebar-drag flex h-12 shrink-0 items-center gap-2.5 border-b border-[#1A1A1A] px-5">
            <div className="flex h-7 w-7 items-center justify-center rounded-md border border-[#262626] bg-black">
              <Play className="h-3.5 w-3.5 fill-[#3DDC97] text-[#3DDC97]" />
            </div>
            <span className="text-sm font-semibold tracking-tight text-[#F5F5F5]">
              Watch Together
            </span>
          </div>

          <nav className="flex-1 space-y-1 p-3">
            <NavButton
              active={tab === 'home'}
              icon={<Home className="h-4 w-4" />}
              label="Library"
              onClick={() => setTab('home')}
            />
            <NavButton
              active={tab === 'discover'}
              icon={<Compass className="h-4 w-4" />}
              label="Discover"
              onClick={() => setTab('discover')}
            />
            <NavButton
              active={tab === 'downloads'}
              icon={<Download className="h-4 w-4" />}
              label="Downloads"
              badge={activeDownloadCount > 0 ? String(activeDownloadCount) : undefined}
              onClick={() => setTab('downloads')}
            />
            <NavButton
              active={tab === 'settings'}
              icon={<Settings className="h-4 w-4" />}
              label="Settings"
              badge={updateState.status === 'downloaded' ? 'New' : undefined}
              onClick={() => setTab('settings')}
            />
          </nav>

          {/* Footer user & connection indicator */}
          <div className="border-t border-[#1A1A1A] px-4 py-3 text-xs">
            <div className="flex items-center justify-between">
              <span className="truncate font-medium text-[#F5F5F5]">{session.username}</span>
              <span
                className={`inline-flex items-center gap-1.5 text-[10px] ${
                  syncPlay.reconnecting
                    ? 'text-[#E6C56B]'
                    : syncPlay.connected && !isOffline
                      ? 'text-[#3DDC97]'
                      : 'text-[#777777]'
                }`}
              >
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    syncPlay.reconnecting
                      ? 'bg-[#E6C56B]'
                      : syncPlay.connected && !isOffline
                        ? 'bg-[#3DDC97]'
                        : 'bg-[#555555]'
                  }`}
                />
                {syncPlay.reconnecting
                  ? 'Reconnecting'
                  : syncPlay.connected && !isOffline
                    ? 'Synced'
                    : 'Offline'}
              </span>
            </div>
            <div className="mt-0.5 truncate text-[11px] text-[#666666]">{session.serverName}</div>
          </div>
        </aside>

        {/* Main Content */}
        <div className="flex min-w-0 flex-1 flex-col bg-black">
          {/* Full-width draggable top window bar */}
          <div className="titlebar-drag flex h-10 shrink-0 items-center justify-end border-b border-[#141414] bg-black px-5">
            <span className="text-[11px] text-[#555555]">
              {isOffline ? `${session.serverName} · Offline` : session.serverName}
            </span>
          </div>

          {/* Compact offline bar on non-home tabs */}
          {isOffline && tab !== 'home' && (
            <div className="flex items-center justify-between gap-4 border-b border-[#242424] bg-[#141414] px-6 py-2">
              <div className="flex items-center gap-2 text-xs text-[#CCCCCC]">
                <WifiOff className="h-3.5 w-3.5 text-[#9A9A9A]" />
                <span>Offline mode — local files play normally and progress syncs on reconnect.</span>
              </div>
              <button
                type="button"
                disabled={reconnectingSession}
                onClick={() => void handleReconnect()}
                className="flex shrink-0 items-center gap-1.5 rounded-lg border border-[#3DDC97]/50 bg-[#0D261B] px-3 py-1 text-xs font-medium text-[#3DDC97] hover:bg-[#133526] disabled:opacity-50"
              >
                {reconnectingSession ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <RefreshCw className="h-3 w-3" />
                )}
                Reconnect
              </button>
            </div>
          )}

          {/* Enriched in-app SyncPlay room banner (no desktop notifications) */}
          {openRoomToJoin && (
            <div className="flex items-center justify-between gap-4 border-b border-[#1E3B2E] bg-[#0D261B] px-6 py-2.5">
              <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs">
                <Users className="h-4 w-4 shrink-0 text-[#3DDC97]" />
                {openRoomToJoin.currentItemTitle ? (
                  <span className="truncate text-[#CCCCCC]">
                    <span className="font-medium text-[#F5F5F5]">
                      {openRoomToJoin.watchingUser ||
                        formatDisplayName(openRoomToJoin.participants[0]) ||
                        partner.partnerName ||
                        'Partner'}
                    </span>{' '}
                    is watching{' '}
                    <span className="font-semibold text-[#F5F5F5]">
                      {openRoomToJoin.currentItemTitle}
                    </span>
                  </span>
                ) : (
                  <span className="truncate font-medium text-[#F5F5F5]">
                    {openRoomToJoin.participants.length > 0
                      ? `${openRoomToJoin.participants.map(formatDisplayName).join(', ')} is in "${openRoomToJoin.groupName}"`
                      : `Room "${openRoomToJoin.groupName}" is open`}
                  </span>
                )}
                <span className="shrink-0 text-[#9A9A9A]">· {openRoomToJoin.state}</span>
                {openRoomLocalBadge && (
                  <span
                    className={`inline-flex shrink-0 items-center gap-1 rounded border px-2 py-0.5 text-[10px] font-medium ${
                      openRoomLocalBadge.kind === 'ready'
                        ? 'border-[#3DDC97]/40 bg-black/50 text-[#3DDC97]'
                        : 'border-[#2C2C2C] bg-black/60 text-[#CCCCCC]'
                    }`}
                  >
                    {openRoomLocalBadge.kind === 'ready' ? (
                      <Check className="h-2.5 w-2.5" />
                    ) : (
                      <Loader2 className="h-2.5 w-2.5 animate-spin text-[#3DDC97]" />
                    )}
                    {openRoomLocalBadge.label}
                  </span>
                )}
              </div>
              <button
                type="button"
                onClick={() =>
                  void window.watchTogether.syncPlay.joinGroup({
                    groupId: openRoomToJoin.groupId,
                  })
                }
                className="shrink-0 rounded-lg bg-[#3DDC97] px-3 py-1 text-xs font-semibold text-black hover:bg-[#2EC584]"
              >
                Join Room
              </button>
            </div>
          )}

          <main className="min-h-0 flex-1 overflow-y-auto px-7 pt-5">
            {tab === 'home' &&
              (isOffline ? (
                <OfflineLibraryView
                  downloads={downloads}
                  serverUrl={session.serverUrl}
                  serverName={session.serverName}
                  reconnecting={reconnectingSession}
                  onReconnect={handleReconnect}
                  onPlaySolo={(id) => handlePlaySolo(id, false)}
                />
              ) : (
                <HomeView
                  downloads={downloads}
                  subtitle={partner.librarySubtitle}
                  seerrConnected={session.seerrConnected}
                  onSelectItem={setSelectedItem}
                />
              ))}
            {tab === 'discover' &&
              (isOffline ? (
                <div className="rounded-xl border border-[#242424] bg-[#141414] p-10 text-center">
                  <WifiOff className="mx-auto h-7 w-7 text-[#555555]" />
                  <p className="mt-3 text-sm font-medium text-[#CCCCCC]">
                    Discover requires a server connection
                  </p>
                  <p className="mt-1 text-xs text-[#777777]">
                    Reconnect to browse and request movies or shows, or watch your local files in
                    Offline Library.
                  </p>
                </div>
              ) : (
                <DiscoverView seerrConnected={session.seerrConnected} />
              ))}
            {tab === 'downloads' && (
              <DownloadsView
                downloads={downloads}
                subtitle={partner.downloadsSubtitle}
                watchButtonLabel={partner.watchButtonLabel}
                offline={isOffline}
                onPlaySolo={(id) => handlePlaySolo(id, false)}
                onWatchTogether={handleWatchTogether}
                onToast={showToast}
              />
            )}
            {tab === 'settings' && (
              <SettingsView
                session={session}
                settings={settings}
                updateState={updateState}
                autoJoinDescription={partner.autoJoinDescription}
                onSettingsChanged={setSettings}
                onLogout={handleLogout}
              />
            )}
          </main>
        </div>
      </div>

      {/* Bottom Now Playing / SyncPlay Dock */}
      <SyncPlayBar
        player={player}
        syncPlay={syncPlay}
        downloads={downloads}
        currentUsername={session.username}
        offline={isOffline}
        voice={voice}
      />

      {/* Item Detail Modal */}
      {selectedItem && (
        <ItemDetailModal
          item={selectedItem}
          downloads={downloads}
          defaultQuality={settings.defaultQuality}
          watchButtonLabel={partner.watchButtonLabel}
          onClose={() => setSelectedItem(null)}
          onStartDownload={handleStartDownload}
          onLinkFile={async (itemId) => {
            await handleLinkFile(itemId);
          }}
          onPlaySolo={handlePlaySolo}
          onWatchTogether={handleWatchTogether}
        />
      )}

      {/* Missing Download Prompt during SyncPlay */}
      {syncPlay.waitingForDownloadItem && (
        <MissingDownloadModal
          item={syncPlay.waitingForDownloadItem}
          defaultQuality={settings.defaultQuality}
          advice={syncPlay.connectionAdvice}
          description={partner.missingDownloadCopy}
          onDownloadFirst={async (itemId, quality) => {
            await handleStartDownload(itemId, quality);
            setTab('downloads');
          }}
          onLinkExisting={async (itemId) => {
            const ok = await handleLinkFile(itemId);
            if (ok) {
              await window.watchTogether.syncPlay.confirmLinkedLocal(itemId);
            }
          }}
          onStreamFallback={(itemId) =>
            window.watchTogether.syncPlay.confirmStreamFallback(itemId)
          }
          onDismiss={() => window.watchTogether.syncPlay.dismissMissingDownloadPrompt()}
        />
      )}

      {/* Subtle Toast */}
      {toast && (
        <div className="fixed bottom-20 right-6 z-50 rounded-lg border border-[#3DDC97]/50 bg-[#141414] px-4 py-2.5 text-xs font-medium text-[#F5F5F5]">
          {toast}
        </div>
      )}
    </div>
  );
};

const NavButton: React.FC<{
  active: boolean;
  icon: React.ReactNode;
  label: string;
  badge?: string;
  onClick: () => void;
}> = ({ active, icon, label, badge, onClick }) => (
  <button
    type="button"
    onClick={onClick}
    className={`flex w-full items-center justify-between rounded-lg px-3 py-2 text-xs font-medium transition-colors ${
      active
        ? 'bg-[#141414] text-[#3DDC97] border border-[#242424]'
        : 'text-[#9A9A9A] border border-transparent hover:bg-[#111111] hover:text-[#F5F5F5]'
    }`}
  >
    <span className="flex items-center gap-2.5">
      {icon}
      {label}
    </span>
    {badge && (
      <span className="rounded bg-[#0D261B] px-1.5 py-0.5 text-[10px] font-semibold text-[#3DDC97]">
        {badge}
      </span>
    )}
  </button>
);

export default App;
