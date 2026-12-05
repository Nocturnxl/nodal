/**
 * Which build is running. The Android build marks its page with
 * data-platform="android"; the desktop page has no mark.
 */
export const isAndroid = document.documentElement.dataset.platform === 'android';
