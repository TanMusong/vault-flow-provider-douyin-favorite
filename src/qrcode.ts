import { createHash } from 'node:crypto';
import type {
  ProviderContext,
  QrcodeResult,
  QrcodeScanResult,
  TaskErrorResult,
  DeleteTaskResult,
  Page,
  Response,
} from '@vault-flow/provider-api';

/**
 * Douyin QR login session (https://www.douyin.com/).
 *
 * Drives the real page and only observes what the page itself does — the
 * platform's passport SDK renders the scan panel (`#douyin_login_comp_scan_title`)
 * with the code as an inline `data:image` URL and polls
 * `GET /passport/web/check_qrconnect` on its own. Selectors anchor on stable ids
 * and structure (data:image + square size), never on obfuscated class names.
 *
 * Flow: open login entry → capture QR → report it → keep watching:
 * `check_qrconnect` status new → scanned → confirmed / expired; expiry is not
 * terminal — the page's 「点击刷新」 is clicked and the replacement code is
 * pushed via `emitQrcodeRefresh` until scan succeeds or the session is cancelled.
 */
const LOGIN_URL = 'https://www.douyin.com/';
const QR_MIN_SIZE = 100;
const QR_POLL_INTERVAL_MS = 2000;
const SCAN_WAIT_TIMEOUT_MS = 5 * 60 * 1000;

interface QrSession {
  stop(): void;
}

const sessions = new Map<string, QrSession>();

function msg(locale: string, key: string, fallback: string): string {
  const messages: Record<string, Record<string, string>> = {
    'qr_open_failed': { 'zh-CN': '未能打开抖音扫码登录面板', 'zh-TW': '未能打開抖音掃碼登入面板', 'en-US': 'Failed to open the Douyin QR login panel' },
    'qr_not_found': { 'zh-CN': '未能获取登录二维码', 'zh-TW': '未能取得登入二維碼', 'en-US': 'Failed to capture the login QR code' },
    'qr_timeout': { 'zh-CN': '等待扫码超时', 'zh-TW': '等待掃碼逾時', 'en-US': 'Timed out waiting for the QR scan' },
    'qr_denied': { 'zh-CN': '扫码登录被拒绝', 'zh-TW': '掃碼登入被拒絕', 'en-US': 'QR login was denied' },
    'qr_cancelled': { 'zh-CN': '扫码登录已取消', 'zh-TW': '掃碼登入已取消', 'en-US': 'QR login cancelled' },
    'qr_failed': { 'zh-CN': '扫码登录失败', 'zh-TW': '掃碼登入失敗', 'en-US': 'QR login failed' },
  };
  const m = messages[key];
  return m ? (m[locale] || m['en-US'] || fallback) : fallback;
}

async function isLoginPanelOpen(page: Page): Promise<boolean> {
  return (
    (await page.locator('#douyin_login_comp_scan_title').count()) > 0 ||
    (await page.getByText('扫码登录').count()) > 0
  );
}

/** Switch to the scan tab if the passport panel opened on another login mode. */
async function ensureScanTab(page: Page): Promise<void> {
  if ((await page.locator('#douyin_login_comp_scan_title').count()) > 0) return;
  await page.getByText('扫码登录').first().click({ timeout: 1500 }).catch(() => undefined);
}

/** QR expiry is not terminal: click the page's refresh entry to get a new code. */
async function tryRefreshQr(page: Page): Promise<void> {
  await page
    .getByText('点击刷新', { exact: false })
    .first()
    .click({ timeout: 2000 })
    .catch(() => undefined);
}

/**
 * Login entry click. DOM-level trigger first (collapsed headers can be 0×0 and
 * Playwright's visibility click gets intercepted), real visible click as fallback.
 */
async function tryOpenLoginEntry(page: Page): Promise<void> {
  const domClicked = await page
    .evaluate(() => {
      const nodes = Array.from(document.querySelectorAll('button, a'));
      const btn = nodes.find((el) => (el.textContent || '').trim() === '登录') as HTMLElement | undefined;
      if (!btn) return false;
      btn.click();
      return true;
    })
    .catch(() => false);
  if (domClicked && (await isLoginPanelOpen(page))) return;

  const candidates: Array<() => Promise<unknown>> = [
    () => page.getByText('需先登录').first().click({ timeout: 2000 }),
    () => page.click('button.semi-button-primary:has-text("登录")', { timeout: 2000 }),
    () => page.getByText('登录', { exact: true }).first().click({ timeout: 2000 }),
  ];
  for (const click of candidates) {
    await click().catch(() => undefined);
    if (await isLoginPanelOpen(page)) return;
    await page.waitForTimeout(600);
  }
}

