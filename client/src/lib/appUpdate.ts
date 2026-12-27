/**
 * Keeps open tabs on the latest deploy — silently, with no "new version"
 * message.
 *
 * The SPA never reloads itself, so a tab opened before a deploy keeps running
 * the old JavaScript. This watcher compares the running entry bundle with the
 * one in the live index.html and, once a new build is out:
 *  - turns the next in-app navigation into a full page load (fresh code),
 *  - reloads in the background when the tab is hidden (never during a live
 *    meeting, so a call is not cut off),
 *  - reloads if a lazy chunk from the old build is gone (vite:preloadError).
 */

const ENTRY_RE = /\/assets\/index-[\w-]+\.js/;
const CHECK_EVERY_MS = 2 * 60 * 1000;

function runningEntry(): string | null {
  const el = document.querySelector<HTMLScriptElement>(
    'script[type="module"][src*="/assets/index-"]',
  );
  const src = el?.getAttribute('src') ?? '';
  return src.match(ENTRY_RE)?.[0] ?? null;
}

async function liveEntry(): Promise<string | null> {
  const res = await fetch('/', { cache: 'no-store', headers: { Accept: 'text/html' } });
  if (!res.ok) return null;
  const html = await res.text();
  return html.match(ENTRY_RE)?.[0] ?? null;
}

/** Live meeting pages — never reload these on our own. */
const MEETING_PATH = /^\/(app\/meeting|join|room)\//;

function inLiveMeeting(): boolean {
  return MEETING_PATH.test(window.location.pathname);
}

export function startAppUpdateWatcher(): void {
  // A lazy chunk from an older build no longer exists on the server.
  window.addEventListener('vite:preloadError', (event) => {
    event.preventDefault();
    window.location.reload();
  });

  if (import.meta.env.DEV) return;
  const running = runningEntry();
  if (!running) return;

  let updateReady = false;

  // Once a new build is live, in-app navigation becomes a full load.
  const originalPush = history.pushState.bind(history);
  history.pushState = (data: unknown, unused: string, url?: string | URL | null) => {
    if (updateReady && url) {
      window.location.assign(String(url));
      return;
    }
    originalPush(data, unused, url);
  };

  const check = async () => {
    if (updateReady) return;
    try {
      const latest = await liveEntry();
      if (latest && latest !== running) {
        updateReady = true;
        if (document.visibilityState === 'hidden') reloadIfIdle();
      }
    } catch {
      /* offline — try again later */
    }
  };

  // Quietly switch to the new build while nobody is looking at the tab.
  const reloadIfIdle = () => {
    if (updateReady && document.visibilityState === 'hidden' && !inLiveMeeting()) {
      window.location.reload();
    }
  };

  window.setInterval(() => void check(), CHECK_EVERY_MS);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void check();
    else reloadIfIdle();
  });
  window.addEventListener('focus', () => void check());
}
