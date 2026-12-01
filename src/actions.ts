import type { Page } from '@vault-flow/provider-api';

export const COLLECTION_URL = 'https://www.douyin.com/user/self?showSubTab=video&showTab=favorite_collection';

const COLLECT_BTN = '[data-e2e="video-player-collect"]';

/**
 * The collect button is mounted asynchronously after domcontentloaded, so wait
 * for it instead of checking once. Returns the button's data-e2e-state, or
 * 'none' when it never shows up.
 */
async function waitForCollectState(page: Page, timeoutMs: number): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = await page.evaluate((sel: string) => {
      const btn = document.querySelector(sel);
      return btn ? (btn.getAttribute('data-e2e-state') || 'present') : 'none';
    }, COLLECT_BTN).catch(() => 'none');
    if (state !== 'none') return state;
    await new Promise<void>(r => setTimeout(r, 1000));
  }
  return 'none';
}

export async function unfavoritePage(page: Page, detailUrl: string): Promise<void> {
  for (let retry = 0; retry < 3; retry++) {
    await new Promise<void>(r => setTimeout(r, 2000));
    try {
      await page.goto(detailUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
      const beforeState = await waitForCollectState(page, 20000);
      if (beforeState === 'none') continue;
      if (beforeState !== 'video-player-is-collected') return;
      await page.evaluate((sel: string) => {
        const btn = document.querySelector(sel) as HTMLElement | null;
        if (btn) btn.click();
      }, COLLECT_BTN);
      for (let i = 0; i < 10; i++) {
        await new Promise<void>(r => setTimeout(r, 1000));
        const afterState = await page.evaluate((sel: string) => {
          const btn = document.querySelector(sel);
          return btn ? (btn.getAttribute('data-e2e-state') || 'present') : 'none';
        }, COLLECT_BTN).catch(() => 'none');
        if (afterState === 'video-player-no-collect') return;
        if (afterState === 'none') break;
      }
    } catch (e) {
    }
  }
  console.error('[douyin] unfavorite error: failed to unfavorite after 3 attempts');
}