async function openLogin(page: Page, locale: string): Promise<void> {
  // The passport panel renders asynchronously and can take 20s+.
  for (let attempt = 0; attempt < 6; attempt++) {
    if (await isLoginPanelOpen(page)) {
      await ensureScanTab(page);
      return;
    }
    await tryOpenLoginEntry(page);
    await page.waitForTimeout(3500);
  }
  await page.waitForTimeout(5000);
  if (!(await isLoginPanelOpen(page))) {
    throw new Error(msg(locale, 'qr_open_failed', 'Failed to open the Douyin QR login panel'));
  }
  await ensureScanTab(page);
}

/** Grab the scan panel's QR image: inline `data:image`, square, near the panel title. */
async function findQrSrc(page: Page): Promise<string | null> {
  if (!(await isLoginPanelOpen(page))) return null;
  const anchorBox =
    (await page.locator('#douyin_login_comp_scan_title').first().boundingBox().catch(() => null)) ??
    (await page.getByText('扫码登录').first().boundingBox().catch(() => null));

  const images = page.locator('img[src^="data:image"]');
  const count = await images.count();
  let best: { src: string; dist: number } | null = null;
  for (let i = 0; i < count; i++) {
    const image = images.nth(i);
    const box = await image.boundingBox().catch(() => null);
    if (!box || box.width < QR_MIN_SIZE || box.height < QR_MIN_SIZE) continue;
    if (Math.abs(box.width - box.height) > 30) continue;
    let dist = 0;
    if (anchorBox) {
      const dx = box.x + box.width / 2 - (anchorBox.x + anchorBox.width / 2);
      const dy = box.y + box.height / 2 - (anchorBox.y + anchorBox.height / 2);
      dist = Math.hypot(dx, dy);
      if (dist > 600) continue;
    }
    const src = await image.getAttribute('src');
    if (src && (!best || dist < best.dist)) best = { src, dist };
  }
  return best ? best.src : null;
}

function fingerprint(src: string): string {
  return createHash('sha1').update(src).digest('hex');
}

/** Serialize the logged-in cookie jar into the config `a=b; c=d` format. */
async function extractCookies(page: Page): Promise<string> {
  const cookies = await page.context().cookies().catch(() => []);
  return cookies
    .filter((c) => c.domain.endsWith('douyin.com') && c.value)
    .map((c) => `${c.name}=${c.value}`)
    .join('; ');
}

/**
 * Start a QR login session bound to `ctx.taskId`. Resolves with the first code;
 * the session keeps running in the background and reports progress through
 * `emitQrcodeRefresh` (replacement codes) and `emitQrcodeScanResult`.
 */
