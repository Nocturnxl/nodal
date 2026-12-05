import { useEffect, useState } from 'react';
import { create } from 'zustand';

/**
 * Below this width (a phone, or a narrow tablet window) the conversation list
 * becomes a slide-out menu and the inspector a sheet over the chat. The
 * desktop window is never this narrow, so its layout does not change.
 */
const NARROW = '(max-width: 767px)';

export function useNarrow(): boolean {
  const [narrow, setNarrow] = useState(() => window.matchMedia(NARROW).matches);
  useEffect(() => {
    const mq = window.matchMedia(NARROW);
    const on = () => setNarrow(mq.matches);
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, []);
  return narrow;
}

interface Layout {
  /** The conversation list, shown over the chat on a narrow screen. */
  navOpen: boolean;
  /** The inspector, shown over the chat on a narrow screen. Wide screens use the inspectorOpen setting. */
  sheetOpen: boolean;
  setNavOpen(open: boolean): void;
  setSheetOpen(open: boolean): void;
}

export const useLayout = create<Layout>((set) => ({
  navOpen: false,
  sheetOpen: false,
  setNavOpen: (navOpen) => set({ navOpen }),
  setSheetOpen: (sheetOpen) => set({ sheetOpen }),
}));

/** Android's back button closes the menu or the inspector before it leaves the app. */
export function useBackCloses(open: boolean, close: () => void): void {
  useEffect(() => {
    if (!open) return;
    const onBack = (e: Event) => {
      e.preventDefault();
      close();
    };
    window.addEventListener('nodal:back', onBack);
    return () => window.removeEventListener('nodal:back', onBack);
  }, [open, close]);
}
