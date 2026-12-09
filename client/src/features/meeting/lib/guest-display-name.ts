/** Persist guest display names across invite-link revisits (keyed by room + email). */

export function guestDisplayNameStorageKey(roomId: string, email: string): string {
  return `meetup:guestName:${roomId}:${String(email).trim().toLowerCase()}`;
}

export function loadGuestDisplayName(roomId: string, email: string): string | null {
  if (!roomId || !email) return null;
  try {
    const raw = localStorage.getItem(guestDisplayNameStorageKey(roomId, email));
    const name = String(raw || '').trim();
    return name || null;
  } catch {
    return null;
  }
}

export function saveGuestDisplayName(roomId: string, email: string, name: string): void {
  const trimmed = String(name || '').trim();
  if (!roomId || !email || !trimmed) return;
  try {
    localStorage.setItem(guestDisplayNameStorageKey(roomId, email), trimmed.slice(0, 80));
  } catch {
    /* ignore quota / private mode */
  }
}

/**
 * Read the invited email out of a personal invite token (`?invite=`) for
 * display only. The server verifies the token's signature — never trust this.
 */
export function inviteTokenEmail(token: string | null | undefined): string {
  if (!token) return '';
  try {
    const payload = token.split('.')[0] ?? '';
    const b64 = payload.replace(/-/g, '+').replace(/_/g, '/');
    const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
    const parts = atob(padded).split('|');
    const email = (parts[1] ?? '').trim().toLowerCase();
    return email.includes('@') ? email : '';
  } catch {
    return '';
  }
}
