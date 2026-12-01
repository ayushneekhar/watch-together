export interface PartnerCopy {
  partnerName: string | null;
  watchButtonLabel: string;
  watchVerbPhrase: string;
  librarySubtitle: string;
  downloadsSubtitle: string;
  autoJoinDescription: string;
  missingDownloadCopy: string;
}

export function getPartnerCopy(username?: string | null): PartnerCopy {
  const lower = (username || '').trim().toLowerCase();
  if (lower === 'amrita') {
    return {
      partnerName: 'Ayush',
      watchButtonLabel: 'Watch with Ayush',
      watchVerbPhrase: 'in sync with Ayush',
      librarySubtitle: 'Download anything to watch locally in sync with Ayush',
      downloadsSubtitle: 'Local copies play smoothly offline and stay in sync with Ayush',
      autoJoinDescription:
        "Automatically join Ayush's room if one is already open when you click Watch with Ayush",
      missingDownloadCopy:
        'Downloading first gives you zero buffering on slow Wi-Fi while staying in sync with Ayush. Or link an existing file or stream now.',
    };
  }
  if (lower === 'ayush') {
    return {
      partnerName: 'Amrita',
      watchButtonLabel: 'Watch with Amrita',
      watchVerbPhrase: 'in sync with Amrita',
      librarySubtitle: 'Download or stream anything to watch in sync with Amrita',
      downloadsSubtitle: 'Local copies play smoothly offline and stay in sync with Amrita',
      autoJoinDescription:
        "Automatically join Amrita's room if one is already open when you click Watch with Amrita",
      missingDownloadCopy:
        'Downloading first gives you zero buffering while staying in sync with Amrita. Or link an existing file or stream now.',
    };
  }
  return {
    partnerName: null,
    watchButtonLabel: 'Watch Together',
    watchVerbPhrase: 'in sync together',
    librarySubtitle: 'Download anything to watch locally in sync together',
    downloadsSubtitle: 'Local copies play smoothly offline and stay in sync together',
    autoJoinDescription:
      'Automatically join an open Watch Together room when starting playback',
    missingDownloadCopy:
      'Downloading first gives you zero buffering while staying in sync. Or link an existing file or stream now.',
  };
}
