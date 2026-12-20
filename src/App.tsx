import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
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
import { isActiveDownloadStatus } from '../shared/download-phases';
import { isLikelyTailscaleUrl } from '../shared/offline-mode';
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
  TailscaleStatus,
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
import type { TailscaleBusyState, TailscaleControlProps } from './components/TailscaleRecoveryButton';
import { useRoomChat } from './voice/useRoomChat';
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
  const [tailscaleStatus, setTailscaleStatus] = useState<TailscaleStatus | null>(null);
  const [tailscaleBusy, setTailscaleBusy] = useState<TailscaleBusyState>(null);
  const [tailscalePermissionDenied, setTailscalePermissionDenied] = useState(false);
  const [libraryRefreshKey, setLibraryRefreshKey] = useState(0);
  const [detailRefreshKey, setDetailRefreshKey] = useState(0);
  // Library and Discover stay mounted (hidden) after their first visit so switching tabs
  // never wipes their state or re-fetches behind a loading skeleton.
  const [discoverVisited, setDiscoverVisited] = useState(false);
  if (tab === 'discover' && !discoverVisited) setDiscoverVisited(true);
  const mainRef = useRef<HTMLElement | null>(null);
  const scrollByTabRef = useRef<Partial<Record<NavTab, number>>>({});
  const scrollTabRef = useRef<NavTab>(tab);
  const autoConnectAttemptedRef = useRef(false);
  const selectedItemRef = useRef<MediaItem | null>(null);
  const lastDetailContextRef = useRef<{ detailItem: MediaItem; playedItemId: string } | null>(null);
  const isOfflineRef = useRef(false);

  selectedItemRef.current = selectedItem;

  // Each tab shares the <main> scroller; restore the position the tab was left at.
  useLayoutEffect(() => {
    scrollTabRef.current = tab;
    if (mainRef.current) mainRef.current.scrollTop = scrollByTabRef.current[tab] ?? 0;
  }, [tab]);
  isOfflineRef.current = Boolean(session?.offline);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => {
      setToast((prev) => (prev === msg ? null : prev));
    }, 3500);
  }, []);

  const refreshTailscaleStatus = useCallback(async (): Promise<TailscaleStatus | null> => {
    try {
      const next = await window.watchTogether.tailscale.getStatus();
      setTailscaleStatus(next);
      if (next.permissionDenied) {
        setTailscalePermissionDenied(true);
      } else if (next.state === 'running' || next.state === 'stopped' || next.state === 'needs_login') {
        setTailscalePermissionDenied(false);
      }
      return next;
    } catch {
      return null;
    }
  }, []);

  const handleSetVoiceAutoDuck = useCallback(async (enabled: boolean) => {
    const next = await window.watchTogether.settings.update({ voiceAutoDuck: enabled });
    setSettings(next);
  }, []);

  const roomChat = useRoomChat({
    syncPlay,
    offline: Boolean(session?.offline),
    authenticated: Boolean(session),
    currentUsername: session?.username,
    onToast: showToast,
  });

  const voice = useVoiceChat({
    syncPlay,
    offline: Boolean(session?.offline),
    authenticated: Boolean(session),
    currentUsername: session?.username,
    autoDuckEnabled: settings?.voiceAutoDuck ?? true,
    onSetAutoDuckEnabled: handleSetVoiceAutoDuck,
    onToast: showToast,
    sendRoomReaction: roomChat.sendReaction,
  });

  useEffect(() => {
    let active = true;
    const init = async () => {
      try {
        const [cfg, sess, dls, pState, spState, uState, tsStatus] = await Promise.all([
          window.watchTogether.settings.get(),
          window.watchTogether.auth.getSession(),
          window.watchTogether.downloads.list(),
          window.watchTogether.player.getState(),
          window.watchTogether.syncPlay.getState(),
          window.watchTogether.updates.getState(),
          window.watchTogether.tailscale.getStatus().catch(() => null),
        ]);
        if (!active) return;
        setSettings(cfg);
        setSession(sess);
        setDownloads(dls);
        setPlayer(pState);
        setSyncPlay(spState);
        setUpdateState(uState);
        if (tsStatus) {
          setTailscaleStatus(tsStatus);
          if (tsStatus.permissionDenied) {
            setTailscalePermissionDenied(true);
          }
        }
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
    const unsubPlaybackStopped = window.watchTogether.player.onPlaybackStopped((evt) => {
      // Refresh HomeView resume cards & Details modal immediately after reportPlaybackStopped completes
      setLibraryRefreshKey((k) => k + 1);
      setDetailRefreshKey((k) => k + 1);

      const patchItem = (item: MediaItem): MediaItem => {
        if (item.id !== evt.itemId) return item;
        const nextTicks = evt.played ? 0 : evt.positionTicks;
        const nextPct =
          !evt.played && evt.runtimeTicks && evt.runtimeTicks > 0
            ? Math.min(100, (nextTicks / evt.runtimeTicks) * 100)
            : evt.played
              ? 100
              : 0;
        return {
          ...item,
          played: evt.played,
          playbackPositionTicks: nextTicks,
          playedPercentage: nextPct,
          ...(evt.runtimeTicks ? { runtimeTicks: evt.runtimeTicks } : {}),
        };
      };

      const openDetail = selectedItemRef.current;
      if (openDetail) {
        if (openDetail.id === evt.itemId) {
          setSelectedItem((prev) => (prev ? patchItem(prev) : prev));
        }
        return;
      }

      const lastCtx = lastDetailContextRef.current;
      const matchesLastContext = Boolean(
        lastCtx &&
          (lastCtx.playedItemId === evt.itemId ||
            lastCtx.detailItem.id === evt.itemId ||
            (evt.seriesId && lastCtx.detailItem.id === evt.seriesId)),
      );

      if (matchesLastContext && lastCtx) {
        const targetDetail = patchItem(lastCtx.detailItem);
        setSelectedItem(targetDetail);
        if (!isOfflineRef.current) {
          void window.watchTogether.library
            .getItem(targetDetail.id)
            .then((fresh) => {
              setSelectedItem((prev) => (prev && prev.id === fresh.id ? fresh : prev));
            })
            .catch(() => {});
        }
      } else if (evt.ended && !isOfflineRef.current) {
        // Auto-close on video end returns back to the Details page even if launched outside Details
        void window.watchTogether.library
          .getItem(evt.itemId)
          .then((fresh) => {
            setSelectedItem(patchItem(fresh));
          })
          .catch(() => {});
      }
    });
    const unsubSync = window.watchTogether.syncPlay.onStateChanged(setSyncPlay);
    const unsubUpdate = window.watchTogether.updates.onStateChanged(setUpdateState);

    const handleFocus = () => {
      void refreshTailscaleStatus();
    };
    const handleOnline = () => {
      window.watchTogether.telemetry?.log('net', 'os.online');
    };
    const handleOffline = () => {
      window.watchTogether.telemetry?.log('net', 'os.offline');
    };
    window.addEventListener('focus', handleFocus);
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);

    return () => {
      active = false;
      window.removeEventListener('focus', handleFocus);
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      unsubSession();
      unsubDl();
      unsubPlayer();
      unsubPlaybackStopped();
      unsubSync();
      unsubUpdate();
    };
  }, [refreshTailscaleStatus, showToast]);

  const handleReconnect = useCallback(async () => {
    setReconnectingSession(true);
    try {
      const next = await window.watchTogether.auth.reconnect();
      if (!next) {
        setSession(null);
      } else if (!next.offline) {
        setSession(next);
        setLibraryRefreshKey((k) => k + 1);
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
  }, [showToast]);

  const handleOpenTailscaleGui = useCallback(async () => {
    const res = await window.watchTogether.tailscale.openGui();
    if (!res.ok) {
      showToast(res.error || 'Could not open Tailscale app');
    }
  }, [showToast]);

  const handleOpenTailscaleLogin = useCallback(
    async (explicitUrl?: string) => {
      const targetUrl = explicitUrl || tailscaleStatus?.authUrl;
      if (targetUrl) {
        const res = await window.watchTogether.tailscale.openAuthUrl(targetUrl);
        if (res.ok) {
          showToast('Opened Tailscale sign-in in your browser');
          return;
        }
      }
      await handleOpenTailscaleGui();
    },
    [handleOpenTailscaleGui, showToast, tailscaleStatus?.authUrl],
  );

  const handleConnectTailscale = useCallback(async (): Promise<boolean> => {
    setTailscaleBusy('connecting');
    try {
      const res = await window.watchTogether.tailscale.connect();
      if (res.permissionDenied) {
        setTailscalePermissionDenied(true);
        showToast('Tailscale needs elevated permission — open the Tailscale app');
        return false;
      }
      if (res.needsLogin) {
        setTailscaleStatus((prev) => ({
          installed: true,
          ...(prev || {}),
          state: 'needs_login',
          ...(res.authUrl ? { authUrl: res.authUrl } : {}),
        }));
        if (res.authUrl) {
          await handleOpenTailscaleLogin(res.authUrl);
        } else {
          showToast('Tailscale requires signing in');
        }
        return false;
      }
      if (res.status) {
        setTailscaleStatus(res.status);
      } else {
        await refreshTailscaleStatus();
      }
      if (res.ok) {
        setTailscalePermissionDenied(false);
        showToast('Tailscale connected');
        return true;
      }
      showToast(res.error || 'Could not connect Tailscale');
      return false;
    } finally {
      setTailscaleBusy(null);
      void refreshTailscaleStatus();
    }
  }, [handleOpenTailscaleLogin, refreshTailscaleStatus, showToast]);

  const handleDisconnectTailscale = useCallback(async (): Promise<boolean> => {
    setTailscaleBusy('disconnecting');
    try {
      const res = await window.watchTogether.tailscale.disconnect();
      if (res.permissionDenied) {
        setTailscalePermissionDenied(true);
        showToast('Tailscale needs elevated permission — open the Tailscale app');
        return false;
      }
      if (res.status) {
        setTailscaleStatus(res.status);
      } else {
        await refreshTailscaleStatus();
      }
      if (res.ok) {
        setTailscalePermissionDenied(false);
        showToast('Tailscale disconnected');
        return true;
      }
      showToast(res.error || 'Could not disconnect Tailscale');
      return false;
    } finally {
      setTailscaleBusy(null);
      void refreshTailscaleStatus();
    }
  }, [refreshTailscaleStatus, showToast]);

  const handleReconnectTailscale = useCallback(async (): Promise<boolean> => {
    setTailscaleBusy('reconnecting');
    try {
      const res = await window.watchTogether.tailscale.reconnect();
      if (res.permissionDenied) {
        setTailscalePermissionDenied(true);
        showToast('Tailscale needs elevated permission — open the Tailscale app');
        return false;
      }
      if (res.needsLogin) {
        setTailscaleStatus((prev) => ({
          installed: true,
          ...(prev || {}),
          state: 'needs_login',
          ...(res.authUrl ? { authUrl: res.authUrl } : {}),
        }));
        if (res.authUrl) {
          await handleOpenTailscaleLogin(res.authUrl);
        } else {
          showToast('Tailscale requires signing in');
        }
        return false;
      }
      if (res.status) {
        setTailscaleStatus(res.status);
      } else {
        await refreshTailscaleStatus();
      }
      if (res.ok) {
        setTailscalePermissionDenied(false);
        showToast('Tailscale reconnected');
        return true;
      }
      showToast(res.error || 'Could not reconnect Tailscale');
      return false;
    } finally {
      setTailscaleBusy(null);
      void refreshTailscaleStatus();
    }
  }, [handleOpenTailscaleLogin, refreshTailscaleStatus, showToast]);

  // Auto-connect Tailscale once on launch when enabled and using a Tailscale server URL
  useEffect(() => {
    if (booting || !settings || autoConnectAttemptedRef.current) return;
    autoConnectAttemptedRef.current = true;

    if (!settings.autoConnectTailscale || !isLikelyTailscaleUrl(settings.jellyfinUrl)) {
      return;
    }

    let cancelled = false;
    const runAutoConnect = async () => {
      const status = await refreshTailscaleStatus();
      if (cancelled || !status || !status.installed || status.state !== 'stopped') {
        return;
      }
      setTailscaleBusy('connecting');
      try {
        const res = await window.watchTogether.tailscale.connect();
        if (cancelled) return;
        if (res.permissionDenied) {
          setTailscalePermissionDenied(true);
          return;
        }
        if (res.needsLogin) {
          setTailscaleStatus((prev) => ({
            installed: true,
            ...(prev || {}),
            state: 'needs_login',
            ...(res.authUrl ? { authUrl: res.authUrl } : {}),
          }));
          return;
        }
        if (res.status) {
          setTailscaleStatus(res.status);
        } else {
          await refreshTailscaleStatus();
        }
        if (res.ok) {
          setTailscalePermissionDenied(false);
          showToast('Tailscale connected automatically');
          const next = await window.watchTogether.auth.reconnect().catch(() => null);
          if (!cancelled && next) {
            setSession(next);
          }
          if (!cancelled) {
            setLibraryRefreshKey((k) => k + 1);
          }
        }
      } finally {
        if (!cancelled) {
          setTailscaleBusy(null);
          void refreshTailscaleStatus();
        }
      }
    };

    void runAutoConnect();
    return () => {
      cancelled = true;
    };
  }, [booting, refreshTailscaleStatus, settings, showToast]);

  const handleStartDownload = async (itemId: string, quality: QualityProfile) => {
    const entry = await window.watchTogether.downloads.start({ itemId, quality });
    showToast(`Added to Downloads (${entry.quality})`);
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
    setDiscoverVisited(false);
    scrollByTabRef.current = {};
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
    (d) => isActiveDownloadStatus(d.status),
  ).length;

  const isOffline = Boolean(session.offline);
  const openRoomToJoin = !isOffline && !syncPlay.inGroup ? syncPlay.availableGroups[0] : undefined;
  const openRoomLocalBadge = openRoomToJoin
    ? getRoomLocalCopyBadge(openRoomToJoin.currentItemId, downloads)
    : null;
  const partner = getPartnerCopy(session.username);
  const isMac = window.watchTogether.platform === 'darwin';
  const showTailscaleSidebar = Boolean(
    tailscaleStatus?.installed || isLikelyTailscaleUrl(session.serverUrl),
  );

  const tailscaleControls: TailscaleControlProps = {
    status: tailscaleStatus,
    busy: tailscaleBusy,
    permissionDenied: tailscalePermissionDenied,
    onConnect: handleConnectTailscale,
    onReconnect: handleReconnectTailscale,
    onOpenLogin: () => handleOpenTailscaleLogin(),
    onOpenGui: handleOpenTailscaleGui,
  };

  const handleSidebarTailscaleToggle = async () => {
    if (tailscaleBusy) return;
    if (tailscalePermissionDenied || tailscaleStatus?.permissionDenied) {
      await handleOpenTailscaleGui();
      return;
    }
    if (tailscaleStatus?.state === 'needs_login') {
      await handleOpenTailscaleLogin();
      return;
    }
    if (tailscaleStatus?.state === 'running') {
      await handleDisconnectTailscale();
    } else {
      const ok = await handleConnectTailscale();
      if (ok) {
        if (isOffline) {
          await handleReconnect();
        } else {
          setLibraryRefreshKey((k) => k + 1);
        }
      }
    }
  };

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

          {/* Tailscale compact status & toggle */}
          {showTailscaleSidebar && (
            <div className="border-t border-[#1A1A1A] px-4 py-2.5 text-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex min-w-0 items-center gap-1.5 truncate text-[11px] font-medium">
                  {tailscaleBusy || tailscaleStatus?.state === 'starting' ? (
                    <Loader2 className="h-3 w-3 shrink-0 animate-spin text-[#E6C56B]" />
                  ) : (
                    <span
                      className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                        tailscaleStatus?.state === 'running'
                          ? 'bg-[#3DDC97]'
                          : tailscaleStatus?.state === 'needs_login' ||
                              tailscalePermissionDenied ||
                              tailscaleStatus?.permissionDenied
                            ? 'bg-[#E6C56B]'
                            : 'bg-[#555555]'
                      }`}
                    />
                  )}
                  <span
                    className={`truncate ${
                      tailscaleStatus?.state === 'running' && !tailscaleBusy
                        ? 'text-[#F5F5F5]'
                        : tailscaleBusy ||
                            tailscaleStatus?.state === 'starting' ||
                            tailscaleStatus?.state === 'needs_login'
                          ? 'text-[#E6C56B]'
                          : 'text-[#9A9A9A]'
                    }`}
                  >
                    {tailscaleBusy === 'connecting' || tailscaleStatus?.state === 'starting'
                      ? 'Connecting…'
                      : tailscaleBusy === 'reconnecting'
                        ? 'Reconnecting…'
                        : tailscaleBusy === 'disconnecting'
                          ? 'Disconnecting…'
                          : tailscaleStatus?.state === 'running'
                            ? 'Tailscale On'
                            : tailscaleStatus?.state === 'needs_login'
                              ? 'Needs Login'
                              : tailscaleStatus && !tailscaleStatus.installed
                                ? 'Tailscale Missing'
                                : 'Tailscale Off'}
                  </span>
                </span>

                {tailscalePermissionDenied || tailscaleStatus?.permissionDenied ? (
                  <button
                    type="button"
                    onClick={() => void handleOpenTailscaleGui()}
                    className="shrink-0 rounded border border-[#333333] bg-[#141414] px-2 py-0.5 text-[10px] font-medium text-[#E6C56B] hover:border-[#E6C56B]"
                  >
                    Open App
                  </button>
                ) : tailscaleStatus?.state === 'needs_login' ? (
                  <button
                    type="button"
                    onClick={() => void handleOpenTailscaleLogin()}
                    className="shrink-0 rounded border border-[#524522] bg-[#1F1A0D] px-2 py-0.5 text-[10px] font-medium text-[#E6C56B] hover:border-[#E6C56B]"
                  >
                    Sign in
                  </button>
                ) : tailscaleStatus?.installed !== false ? (
                  <button
                    type="button"
                    role="switch"
                    aria-checked={tailscaleStatus?.state === 'running'}
                    aria-label={
                      tailscaleStatus?.state === 'running'
                        ? 'Disconnect Tailscale'
                        : 'Connect Tailscale'
                    }
                    disabled={tailscaleBusy !== null}
                    onClick={() => void handleSidebarTailscaleToggle()}
                    className={`relative inline-flex h-4 w-7 shrink-0 items-center rounded-full border transition-colors disabled:opacity-50 ${
                      tailscaleStatus?.state === 'running'
                        ? 'border-[#3DDC97]/60 bg-[#0D261B]'
                        : 'border-[#2A2A2A] bg-[#141414]'
                    }`}
                  >
                    <span
                      className={`inline-block h-2.5 w-2.5 rounded-full transition-transform ${
                        tailscaleStatus?.state === 'running'
                          ? 'translate-x-3.5 bg-[#3DDC97]'
                          : 'translate-x-0.5 bg-[#666666]'
                      }`}
                    />
                  </button>
                ) : null}
              </div>
            </div>
          )}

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
          <div className="titlebar-drag flex h-10 shrink-0 items-center justify-end gap-3 border-b border-[#141414] bg-black px-5">
            {syncPlay.inGroup && syncPlay.reconnecting && (
              <span className="inline-flex items-center gap-1.5 rounded-full border border-[#F2B544]/35 bg-[#1F1A0D] px-2.5 py-0.5 text-[11px] font-medium text-[#F2B544]">
                <Loader2 className="h-3 w-3 animate-spin" />
                Reconnecting to room…
              </span>
            )}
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

          <main
            ref={mainRef}
            onScroll={(e) => {
              scrollByTabRef.current[scrollTabRef.current] = e.currentTarget.scrollTop;
            }}
            className="min-h-0 flex-1 overflow-y-auto px-7 pt-5"
          >
            <div hidden={tab !== 'home'}>
              {isOffline ? (
                <OfflineLibraryView
                  downloads={downloads}
                  serverUrl={session.serverUrl}
                  serverName={session.serverName}
                  reconnecting={reconnectingSession}
                  tailscale={tailscaleControls}
                  onReconnect={handleReconnect}
                  onPlaySolo={(id) => handlePlaySolo(id, false)}
                />
              ) : (
                <HomeView
                  downloads={downloads}
                  serverUrl={session.serverUrl}
                  subtitle={partner.librarySubtitle}
                  seerrConnected={session.seerrConnected}
                  refreshKey={libraryRefreshKey}
                  active={tab === 'home'}
                  tailscale={tailscaleControls}
                  onSelectItem={setSelectedItem}
                />
              )}
            </div>
            {tab === 'discover' && isOffline && (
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
            )}
            {discoverVisited && !isOffline && (
              <div hidden={tab !== 'discover'}>
                <DiscoverView seerrConnected={session.seerrConnected} />
              </div>
            )}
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
        chat={roomChat}
      />

      {/* Item Detail Modal */}
      {selectedItem && (
        <ItemDetailModal
          key={selectedItem.id}
          item={selectedItem}
          downloads={downloads}
          defaultQuality={settings.defaultQuality}
          watchButtonLabel={partner.watchButtonLabel}
          refreshKey={detailRefreshKey}
          onClose={() => {
            window.watchTogether.telemetry?.log('ui', 'ui.close_detail', {
              itemId: selectedItem.id,
            });
            setSelectedItem(null);
          }}
          onStartDownload={handleStartDownload}
          onLinkFile={async (itemId) => {
            await handleLinkFile(itemId);
          }}
          onPlaySolo={async (itemId, allowStreamFallback) => {
            lastDetailContextRef.current = { detailItem: selectedItem, playedItemId: itemId };
            await handlePlaySolo(itemId, allowStreamFallback);
          }}
          onWatchTogether={async (itemId) => {
            lastDetailContextRef.current = { detailItem: selectedItem, playedItemId: itemId };
            await handleWatchTogether(itemId);
          }}
        />
      )}

      {/* Missing Download Prompt during SyncPlay */}
      {syncPlay.waitingForDownloadItem && (
        <MissingDownloadModal
          key={syncPlay.waitingForDownloadItem.id}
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
