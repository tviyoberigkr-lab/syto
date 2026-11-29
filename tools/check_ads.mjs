// Syto — скільки реклами й стеження на сторінках джерела. Запуск: node tools/check_ads.mjs [id джерела …]
// (без аргументів — усі увімкнені). Краще запускати з GitHub через workflow «Перевірка реклами»: частина
// українських сайтів не відповідає із чужих мереж, та й оцінка має збігатися з тим, що бачить збірка.
// Як рахуємо: беремо по дві свіжі статті зі стрічки, тягнемо HTML і шукаємо відомі рекламні та трекерні
// мережі (Google Ads, Admixer, Criteo, Taboola тощо). Це оцінка «за кодом сторінки»: банери підвантажуються
// скриптами, тому точну кількість блоків без браузера не порахувати, але набір мереж і вага HTML добре
// показують, наскільки сайт завішаний. Нічого не змінює — лише друкує таблицю. CoLaba Production
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseFeed } from '../pipeline/lib.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const UA = 'Mozilla/5.0 (compatible; SytoNewsBot/1.0; +https://tviyoberigkr-lab.github.io/syto/)';

// мережа → як називаємо її у звіті
const NETWORKS = [
  [/googletagservices|securepubads|doubleclick\.net|adsbygoogle|pagead2\.googlesyndication/i, 'Google Ads'],
  [/admixer/i, 'Admixer'], [/criteo/i, 'Criteo'], [/taboola/i, 'Taboola'], [/outbrain/i, 'Outbrain'],
  [/mgid\.com|marketgid/i, 'MGID'], [/adriver/i, 'AdRiver'], [/yandex\.ru\/ads|an\.yandex/i, 'Yandex Ads'],
  [/pubmatic/i, 'PubMatic'], [/rubiconproject|magnite/i, 'Magnite'], [/openx\.net/i, 'OpenX'],
  [/appnexus|adnxs/i, 'AppNexus'], [/smartadserver/i, 'SmartAdServer'], [/adform/i, 'Adform'],
  [/teads/i, 'Teads'], [/amazon-adsystem/i, 'Amazon Ads'], [/sape\.ru|luxupadv|adtelligent/i, 'інша мережа'],
  [/hotjar/i, 'Hotjar'], [/facebook\.net\/.*fbevents|connect\.facebook\.net/i, 'Facebook Pixel'],
  [/googletagmanager/i, 'Tag Manager'], [/google-analytics|gtag\/js/i, 'Google Analytics'],
];
const ADVERTS = new Set(['Google Ads', 'Admixer', 'Criteo', 'Taboola', 'Outbrain', 'MGID', 'AdRiver', 'Yandex Ads',
  'PubMatic', 'Magnite', 'OpenX', 'AppNexus', 'SmartAdServer', 'Adform', 'Teads', 'Amazon Ads', 'інша мережа']);

async function fetchText(url) {
  const res = await fetch(url, { headers: { 'user-agent': UA }, redirect: 'follow', signal: AbortSignal.timeout(25000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const head = buf.subarray(0, 200).toString('latin1');
  const enc = (res.headers.get('content-type')?.match(/charset=([\w-]+)/i)?.[1] || head.match(/encoding=["']([\w-]+)["']/i)?.[1] || 'utf-8').toLowerCase();
  try { return { text: new TextDecoder(enc).decode(buf), bytes: buf.length }; }
  catch { return { text: buf.toString('utf8'), bytes: buf.length }; }
}

function networksIn(html) {
  const found = new Set();
  for (const [re, name] of NETWORKS) if (re.test(html)) found.add(name);
  return [...found];
}

async function checkSource(s) {
  try {
    const feed = await fetchText(s.feed);
    const items = parseFeed(feed.text).slice(0, 2);
    if (!items.length) return { ...s, error: 'у стрічці немає записів' };
    const pages = [];
    for (const it of items) {
      try { pages.push(await fetchText(it.link)); } catch (e) { pages.push({ error: String(e.message).slice(0, 40) }); }
    }
    const ok = pages.filter((p) => p.text);
    if (!ok.length) return { ...s, error: 'сторінки не відкриваються: ' + pages[0]?.error };
    const nets = [...new Set(ok.flatMap((p) => networksIn(p.text)))];
    const ads = nets.filter((n) => ADVERTS.has(n));
    const kb = Math.round(ok.reduce((a, p) => a + p.bytes, 0) / ok.length / 1024);
    const iframes = Math.round(ok.reduce((a, p) => a + (p.text.match(/<iframe/gi)?.length ?? 0), 0) / ok.length);
    return { ...s, ads, nets, kb, iframes, score: ads.length * 2 + (nets.length - ads.length) };
  } catch (e) {
    return { ...s, error: String(e.message).slice(0, 60) };
  }
}

const wanted = process.argv.slice(2);
const all = JSON.parse(await readFile(resolve(ROOT, 'sources.json'), 'utf8')).sources
  .filter((s) => s.enabled !== false && (!wanted.length || wanted.includes(s.id)));
const res = [];
for (let i = 0; i < all.length; i += 6) res.push(...await Promise.all(all.slice(i, i + 6).map(checkSource)));
res.sort((a, b) => (b.score ?? -1) - (a.score ?? -1));
console.log('рекл. | труб. | HTML | iframe | джерело — мережі');
for (const r of res) {
  if (r.error) { console.log(`   ?  |       |      |        | ${r.name} (${r.id}) — ${r.error}`); continue; }
  console.log(`  ${String(r.ads.length).padStart(2)}  |  ${String(r.nets.length - r.ads.length).padStart(2)}   | ${String(r.kb).padStart(4)}К |   ${String(r.iframes).padStart(2)}   | ${r.name} (${r.id}) — ${r.ads.join(', ') || 'реклами не видно'}`);
}
const heavy = res.filter((r) => (r.ads?.length ?? 0) >= 4);
console.log(`\nПеревірено ${res.length}. Важких (4+ рекламні мережі): ${heavy.length}${heavy.length ? ' — ' + heavy.map((r) => r.id).join(', ') : ''}.`);
