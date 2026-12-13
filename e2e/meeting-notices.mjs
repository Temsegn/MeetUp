/**
 * Browser test: chat unread badge + recording notices, in real Chrome.
 *
 *   node meeting-notices.mjs [.seed.json]
 *
 * Env: APP_URL (default http://localhost:5173), CHROME (default /usr/bin/google-chrome).
 * Desktop host, mobile guest (email invite link), late member, guest rejoin.
 * Exits 1 if any check fails. See README.md for setup.
 */
import fs from 'node:fs';
import puppeteer from 'puppeteer-core';

const seed = JSON.parse(fs.readFileSync(process.argv[2] ?? '.seed.json', 'utf8').trim().split('\n').pop());
const APP = process.env.APP_URL ?? 'http://localhost:5173';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
}

const browser = await puppeteer.launch({
  executablePath: process.env.CHROME ?? '/usr/bin/google-chrome',
  headless: 'new',
  args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--no-sandbox', '--window-size=1600,1000'],
});

const host_ = new URL(APP).hostname;
async function signedIn(name, refresh) {
  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  await page.setViewport({ width: 1600, height: 1000 });
  await ctx.setCookie({ name: 'ms_refresh', value: refresh, domain: host_, path: '/', httpOnly: true });
  page.on('pageerror', (e) => console.log(`  [${name} pageerror] ${e.message.slice(0, 200)}`));
  page.on('dialog', (d) => d.accept().catch(() => {}));
  await page.goto(`${APP}/app/meeting/${seed.roomId}`, { waitUntil: 'networkidle2', timeout: 60000 });
  return page;
}
async function clickText(page, text, tries = 30) {
  for (let i = 0; i < tries; i++) {
    const ok = await page.evaluate((t) => {
      const b = [...document.querySelectorAll('button')].find((x) => x.textContent?.trim().includes(t) && !x.disabled);
      b?.click();
      return Boolean(b);
    }, text);
    if (ok) return true;
    await wait(500);
  }
  return false;
}
const toasts = (p) => p.evaluate(() => [...document.querySelectorAll('[role="status"]')].map((n) => n.textContent?.trim() ?? ''));
const recBadge = (p) => p.evaluate(() => /REC \d+:\d+/.test(document.body.innerText));
const chatLabels = (p) => p.evaluate(() => [...document.querySelectorAll('button[aria-label^="Chat"]')].map((x) => x.getAttribute('aria-label')));
const admit = (host) => host.evaluate(() => { const b = document.querySelector('button[aria-label^="Admit"]'); b?.click(); return Boolean(b); });
async function waitFor(fn, ms = 8000) {
  for (let t = 0; t < ms; t += 400) {
    if (await fn()) return true;
    await wait(400);
  }
  return false;
}
async function guestJoin(page) {
  await page.goto(`${APP}/join/${seed.roomId}?invite=${encodeURIComponent(seed.invite)}`, { waitUntil: 'networkidle2', timeout: 60000 });
  // A returning guest is remembered and may skip the name form.
  const nameInput = await page
    .waitForSelector('input[placeholder="Enter your name"]', { timeout: 8000 })
    .catch(() => null);
  if (nameInput) {
    await nameInput.type('Guest Phone');
    await clickText(page, 'Ask to join');
  }
}

