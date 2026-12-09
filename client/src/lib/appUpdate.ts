/**
 * Keeps open tabs on the latest deploy.
 *
 * The SPA never reloads itself, so a tab opened before a deploy keeps running
 * the old JavaScript — even when the user then opens a meeting in it. This
 * watcher compares the running entry bundle with the one in the live
 * index.html and, once a new build is out:
 *  - turns the next in-app navigation into a full page load (fresh code),
 *  - shows a small "new version" notice with a Reload button,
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

function showUpdateNotice(): void {
  if (document.getElementById('samtal-update-notice')) return;
  const box = document.createElement('div');
  box.id = 'samtal-update-notice';
  box.setAttribute('role', 'status');
  box.style.cssText = [
    'position:fixed',
    'bottom:16px',
    'left:50%',
    'transform:translateX(-50%)',
    'z-index:10001',
    'display:flex',
    'align-items:center',
    'gap:12px',
    'max-width:calc(100vw - 24px)',
    'padding:8px 8px 8px 14px',
    'background:#fff',
    'border:1px solid #016BE6',
    'border-radius:3px',
    'box-shadow:0 4px 16px rgba(1,107,230,0.12)',
    'font:500 13px/1.4 Inter,system-ui,sans-serif',
    'color:#151D2B',
  ].join(';');
  const text = document.createElement('span');
  text.textContent = 'A new version of Samtal is available.';
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.textContent = 'Reload';
  btn.style.cssText =
    'border:0;border-radius:2px;background:#016BE6;color:#fff;padding:6px 12px;font:600 12px Inter,system-ui,sans-serif;cursor:pointer';
  btn.addEventListener('click', () => window.location.reload());
  box.append(text, btn);
  document.body.appendChild(box);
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
        showUpdateNotice();
      }
    } catch {
      /* offline — try again later */
    }
  };

  window.setInterval(() => void check(), CHECK_EVERY_MS);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void check();
  });
  window.addEventListener('focus', () => void check());
}
