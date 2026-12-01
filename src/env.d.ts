import type { WatchTogetherApi } from '../shared/types';

declare global {
  interface Window {
    watchTogether: WatchTogetherApi;
  }
}

export {};
