/**
 * Dismiss the reader HUD for `bookKey`, preferring the atomic `dismissHud` store
 * action when available and falling back to clearing `hoveredBookKey`.
 */
export function dismissBookHud(
  bookKey: string,
  dismissHud?: (key?: string) => void,
  setHoveredBookKey?: (key: string | null) => void,
): void {
  if (dismissHud) {
    dismissHud(bookKey);
  } else {
    setHoveredBookKey?.('');
  }
}
