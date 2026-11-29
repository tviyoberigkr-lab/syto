// Syto — скільки місця на екрані займає реклама. Відкриває по дві статті джерела у справжньому браузері
// (Playwright, екран телефона 390×844), чекає, поки довантажаться банери, рахує їхню площу в межах першого
// екрана й усієї сторінки і зберігає знімок. Запуск: node tools/ad_shots.mjs [id джерела …]
// Нащо: лічильник рекламних мереж у коді (tools/check_ads.mjs) показує, що підключено, але не показує,
// наскільки заважає читати. Рішення про виліт джерела ухвалюється за цим інструментом і очима Романа.
// Нічого не змінює. Знімки — у tests/ad-shots/. CoLaba Production
import { readFile, mkdir } from 'node:fs/promises';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { parseFeed } from '../pipeline/lib.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SHOTS = join(ROOT, 'tests/ad-shots');
const UA_FEED = 'Mozilla/5.0 (compatible; SytoNewsBot/1.0; +https://tviyoberigkr-lab.github.io/syto/)';

// Що вважаємо рекламою на сторінці: рамки відомих мереж і блоки з промовистими іменами.
const AD_SELECTOR = [
  'iframe[src*="doubleclick"]', 'iframe[src*="googlesyndication"]', 'iframe[src*="safeframe"]',
  'iframe[src*="adnxs"]', 'iframe[src*="criteo"]', 'iframe[src*="teads"]', 'iframe[src*="admixer"]',
  'iframe[id*="google_ads"]', 'ins.adsbygoogle', '[id^="div-gpt-ad"]', '[class*="advert"]',
  '[class*="banner"]', '[class*="promo-block"]', '[data-ad-slot]', '[id*="taboola"]', '[class*="taboola"]',
  '[id*="outbrain"]', '[class*="OUTBRAIN"]', '[class*="mgid"]', '[id*="mgid"]',
].join(',');

async function articlesOf(feed) {
  const res = await fetch(feed, { headers: { 'user-agent': UA_FEED }, signal: AbortSignal.timeout(20000) });
  const xml = await res.text();
  return parseFeed(xml).slice(0, 2).map((r) => r.link).filter(Boolean);
}

async function measure(page, url) {
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
  await page.waitForTimeout(6000); // банери приходять окремими запитами вже після завантаження сторінки
  try { await page.evaluate(() => window.scrollBy(0, 600)); await page.waitForTimeout(3000); } catch { /* байдуже */ }
  return page.evaluate((sel) => {
    const vw = window.innerWidth, vh = window.innerHeight;
    const docH = Math.max(document.body.scrollHeight, vh);
    let firstScreen = 0, total = 0, count = 0;
    const seen = [];
    for (const el of document.querySelectorAll(sel)) {
      const r = el.getBoundingClientRect();
      const top = r.top + window.scrollY;
      if (r.width < 40 || r.height < 30) continue;                   // іконки й службові рамки не рахуємо
      if (seen.some((s) => Math.abs(s.top - top) < 8 && Math.abs(s.left - r.left) < 8)) continue; // вкладені блоки
      count++;
      total += r.width * r.height;
      const visTop = Math.max(top, 0), visBottom = Math.min(top + r.height, vh);
      const area = visBottom > visTop ? Math.min(r.width, vw) * (visBottom - visTop) : 0;
      firstScreen += area;
      const src = el.getAttribute('src') || '';
      const what = (el.tagName.toLowerCase() + (src ? ' ' + (src.split('/')[2] || src).slice(0, 28)
        : ' ' + ((el.id || el.className || '').toString().trim().split(/\s+/)[0] || '?').slice(0, 28)));
      seen.push({ top, left: r.left, firstArea: area, what, w: r.width, h: r.height });
    }
    // перелік того, що саме порахували рекламою на першому екрані: інакше службовий банер (згода на cookie,
    // заклик до пожертв) не відрізнити від справжнього оголошення, маючи лише відсотки
    const onFirst = seen.filter((x) => x.firstArea > 0).sort((a, b) => b.firstArea - a.firstArea).slice(0, 4)
      .map((x) => `${x.what} ${Math.round(x.w)}×${Math.round(x.h)}`);
    return { count, firstPct: Math.round((firstScreen / (vw * vh)) * 100), totalPct: Math.round((total / (vw * docH)) * 100), onFirst };
  }, AD_SELECTOR);
}

const wanted = process.argv.slice(2);
const sources = JSON.parse(await readFile(resolve(ROOT, 'sources.json'), 'utf8')).sources
  .filter((s) => (wanted.length ? wanted.includes(s.id) : s.enabled !== false));
await mkdir(SHOTS, { recursive: true });
const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: 'uk-UA',
  userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36' });
const rows = [];
for (const s of sources) {
  try {
    const links = await articlesOf(s.feed);
    if (!links.length) { rows.push({ s, error: 'у стрічці немає посилань' }); continue; }
    const page = await ctx.newPage();
    const got = [];
    for (const [i, url] of links.entries()) {
      try {
        got.push(await measure(page, url));
        await page.screenshot({ path: join(SHOTS, `${s.id}-${i + 1}.png`) });
      } catch (e) { got.push({ error: String(e.message).slice(0, 50) }); }
    }
    await page.close();
    const ok = got.filter((g) => g.count !== undefined);
    if (!ok.length) { rows.push({ s, error: got[0]?.error ?? 'сторінка не відкрилася' }); continue; }
    const avg = (f) => Math.round(ok.reduce((a, g) => a + g[f], 0) / ok.length);
    rows.push({ s, count: avg('count'), first: avg('firstPct'), total: avg('totalPct'), onFirst: [...new Set(ok.flatMap((g) => g.onFirst ?? []))].slice(0, 4) });
  } catch (e) { rows.push({ s, error: String(e.message).slice(0, 50) }); }
}
await browser.close();
rows.sort((a, b) => (b.first ?? -1) - (a.first ?? -1));
console.log('1-й екран | уся стор. | блоків | джерело');
for (const r of rows) {
  if (r.error) { console.log(`     ?    |     ?     |    ?   | ${r.s.name} (${r.s.id}) — ${r.error}`); continue; }
  console.log(`   ${String(r.first).padStart(3)}%   |    ${String(r.total).padStart(3)}%    |   ${String(r.count).padStart(2)}   | ${r.s.name} (${r.s.id})`);
  if (r.onFirst?.length) console.log(`          на першому екрані: ${r.onFirst.join(' · ')}`);
}
const bad = rows.filter((r) => (r.first ?? 0) >= 30);
console.log(`\nПеревірено ${rows.length}. Реклама займає 30%+ першого екрана: ${bad.length}${bad.length ? ' — ' + bad.map((r) => r.s.id).join(', ') : ''}.`);
console.log('Знімки збережено як артефакт запуску (tests/ad-shots).');