try {
  // ── Join: desktop host + mobile guest ───────────────────────────────────
  const host = await signedIn('host', seed.host);
  await clickText(host, 'Join meeting');
  await wait(3000);

  const gctx = await browser.createBrowserContext();
  const guest = await gctx.newPage();
  await guest.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
  guest.on('dialog', (d) => d.accept().catch(() => {}));
  await guestJoin(guest);
  await wait(2500);
  if (!(await admit(host))) {
    await host.evaluate(() => document.querySelector('button[aria-label^="Participants"]')?.click());
    await wait(800);
    await admit(host);
  }
  await wait(4000);
  // Close the participants panel if admitting opened it.
  await host.evaluate(() => { if (document.body.innerText.includes('Participants (')) document.querySelector('button[aria-label^="Participants"]')?.click(); });
  await wait(1500);

  // ── Speaking ring (Chrome's fake mic beeps) ─────────────────────────────
  const speaking = (p, local) => p.evaluate((l) =>
    [...document.querySelectorAll(`[data-meeting-tile][data-meeting-local="${l}"]`)]
      .some((t) => t.getAttribute('data-meeting-speaking') === '1'), local);
  const unmute = (p) => p.evaluate(() => {
    const b = [...document.querySelectorAll('button[aria-label]')]
      .find((x) => /^unmute/i.test(x.getAttribute('aria-label') ?? '') && x.offsetParent);
    b?.click();
  });
  await unmute(host);
  await unmute(guest);
  check('host sees own tile light up when speaking', await waitFor(() => speaking(host, '1'), 10000));
  check('host sees guest tile light up when guest speaks', await waitFor(() => speaking(host, '0'), 10000));
  check('guest sees host tile light up when host speaks', await waitFor(() => speaking(guest, '0'), 10000));
  await host.evaluate(() => [...document.querySelectorAll('button[aria-label="Microphone"]')].find((x) => x.offsetParent)?.click());
  check('muting turns the ring off for others',
    await waitFor(async () => !(await speaking(guest, '0')), 10000));
  await host.evaluate(() => [...document.querySelectorAll('button[aria-label="Microphone"]')].find((x) => x.offsetParent)?.click());
  await wait(1000);

  // ── Chat: guest → host badge ─────────────────────────────────────────────
  await guest.evaluate(() => [...document.querySelectorAll('button[aria-label^="Chat"]')].find((x) => x.offsetParent)?.click());
  await wait(800);
  const inputs = await guest.$$('input[placeholder^="Type a message"]');
  let input = null;
  for (const h of inputs) if (await h.evaluate((e) => Boolean(e.offsetParent))) input = h;
  await input?.type('hello host');
  await guest.keyboard.press('Enter');
  check('host sees unread count after guest message',
    await waitFor(async () => (await chatLabels(host)).some((l) => /1 unread/.test(l ?? ''))),
    JSON.stringify(await chatLabels(host)));
  await guest.evaluate(() => document.querySelector('button[aria-label="Close chat"]')?.click());
  await wait(500);

  // ── Chat: host → mobile guest badge ──────────────────────────────────────
  await host.evaluate(() => document.querySelector('button[aria-label^="Chat"]')?.click());
  await wait(800);
  await host.type('input[placeholder^="Type a message"]', 'hi guest');
  await host.keyboard.press('Enter');
  await wait(300);
  await host.evaluate(() => document.querySelector('button[aria-label="Close chat"]')?.click());
  check('mobile guest sees unread count after host message',
    await waitFor(async () => (await chatLabels(guest)).some((l) => /1 unread/.test(l ?? ''))),
    JSON.stringify(await chatLabels(guest)));

  // ── Recording start ──────────────────────────────────────────────────────
  if (!seed.autoRecord) {
    await host.evaluate(() => document.querySelector('button[aria-label="Record"]')?.click());
  }
  check('guest is told recording started',
    await waitFor(async () => (await toasts(guest)).some((t) => /being recorded/i.test(t))),
    JSON.stringify(await toasts(guest)));
  check('guest sees REC badge', await waitFor(() => recBadge(guest)));

  // ── Late joiner ──────────────────────────────────────────────────────────
  const late = await signedIn('late', seed.late);
  await clickText(late, 'Join meeting');
  await wait(1500);
  await admit(host);
  check('late joiner is told the meeting is being recorded',
    await waitFor(async () => (await toasts(late)).some((t) => /being recorded/i.test(t)), 12000),
    JSON.stringify(await toasts(late)));
  check('late joiner sees REC badge', await waitFor(() => recBadge(late)));

  // ── Guest leaves and rejoins ─────────────────────────────────────────────
  await guestJoin(guest);
  await wait(2000);
  await admit(host);
  check('rejoining guest is told the meeting is being recorded',
    await waitFor(async () => (await toasts(guest)).some((t) => /being recorded/i.test(t)), 12000),
    JSON.stringify(await toasts(guest)));
  await wait(6000);
  check('recording notice stays on screen (not a 3.5 s toast)',
    (await toasts(guest)).some((t) => /being recorded/i.test(t)));

  // ── Recording stop ───────────────────────────────────────────────────────
  await host.evaluate(() => document.querySelector('button[aria-label="Stop recording"]')?.click());
  for (const [name, p] of [['guest', guest], ['late joiner', late]]) {
    check(`${name} is told recording stopped`,
      await waitFor(async () => (await toasts(p)).some((t) => /Recording stopped/i.test(t))),
      JSON.stringify(await toasts(p)));
    check(`${name} REC badge is gone`, await waitFor(async () => !(await recBadge(p))));
  }
} catch (err) {
  check('test ran without crashing', false, err instanceof Error ? err.message : String(err));
} finally {
  await browser.close();
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} checks passed`);
process.exit(failed ? 1 : 0);
