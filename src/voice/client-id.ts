let cachedClientId: string | null = null;

/**
 * Random id for this app window, sent on both the voice and room-channel sockets so the companion
 * server can deliver each reaction once per app instead of once per socket.
 */
export function getAppClientId(): string {
  if (!cachedClientId) {
    const raw =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    cachedClientId = raw.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 48);
  }
  return cachedClientId;
}