export async function startQrcodeSession(ctx: ProviderContext): Promise<QrcodeResult | TaskErrorResult> {
  await stopQrcodeSession(ctx.taskId);

  let page: Page;
  try {
    const context = await ctx.getBrowserContext(ctx.taskId);
    page = await context.newPage();
    // Heavy media streams on the feed delay the passport panel; the QR itself
    // is a data: URL image and never goes through the network stack.
    await page.route(
      /\.(flv|m3u8|sdp|mp4|ts)(\?|$)|pull-(flv|hls|lls)-/,
      (route) => route.abort().catch(() => undefined)
    );
    await page.goto(LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await openLogin(page, ctx.locale);
  } catch (err) {
    return { success: false, message: (err as Error).message || msg(ctx.locale, 'qr_open_failed', 'Failed to open the Douyin QR login panel') };
  }

  // Capture the first code — the panel may still be rendering the image.
  let firstSrc: string | null = null;
  for (let i = 0; i < 15 && !firstSrc; i++) {
    firstSrc = await findQrSrc(page).catch(() => null);
    if (!firstSrc) {
      await ensureScanTab(page).catch(() => undefined);
      await page.waitForTimeout(1000);
    }
  }
  if (!firstSrc) {
    await page.close().catch(() => undefined);
    return { success: false, message: msg(ctx.locale, 'qr_not_found', 'Failed to capture the login QR code') };
  }

  const session = runBackgroundSession(ctx, page, firstSrc);
  sessions.set(ctx.taskId, session);
  return { success: true, image: firstSrc };
}

/**
 * Watch the login page until the scan settles. Reports:
 * - `emitQrcodeRefresh` when the page replaces the code (expiry → auto refresh)
 * - `emitQrcodeScanResult` for scanned / succeeded (with cookies) / failed
 */
function runBackgroundSession(ctx: ProviderContext, page: Page, firstSrc: string): QrSession {
  let stopped = false;
  let reportedScanned = false;
  let sawScanPoll = false;
  let settled = false;
  let lastFp = fingerprint(firstSrc);

  const emitScan = (result: QrcodeScanResult): void => {
    if (stopped) return;
    try { ctx.emitQrcodeScanResult(result); } catch { /* ignore */ }
  };

  const finish = (result: QrcodeScanResult): void => {
    if (settled) return;
    settled = true;
    // Emit before cleanup — cleanup marks the session stopped.
    emitScan(result);
    cleanup();
  };

  const tryFinishSuccess = (): void => {
    if (settled) return;
    void extractCookies(page)
      .then((cookies) => finish({ status: 'succeeded', cookies }))
      .catch(() => finish({ status: 'succeeded' }));
  };

  const onResponse = (response: Response): void => {
    const url = response.url();
    if (!url.includes('check_qrconnect')) return;
    sawScanPoll = true;
    void response
      .json()
      .then((body: unknown) => {
        const status = (body as { data?: { status?: string } })?.data?.status;
        if (status === 'scanned' && !reportedScanned) {
          reportedScanned = true;
          emitScan({ status: 'scanned' });
        } else if (status === 'confirmed' || status === 'success') {
          tryFinishSuccess();
        } else if (status === 'expired') {
          // Not terminal — refresh the code and keep waiting.
          reportedScanned = false;
          void tryRefreshQr(page);
        } else if (status === 'error' || status === 'denied') {
          finish({ status: 'failed', message: msg(ctx.locale, 'qr_denied', 'QR login was denied') });
        }
      })
      .catch(() => undefined);
  };

  // After confirmation the page auto-redirects and `confirmed` often never
  // arrives — treat a main-frame navigation (once scanning started) as success.
  const onFrameNavigated = (...args: unknown[]): void => {
    const frame = args[0] as { parentFrame(): unknown };
    if (sawScanPoll && frame.parentFrame() === null) {
      tryFinishSuccess();
    }
  };

  // Fallbacks: the SPA may never surface check_qrconnect states visibly.
  const panelWatcher = setInterval(() => {
    if (stopped || settled) return;
    void (async () => {
      try {
        if (!reportedScanned && (await page.getByText('扫码成功').count()) > 0) {
          reportedScanned = true;
          emitScan({ status: 'scanned' });
        }
        if (reportedScanned && !(await isLoginPanelOpen(page))) {
          tryFinishSuccess();
        }
      } catch { /* page navigating — skip this round */ }
    })();
  }, QR_POLL_INTERVAL_MS);

  // Local snapshot poll: detects the page replacing the code (auto refresh).
  const qrPoll = setInterval(() => {
    if (stopped || settled) return;
    void (async () => {
      try {
        const src = await findQrSrc(page);
        if (src) {
          const fp = fingerprint(src);
          if (fp !== lastFp) {
            lastFp = fp;
            reportedScanned = false;
            try { ctx.emitQrcodeUpdate(src); } catch { /* ignore */ }
          }
        }
      } catch { /* skip */ }
    })();
  }, QR_POLL_INTERVAL_MS);

  const timeout = setTimeout(() => {
    finish({ status: 'failed', message: msg(ctx.locale, 'qr_timeout', 'Timed out waiting for the QR scan') });
  }, SCAN_WAIT_TIMEOUT_MS);

  function cleanup(): void {
    stopped = true;
    clearInterval(panelWatcher);
    clearInterval(qrPoll);
    clearTimeout(timeout);
    page.off('response', onResponse);
    page.off('framenavigated', onFrameNavigated as never);
    sessions.delete(ctx.taskId);
    void page.close().catch(() => undefined);
  }

  page.on('response', onResponse);
  page.on('framenavigated', onFrameNavigated as never);

  return {
    stop() {
      if (settled) return;
      settled = true;
      cleanup();
    },
  };
}

/** Cancel the session for `taskId`. Safe to call when no session is active. */
export async function stopQrcodeSession(taskId: string): Promise<DeleteTaskResult> {
  const session = sessions.get(taskId);
  if (session) {
    sessions.delete(taskId);
    session.stop();
  }
  return { success: true };
}
