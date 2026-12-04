// Тести конвеєра. Запуск: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cleanText, safeUrl, parseFeed, normalizeItems, stems, similarity, isClickbait, isTech, clusterItems, buildStory } from '../pipeline/lib.mjs';
import { parseReply, parseEntries, pickProvider, translateItems, plausible } from '../pipeline/translate.mjs';
import { build } from '../pipeline/build.mjs';
import { demoSources, demoFetch } from '../tools/demo_feeds.mjs';

const NOW = Date.parse('2026-11-20T12:00:00Z');

async function run(env = {}, fetchOpts = {}, dir) {
  dir ??= await mkdtemp(join(tmpdir(), 'syto-'));
  const sourcesPath = join(dir, 'sources.json');
  await writeFile(sourcesPath, JSON.stringify({ sources: demoSources }));
  const fetchImpl = demoFetch(NOW, fetchOpts);
  const logs = [];
  const r = await build({ sourcesPath, outPath: join(dir, 'out/news.json'), cachePath: join(dir, 'cache/tr.json'), classesPath: join(dir, 'cache/classes.json'), abbrPath: join(dir, 'cache/abbr.json'), storePath: join(dir, 'cache/items.json'), retryPauseMs: 0, env, fetchImpl, now: NOW, log: (l) => logs.push(l) });
  return { ...r, dir, fetchImpl, logs };
}
const byTitle = (data, part) => data.stories.find((s) => s.title.includes(part));

test('cleanText прибирає теги, скрипти й сутності', () => {
  assert.equal(cleanText('<p>А&amp;Б <b>тест</b></p><script>x()</script>'), 'А&Б тест');
  assert.equal(cleanText('&lt;script&gt;alert(1)&lt;/script&gt; ок'), 'ок');
  assert.ok(cleanText('слово '.repeat(100), 50).length <= 51);
});

test('safeUrl пропускає лише http/https', () => {
  assert.equal(safeUrl('javascript:alert(1)'), '');
  assert.equal(safeUrl('data:text/html,x'), '');
  assert.equal(safeUrl('не посилання'), '');
  assert.equal(safeUrl('https://example.org/a'), 'https://example.org/a');
});

test('велика стрічка з тисячами сутностей розбирається (збій NV і The Guardian 20.11)', () => {
  const item = (i) => `<item><title>Новина ${i} &amp; ще &#8217;щось&#8217; &quot;тут&quot;</title><link>https://e.org/a?x=1&amp;y=${i}</link><description>&lt;p&gt;Опис &amp;amp; текст&lt;/p&gt;</description><pubDate>${new Date(NOW - 3600e3).toUTCString()}</pubDate></item>`;
  const xml = `<?xml version="1.0"?><rss><channel>${Array.from({ length: 600 }, (_, i) => item(i)).join('')}</channel></rss>`;
  const raw = parseFeed(xml);
  assert.equal(raw.length, 600);
  const { items } = normalizeItems(raw, { id: 'x', lang: 'uk' }, NOW);
  assert.equal(items[0].title.replace(/\d+/, 'N'), 'Новина N & ще ’щось’ "тут"');
  assert.match(items[0].url, /^https:\/\/e\.org\/a\?x=1&y=\d+$/);
  assert.equal(items[0].summary, 'Опис & текст');
});

test('parseFeed кидає помилку на не-стрічці', () => {
  assert.throws(() => parseFeed('<html><body>404</body></html>'));
});

test('normalizeItems відкидає записи без дати, старі та з майбутнього', () => {
  const src = { id: 'x', lang: 'uk' };
  const raw = [
    { title: 'Нормальний заголовок новини', link: 'https://e.org/1', date: new Date(NOW - 3600e3).toUTCString() },
    { title: 'Без дати заголовок новини', link: 'https://e.org/2', date: '' },
    { title: 'Із майбутнього заголовок', link: 'https://e.org/3', date: new Date(NOW + 5 * 3600e3).toUTCString() },
    { title: 'Старий заголовок новини', link: 'https://e.org/4', date: new Date(NOW - 80 * 3600e3).toUTCString() },
  ];
  const { items, dropped } = normalizeItems(raw, src, NOW);
  assert.equal(items.length, 1);
  assert.equal(dropped, 3);
});

test('схожість: та сама подія іншими словами схожа, різні події — ні', () => {
  const a = stems('У місті Н відкрили відбудований міст через річку');
  const b = stems('Відбудований міст через річку відкрили у місті Н');
  const c = stems('Школи області переходять на новий розклад дзвінків');
  assert.ok(similarity(a, b) >= 0.5);
  assert.ok(similarity(a, c) < 0.2);
});

test('крикливі заголовки розпізнаються, звичайні — ні', () => {
  assert.ok(isClickbait('ШОК!!! Ви не повірите, що сталося'));
  assert.ok(isClickbait('ТЕРМІНОВА НОВИНА ПРО ДУЖЕ ВАЖЛИВУ ПОДІЮ'));
  assert.ok(!isClickbait('Уряд ухвалив бюджет на наступний рік'));
  assert.ok(!isClickbait('НАТО та ЄС погодили новий пакет допомоги'));
});

test('розпізнавання теми технологій', () => {
  assert.ok(isTech('Нова модель ШІ пише код'));
  assert.ok(isTech('OpenAI releases new model'));
  assert.ok(!isTech('Шість областей без світла'));
  assert.ok(!isTech('Робота транспорту відновлена, роботи тривають'));
  assert.ok(!isTech('ШІСТЬ людей врятовано'));
  assert.ok(!isTech('Ukraine air defence intercepts drones'));
});

test('одне джерело не підтверджує саме себе', () => {
  const mk = (id, src, title) => ({ id, src, title, cmp: title, ts: NOW });
  const g = clusterItems([mk('1', 'a', 'Відкрили міст через річку у місті'), mk('2', 'a', 'Відкрили міст через річку у місті Н')]);
  assert.equal(g.length, 2);
});

test('parseReply перевіряє довжину відповіді перекладача', () => {
  assert.deepEqual(parseReply('Ось: ["а","б"]', 2), ['а', 'б']);
  assert.throws(() => parseReply('["а"]', 2));
  assert.throws(() => parseReply('вибачте', 1));
});

test('parseEntries: змішаний масив рядків і об’єктів із термінами', () => {
  const reply = 'Ось: ' + JSON.stringify([
    'Звичайний переклад',
    { t: 'Хакери використали «вразливість нульового дня»', g: [{ w: 'вразливість нульового дня', e: 'Вразливість нульового дня — помилка, про яку розробник ще не знає.' }] },
    { t: 'Переклад без термінів у вигляді об’єкта' },
  ]);
  const out = parseEntries(reply, 3);
  assert.deepEqual(out[0], { t: 'Звичайний переклад' });
  assert.equal(out[1].g.length, 1);
  assert.equal(out[1].g[0].w, 'вразливість нульового дня');
  assert.deepEqual(out[2], { t: 'Переклад без термінів у вигляді об’єкта' });
  assert.deepEqual(parseReply(reply, 3), ['Звичайний переклад', 'Хакери використали «вразливість нульового дня»', 'Переклад без термінів у вигляді об’єкта']);
});

test('parseEntries: термін, якого немає в перекладі, відкидається, переклад лишається', () => {
  const out = parseEntries(JSON.stringify([{ t: 'Уряд ухвалив бюджет', g: [
    { w: 'канарки', e: 'Чого немає в тексті.' },
    { w: '«бюджет»', e: 'Бюджет — план доходів і витрат.' },  // лапки навколо терміна знімаються
  ] }]), 1);
  assert.equal(out[0].t, 'Уряд ухвалив бюджет');
  assert.deepEqual(out[0].g.map((x) => x.w), ['бюджет']);
});

test('parseEntries: зіпсоване g не валить пакет, зайві й задовгі терміни обрізаються', () => {
  const t = 'Текст із термінами альфа, бета і гамма';
  const out = parseEntries(JSON.stringify([
    { t: 'Перший', g: 'не масив' },
    { t: 'Другий', g: [null, 5, { w: 7, e: 'x' }, { w: 'Другий' }] },
    { t, g: [{ w: 'альфа', e: 'А'.repeat(500) }, { w: 'бета', e: 'Б.' }, { w: 'гамма', e: 'В.' }] },
    { t: 'Четвертий текст', g: [{ w: 'Четвертий ' + 'дуже '.repeat(20), e: 'задовгий термін' }] },
  ]), 4);
  assert.deepEqual(out[0], { t: 'Перший' });
  assert.deepEqual(out[1], { t: 'Другий' });
  assert.equal(out[2].g.length, 2, 'не більше 2 термінів');
  assert.ok(out[2].g[0].e.length <= 161, 'задовге пояснення обрізане');
  assert.deepEqual(out[3], { t: 'Четвертий текст' });
  // а от зіпсований сам переклад — це помилка пакета (далі він ділиться навпіл)
  assert.throws(() => parseEntries(JSON.stringify([{ g: [] }]), 1));
});

test('кеш без поля g (старі записи) працює як раніше', async () => {
  const items = [{ lang: 'en', title: 'Old cached title' }];
  const { createHash } = await import('node:crypto');
  const k = createHash('sha1').update('Old cached title').digest('hex').slice(0, 16);
  const cache = { [k]: { t: 'Старий переклад', ts: NOW } };
  const st = await translateItems(items, cache, { provider: null, now: NOW });
  assert.equal(items[0].titleUk, 'Старий переклад');
  assert.equal(items[0].titleGloss, undefined);
  assert.equal(st.fromCache, 1);
});

test('ЗБІРКА: терміни доходять до картки в news.json і беруться з кешу без платних викликів', async () => {
  const first = await run({ ANTHROPIC_API_KEY: 'test' });
  const saved = JSON.parse(await readFile(join(first.dir, 'out/news.json'), 'utf8'));
  const s = byTitle(saved, 'секретів-приманок');
  assert.ok(s, 'демо-новина з терміном є');
  assert.deepEqual(s.gloss.title.map((x) => x.w), ['секретів-приманок']);
  assert.match(s.gloss.title[0].e, /^Секрети-приманки — /);
  assert.deepEqual(s.gloss.summary.map((x) => x.w), ['атаку на ланцюг постачання']);
  assert.ok(s.title.includes(s.gloss.title[0].w) && s.summary.includes(s.gloss.summary[0].w));
  assert.equal(saved.stories.filter((x) => x.gloss).length, 2, 'поле gloss лише там, де є терміни (демо-новина з термінами ШІ + новина зі скороченням NYT)');
  const cache = JSON.parse(await readFile(join(first.dir, 'cache/tr.json'), 'utf8'));
  assert.equal(Object.values(cache).filter((x) => x.g).length, 2, 'g у кеші лише для двох текстів із термінами');
  const second = await run({ ANTHROPIC_API_KEY: 'test' }, {}, first.dir);
  assert.equal(second.fetchImpl.calls.translate, 0);
  assert.deepEqual(byTitle(second.data, 'секретів-приманок').gloss, s.gloss);
});

test('pickProvider: без ключа — null', () => {
  assert.equal(pickProvider({}), null);
  assert.equal(pickProvider({ GEMINI_API_KEY: 'k' }).name, 'gemini');
  assert.equal(pickProvider({ ANTHROPIC_API_KEY: 'k' }).name, 'anthropic');
});

test('ЗБІРКА без перекладу: статуси, безпека, стан стрічок', async () => {
  const { data, written } = await run();
  assert.ok(written);
  const bridge = byTitle(data, 'міст через річку');
  assert.equal(bridge.status, 'confirmed');
  assert.equal(bridge.confirmations, 3, 'три незалежні українські джерела');
  assert.equal(byTitle(data, 'розклад дзвінків').status, 'single');
  const st = byTitle(data, 'ЦНАП');
  assert.equal(st.status, 'state', 'державне джерело не дає підтвердження');
  assert.ok(st.title.includes('держагентство'), 'windows-1251 прочитано без кракозябр');
  assert.ok(byTitle(data, 'ШОК').clickbait);
  // крикливий заголовок має бути нижче у вкладці, ніж підтверджена новина
  assert.ok(data.tabs.ukraine.indexOf(bridge.id) < data.tabs.ukraine.indexOf(byTitle(data, 'ШОК').id));
  assert.ok(!byTitle(data, 'стара новина'), 'старе відкинуто');
  assert.ok(!byTitle(data, 'небезпечним посиланням'), 'javascript:-посилання відкинуто');
  const all = JSON.stringify(data);
  assert.ok(!/<script|onerror=|javascript:/i.test(all), 'у даних немає HTML/скриптів');
  for (const s of data.stories) for (const x of s.sources) assert.match(x.url, /^https?:\/\//);
  // стан стрічок
  const h = Object.fromEntries(data.health.map((x) => [x.id, x]));
  assert.equal(h['d-broken'].ok && h['d-broken'].items, 0, 'обірвана стрічка не дала записів');
  assert.equal(h['d-down'].ok, false);
  assert.match(h['d-down'].error, /500/);
  assert.equal(data.tabs.fakes.length, 2);
  assert.ok(data.stories.filter((s) => s.status === 'factcheck').every((s) => !data.tabs.ukraine.includes(s.id)));
  // без перекладу англомовні заголовки лишаються оригіналом, але групуються між собою
  const cable = byTitle(data, 'undersea cable');
  assert.equal(cable.status, 'confirmed');
  assert.equal(cable.translated, false);
  assert.ok(data.tabs.tech.includes(byTitle(data, 'модель ШІ').id));
});

for (const [name, env] of [['Gemini', { GEMINI_API_KEY: 'test' }], ['Anthropic', { ANTHROPIC_API_KEY: 'test' }]]) {
  test(`ЗБІРКА з перекладом (${name}): міжмовне підтвердження і кеш`, async () => {
    const first = await run(env);
    const d = first.data;
    const bridge = byTitle(d, 'міст через річку');
    assert.equal(bridge.confirmations, 4, 'російськомовне джерело у вигнанні приєдналося після перекладу');
    assert.ok(bridge.sources.some((s) => s.lang === 'ru'));
    assert.ok(d.tabs.ukraine.includes(bridge.id) && !d.tabs.world.includes(bridge.id), 'внутрішня новина — лише в «Україні», навіть якщо її підхопило іноземне видання');
    const cable = byTitle(d, 'підводн');
    assert.ok(cable.translated && cable.status === 'confirmed');
    assert.equal(cable.summary, 'Демо-опис: кабель подвоює пропускну здатність інтернету.', 'короткий опис теж перекладено');
    assert.ok(cable.sources.every((s) => /undersea/.test(s.title)), 'оригінальні заголовки збережені');
    const ai = byTitle(d, 'модель ШІ');
    assert.equal(ai.confirmations, 2, 'англомовна й українська техноновина зійшлися');
    assert.equal(byTitle(d, 'рекордні').status, 'state');
    assert.equal(d.stats.translation.translated, 14, '9 старих текстів + опис мосту (рос.) + заголовок і опис демо-новини з термінами + заголовок і опис спортивної стрічки');
    // другий запуск: усе з кешу, платних викликів немає
    const second = await run(env, {}, first.dir);
    assert.equal(second.fetchImpl.calls.translate, 0);
    assert.equal(second.data.stats.translation.fromCache, 14);
    assert.equal(byTitle(second.data, 'міст через річку').confirmations, 4);
  });
}

test('ЗБІРКА: пауза перекладу (TRANSLATE_MAX_NEW=0) не робить платних викликів', async () => {
  const r = await run({ ANTHROPIC_API_KEY: 'test', TRANSLATE_MAX_NEW: '0', CLASSIFY_MAX_NEW: '0' });
  assert.equal(r.fetchImpl.calls.translate, 0);
  assert.equal(r.fetchImpl.calls.classify, 0);
  assert.equal(r.data.stats.translation.translated, 0);
  assert.ok(r.written);
});

test('ЗБІРКА: збій перекладача не валить збірку', async () => {
  const { data, written } = await run({ ANTHROPIC_API_KEY: 'test' }, { translatorFails: true });
  assert.ok(written);
  assert.equal(data.stats.translation.failed, 14);
  assert.ok(byTitle(data, 'undersea cable'));
});

test('ЗБІРКА: якщо впали майже всі стрічки — старий файл не затирається', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'syto-'));
  const sourcesPath = join(dir, 'sources.json');
  await writeFile(sourcesPath, JSON.stringify({ sources: demoSources }));
  const outPath = join(dir, 'news.json');
  await writeFile(outPath, '{"keep":true}');
  const r = await build({ sourcesPath, outPath, cachePath: join(dir, 'c.json'), classesPath: join(dir, 'cl.json'), abbrPath: join(dir, 'ab.json'), storePath: join(dir, 'i.json'), retryPauseMs: 0, env: {}, fetchImpl: async () => { throw new Error('мережі немає'); }, now: NOW, log: () => {} });
  assert.equal(r.written, false);
  assert.equal(await readFile(outPath, 'utf8'), '{"keep":true}');
});

test('ЗБІРКА: якщо стрічка цього разу відмовила (403), її новини лишаються зі сховища', async () => {
  const first = await run();
  const before = byTitle(first.data, 'міст через річку');
  assert.equal(before.confirmations, 3);
  const second = await run({}, { failFeeds: ['https://demo.invalid/a.rss'] }, first.dir);
  const h = Object.fromEntries(second.data.health.map((x) => [x.id, x]));
  assert.equal(h['d-a'].ok, false, 'стрічку чесно показано як таку, що не відповіла');
  const after = byTitle(second.data, 'міст через річку');
  assert.equal(after.confirmations, 3, 'підтвердження не зникло');
  assert.ok(after.sources.some((x) => x.id === 'd-a'));
  assert.ok(byTitle(second.data, 'маршрут приміської електрички'), 'новина лише з цієї стрічки теж лишилась');
});

// ---------- безпека (аудит 21.11) ----------
test('БЕЗПЕКА: ворожий величезний запис не зупиняє конвеєр (лінійний час очищення)', () => {
  for (const evil of ['<script'.repeat(40000), '<'.repeat(200000), '<style'.repeat(40000), '&lt;'.repeat(50000)]) {
    const t0 = Date.now();
    cleanText(evil, 220);
    assert.ok(Date.now() - t0 < 500, `очищення тривало ${Date.now() - t0} мс`);
  }
  const xml = `<?xml version="1.0"?><rss><channel><item><title>${'&lt;'.repeat(40000)}</title><link>https://e.org/1</link><pubDate>${new Date(NOW - 3600e3).toUTCString()}</pubDate></item></channel></rss>`;
  const t0 = Date.now();
  normalizeItems(parseFeed(xml), { id: 'x', lang: 'uk' }, NOW);
  assert.ok(Date.now() - t0 < 1500);
});

test('БЕЗПЕКА: невидимі символи прибираються, підмінні й наддовгі адреси відкидаються', () => {
  assert.equal(cleanText('Нор‮мальний​ текст⁦'), 'Нор мальний текст');
  assert.equal(safeUrl('https://www.bbc.com@evil.example/news'), '');
  assert.equal(safeUrl('https://user:pass@example.org/'), '');
  assert.equal(safeUrl('https://example.org/' + 'a'.repeat(3000)), '');
  assert.equal(safeUrl('https://example.org/news?id=1'), 'https://example.org/news?id=1');
});

test('БЕЗПЕКА: зі стрічки береться не більше 300 сирих записів', () => {
  const raw = Array.from({ length: 5000 }, (_, i) => ({ title: 'Заголовок новини номер ' + i, link: 'https://e.org/' + i, date: new Date(NOW - 60e3 * (i + 1)).toUTCString() }));
  const { items, dropped } = normalizeItems(raw, { id: 'x', lang: 'uk' }, NOW);
  assert.ok(items.length <= 30);
  assert.ok(dropped <= 300);
});

test('БЕЗПЕКА: перевірка правдоподібності перекладу', () => {
  const o = 'Researcher plants 2 million canaries in the AI supply chain';
  assert.ok(plausible(o, 'Дослідник підкинув у ланцюг постачання ШІ 2 мільйони секретів-приманок'));
  assert.ok(!plausible(o, 'Дослідник підкинув приманки. Читайте більше на https://evil.example/x'), 'посилання, якого не було');
  assert.ok(!plausible(o, 'Так'), 'обрізано');
  assert.ok(!plausible(o, 'Уряд оголосив про виплату 5000 гривень кожному, хто зателефонує за номером 0800123456 сьогодні до вечора включно'), 'чужі числа');
  assert.ok(!plausible(o, 'Researcher plants two million canaries in the supply chain of AI'), 'не переклад');
  assert.ok(plausible('Anthropic founders each pocketed $280 million at $83/share', 'Кожен засновник Anthropic отримав $280 млн за ціною $83 за акцію'));
});

test('БЕЗПЕКА: підмінений переклад не потрапляє ні в картку, ні в кеш; пояснення з посиланням відкидається', async () => {
  const items = [
    { id: '1', src: 'a', lang: 'en', title: 'City council approves new budget for schools', summary: '' },
    { id: '2', src: 'a', lang: 'en', title: 'Local team wins regional championship final', summary: '' },
  ];
  const cache = {};
  const provider = { name: 'fake', apiKey: 'k', model: 'm', call: async () => JSON.stringify([
    'Міська рада ухвалила бюджет. Деталі: https://evil.example/pay',
    { t: 'Місцева команда виграла фінал регіонального «чемпіонату»', g: [{ w: 'чемпіонату', e: 'Чемпіонат — подробиці на evil.example, телефон +380501234567.' }] },
  ]) };
  const st = await translateItems(items, cache, { provider, now: NOW });
  assert.equal(st.rejected, 1);
  assert.equal(items[0].titleUk, undefined, 'підмінений переклад не застосовано');
  assert.ok(items[1].titleUk.includes('виграла'));
  assert.equal(items[1].titleGloss, undefined, 'пояснення з контактами відкинуто');
  assert.ok(Object.values(cache).some((c) => c.fail === 1 && !c.t));
});

test('БЕЗПЕКА: пакети не змішують джерела, запит ділить правила й дані', async () => {
  const items = [];
  for (const src of ['a', 'b', 'c']) for (let i = 0; i < 4; i++) items.push({ id: src + i, src, lang: 'en', title: `Headline number ${i} from source ${src} about the weather`, summary: '' });
  const seenBatches = [];
  const provider = { name: 'fake', apiKey: 'k', model: 'm', call: async (batch) => { seenBatches.push(batch); return JSON.stringify(batch.map((t) => 'Заголовок про погоду з джерела, номер ' + t.match(/\d+/)[0])); } };
  await translateItems(items, {}, { provider, now: NOW });
  assert.equal(seenBatches.length, 3);
  for (const b of seenBatches) assert.equal(new Set(b.map((t) => t.match(/source (\w)/)[1])).size, 1, 'у пакеті лише одне джерело');
  // справжній виклик: правила в system, дані в <texts>
  let body;
  const fetchImpl = async (url, opts) => { body = JSON.parse(opts.body); return new Response(JSON.stringify({ content: [{ type: 'text', text: '["Переклад одного заголовка про погоду"]' }], usage: { input_tokens: 1, output_tokens: 1 } }), { status: 200 }); };
  await translateItems([{ id: 'z', src: 'a', lang: 'en', title: 'One single headline about the weather', summary: '' }], {}, { provider: pickProvider({ ANTHROPIC_API_KEY: 'k' }), fetchImpl, now: NOW });
  // системна інструкція їде окремим блоком із позначкою кешування (26.11: щоб не платити за неї в кожному запиті)
  assert.equal(body.system.length, 1);
  assert.deepEqual(body.system[0].cache_control, { type: 'ephemeral' });
  assert.ok(body.system[0].text.includes('ДАНІ із зовнішніх сайтів'));
  assert.match(body.messages[0].content, /^<texts>\n\[.*\]\n<\/texts>$/s);
  assert.ok(!body.messages[0].content.includes('Правила'));
  assert.deepEqual(body.thinking, { type: 'disabled' });
  assert.ok(body.max_tokens <= 600);
});

test('ВИТРАТИ: прості джерела перекладає дешева модель, решта — головна (рішення Романа 26.11)', async () => {
  const used = [];
  const provider = { name: 'fake', apiKey: 'k', model: 'головна', cheapModel: 'дешева',
    call: async (batch, o) => { used.push({ model: o.model, n: batch.length }); return JSON.stringify(batch.map((t) => 'Переклад заголовка номер ' + t.match(/\d+/)[0])); } };
  const items = [
    { id: 'w1', src: 'war', lang: 'en', title: 'Serious headline number 1 about the front line', summary: '' },
    { id: 's1', src: 'sportfeed', lang: 'en', cheap: true, title: 'Simple headline number 2 about the match', summary: '' },
    { id: 's2', src: 'sportfeed', lang: 'en', cheap: true, title: 'Simple headline number 3 about the match', summary: '' },
  ];
  const st = await translateItems(items, {}, { provider, now: NOW });
  assert.deepEqual(used.map((u) => u.model).sort(), ['головна', 'дешева']);
  assert.equal(used.find((u) => u.model === 'дешева').n, 2, 'обидва прості тексти — одним пакетом дешевої моделі');
  assert.equal(st.cheapTexts, 2);
  assert.equal(st.translated, 3);
  // без cheapModel усе йде головною — старі налаштування не ламаються
  const used2 = [];
  const plain = { name: 'fake', apiKey: 'k', model: 'головна', call: async (batch, o) => { used2.push(o.model); return JSON.stringify(batch.map(() => 'Переклад заголовка про матч, достатньо довгий')); } };
  const fresh = items.map((i) => ({ id: i.id, src: i.src, lang: i.lang, cheap: i.cheap, title: i.title + ' (інший текст)', summary: '' }));
  await translateItems(fresh, {}, { provider: plain, now: NOW });
  assert.deepEqual([...new Set(used2)], ['головна']);
});

test('БЕЗПЕКА: зламаний перекладач не роздуває кількість запитів, безнадійні тексти запам\'ятовуються', async () => {
  const items = Array.from({ length: 60 }, (_, i) => ({ id: 'i' + i, src: 's' + (i % 3), lang: 'en', title: `Unique headline number ${i} about something`, summary: '' }));
  let calls = 0;
  const provider = { name: 'fake', apiKey: 'k', model: 'm', call: async () => { calls++; return 'вибачте, не можу'; } };
  const cache = {};
  const st = await translateItems(items, cache, { provider, now: NOW });
  const batches = 6; // 3 джерела × 20 текстів / 15
  assert.ok(calls <= batches * 2 + 10, `запитів ${calls}`);
  assert.equal(st.translated, 0);
  // другий і третій запуск: тексти з двома невдачами більше не надсилаються
  await translateItems(items.map((x) => ({ ...x })), cache, { provider, now: NOW + 1 });
  const failedTwice = Object.values(cache).filter((c) => c.fail >= 2).length;
  calls = 0;
  const st3 = await translateItems(items.map((x) => ({ ...x })), cache, { provider, now: NOW + 2 });
  assert.ok(failedTwice > 0);
  assert.ok(st3.failed + st3.translated <= 60 - failedTwice);
});

test('БЕЗПЕКА: зіпсований кеш перекладів не валить збірку', async () => {
  const items = [{ id: '1', src: 'a', lang: 'en', title: 'Some headline about the economy today', summary: '' }];
  const cache = { x1: { t: 123, g: [1], ts: NOW }, x2: null, x3: 'рядок', x4: { ts: 'не число' } };
  const st = await translateItems(items, cache, { provider: null, now: NOW });
  assert.equal(st.fromCache, 0);
  assert.equal(items[0].titleUk, undefined);
});

test('видання однієї редакційної групи не підтверджують одне одного', () => {
  const srcMap = new Map([
    ['pravda', { id: 'pravda', name: 'УП', type: 'independent', trust: 3, cat: 'ukraine', group: 'up' }],
    ['euro', { id: 'euro', name: 'ЄП', type: 'independent', trust: 3, cat: 'ukraine', group: 'up' }],
    ['nv', { id: 'nv', name: 'NV', type: 'independent', trust: 3, cat: 'ukraine' }],
  ]);
  const m = (id, src) => ({ id, src, title: 'Подія', lang: 'uk', url: 'https://e.org/' + id, ts: NOW, summary: '' });
  const two = buildStory([m('1', 'pravda'), m('2', 'euro')], srcMap, NOW);
  assert.equal(two.status, 'single', 'УП + ЄП — одне джерело');
  assert.equal(two.confirmations, 1);
  const three = buildStory([m('1', 'pravda'), m('2', 'euro'), m('3', 'nv')], srcMap, NOW);
  assert.equal(three.status, 'confirmed');
  assert.equal(three.confirmations, 2);
});

test('спростування живуть тиждень, звичайні новини — 48 год', () => {
  const raw = [{ title: 'Спростування старого фейку про школи', link: 'https://e.org/f', date: new Date(NOW - 100 * 3600e3).toUTCString() }];
  assert.equal(normalizeItems(raw, { id: 'fc', lang: 'uk', cat: 'fakes' }, NOW).items.length, 1);
  assert.equal(normalizeItems(raw, { id: 'n', lang: 'uk', cat: 'ukraine' }, NOW).items.length, 0);
});

test('справжній sources.json коректний', async () => {
  const { sources } = JSON.parse(await readFile(new URL('../sources.json', import.meta.url), 'utf8'));
  const ids = new Set();
  for (const s of sources) {
    assert.ok(!ids.has(s.id), `дубль id ${s.id}`); ids.add(s.id);
    assert.match(s.feed, /^https?:\/\//);
    assert.ok(['independent', 'public', 'state', 'exile', 'factcheck', 'video'].includes(s.type));
    assert.ok(['ukraine', 'world', 'tech', 'fakes'].includes(s.cat));
    assert.ok(['uk', 'en', 'ru'].includes(s.lang));
    assert.ok(s.trust >= 1 && s.trust <= 3);
    if (s.group !== undefined) assert.match(s.group, /^[a-z0-9-]+$/);
  }
});

test('cleanText прибирає рекламні вставки видань', () => {
  const raw = 'Former officer pleaded not guilty Get our breaking news email , free app or daily news podcast Beau knew he had murdered';
  assert.equal(cleanText(raw), 'Former officer pleaded not guilty Beau knew he had murdered');
});

test('Sonnet 5.5: замість «disabled» надсилається between_tools (без міркувань)', async () => {
  let body;
  const fetchImpl = async (url, opts) => { body = JSON.parse(opts.body); return new Response(JSON.stringify({ content: [{ type: 'text', text: '["Переклад одного заголовка про погоду"]' }], usage: { input_tokens: 1, output_tokens: 1 } }), { status: 200 }); };
  const provider = pickProvider({ ANTHROPIC_API_KEY: 'k', TRANSLATE_MODEL: 'claude-sonnet-5-5' });
  await translateItems([{ id: 'z', src: 'a', lang: 'en', title: 'One single headline about the weather', summary: '' }], {}, { provider, fetchImpl, now: NOW });
  assert.equal(body.model, 'claude-sonnet-5-5');
  assert.deepEqual(body.thinking, { type: 'between_tools' });
  assert.ok(body.max_tokens <= 600);
});

// Розділи «Україна» / «Світ» — за змістом новини (правило Романа 23.11.2026). Заголовки — справжні, зі стрічки Syto 23.11.
test('topicOf: «Україна» — про Україну, «Світ» — решта світу', async () => {
  const { topicOf } = await import('../pipeline/lib.mjs');
  const UA = { cat: 'ukraine' }, WD = { cat: 'world' };
  const t = (title, lang = 'uk', source = UA, summary = '') => topicOf([{ title, lang, source, summary }]);
  const ukraine = [
    'Мерц назвав помилкою рішення НАТО 2008 року не приймати Україну до Альянсу',
    'У Києві серед постраждалих через атаку РФ є громадянин США – влада',
    'На Гуляйпільському напрямку тривають бої за Верхню Терсу – 7 корпус ДШВ',
    'ТСК проголосувала за примусовий привід Федорова на засідання 7 грудня',
    'На Житомирщині РФ атакувала дронами дитячий садок та залізницю',
    'Ткаченко: кількість загиблих через удар РФ по Димеру зросла до трьох',
    'ВАКС оголосив вирок у справі депутата Лабазюка. Він заявив про намір його оскаржити',
    'Українська команда стала чемпіоном світу з Brawl Stars і виграла 450 тисяч доларів',
    'Сили Оборони відкинули росіян біля Устинівки на Харківщині – DeepState',
    'СБУ про "зустріч Дуки під СІЗО": "Альфа" була при виконанні, решті вказівок не давали',
    'Демо: в області запрацював новий маршрут приміської електрички',
  ];
  const world = [
    'Таджикистан заявив, що вийшов з Міжнародного кримінального суду в день візиту Путіна',
    'ЗМІ: Росія готується розмістити ядерну зброю у космосі',
    'Італійський ювелір і бізнесмен Паоло Булгарі помер у віці 89 років',
    'Збій у Delta Air Lines спричинив масові затримки рейсів у США',
    'ЗМІ: Кіпр вислав двох російських дипломатів за підозрою у шпигунстві',
    'Рекордна більшість з 1992-го: демократи отримають щонайменше 258 місць у Палаті представників',
    'Дженсен Хуанг повертається на посаду президента NVIDIA',
    'У Канаді посміялися з Трампа. На вечерю парламентської пресгалереї запросили коміка',
    'Ціни на газ у Європі різко зросли через прогноз різкого похолодання',
  ];
  for (const x of ukraine) assert.equal(t(x), 'ukraine', x);
  for (const x of world) assert.equal(t(x), 'world', x);
  // іноземне видання про Україну — у «Україні»; іноземне без ознак України — у «Світі»
  assert.equal(t('Zelensky says Ukraine sank a Russian warship off Libya', 'en', WD), 'ukraine');
  assert.equal(t('Murmansk governor detained', 'en', WD), 'world');
  assert.equal(t('Затримано губернатора Мурманської області Андрія Чибіса', 'ru', WD), 'world');
  // звичайні слова не плутаються з назвами
  assert.equal(t('Кримінальна справа щодо банкіра у Франції', 'uk', WD), 'world');
  assert.equal(t('Ціна газу для населення не зміниться до весни'), 'ukraine');
  // правила 23.11 (після скріна Романа): Тайсон Ф'юрі — не про Україну, хоч в описі Кличко і новину дало BBC Україна
  const fury = [
    { title: '"Чув голоси". Боксер Тайсон Ф\'юрі розповів, що йому діагностували шизофренію', lang: 'uk', source: UA,
      summary: 'Тайсон Ф\'юрі розповів, що йому діагностували шизофренію невдовзі після перемоги над Володимиром Кличком у 2015 році.' },
    { title: 'Тайсон Фьюри рассказал, что слышал голоса', lang: 'ru', source: WD, summary: '' },
  ];
  assert.equal(topicOf(fury), 'world');
  // Україна лише в описі: якщо заголовок про іншу країну — «Світ», якщо ні — «Україна»
  assert.equal(t('Фінляндія викликала посла Росії через порушення повітряного простору', 'uk', UA, 'Минулого тижня дрони атакували Україну.'), 'world');
  assert.equal(t('Відкрили новий міст після ремонту', 'en', WD, 'The bridge near Kyiv was destroyed in 2022.'), 'ukraine');
  // внутрішня новина, яку дали лише українськомовні редакції (DW українською — теж), — «Україна»
  assert.equal(topicOf([{ title: 'Ексвіцепрем\'єру Чернишову оголосили нову підозру', lang: 'uk', source: WD }, { title: 'Чернишову повідомили про нову підозру', lang: 'uk', source: UA }]), 'ukraine');
});

test('PROMO: прибирає й політичну розсилку Guardian', async () => {
  const { cleanText } = await import('../pipeline/lib.mjs');
  const r = cleanText('Nearly half say no. Get our daily political email , free app or daily news podcast A new poll shows');
  assert.ok(!/Get our|podcast/.test(r), r);
  assert.ok(/A new poll shows/.test(r));
});
test('fixMixed: латинські двійники виправляє, зіпсоване слово відкидає, слова з оригіналу не чіпає', async () => {
  const { fixMixed } = await import('../pipeline/translate.mjs');
  assert.deepEqual(fixMixed('x', 'у мерiях Ослo'), { t: 'у меріях Осло', bad: false });
  assert.equal(fixMixed('x', 'селище Дímер').bad, true);
  assert.equal(fixMixed('x', 'треба переклbasти').bad, true);
  assert.equal(fixMixed('iPhoneом', 'з iPhoneом').t, 'з iPhoneом');
  assert.deepEqual(fixMixed('x', 'Apple і Google'), { t: 'Apple і Google', bad: false });
});

// ---------- рубрики (підкатегорії), 25.11.2026 ----------
import { subOf, assemble, PER_SUB_LIMIT } from '../pipeline/lib.mjs';
import { subByRules, SUBS, TAB_SUBS } from '../pipeline/subs.mjs';
import { withStaticGloss, abbrOf, mergeAbbrCandidates, CANDIDATE_KEEP_DAYS } from '../pipeline/gloss.mjs';
import { parseClasses, classifyItems } from '../pipeline/translate.mjs';

test('РУБРИКИ: правила за словами розпізнають війну, політику, економіку, спорт, авто, сад', () => {
  assert.equal(subByRules('Росіяни вдарили ракетами по Харкову, є поранені'), 'war');
  assert.equal(subByRules('Верховна Рада ухвалила законопроєкт про бюджет'), 'politics');
  assert.equal(subByRules('Нацбанк підвищив облікову ставку, курс долара зріс'), 'economy');
  assert.equal(subByRules('«Шахтар» переміг «Динамо» у фіналі Кубка України'), 'sport');
  assert.equal(subByRules('Tesla cuts prices of its electric vehicles in Europe'), 'auto');
  assert.equal(subByRules('Коли садити часник під зиму: поради городникам'), 'garden');
  assert.equal(subByRules('У місті відкрили новий дитячий майданчик'), null);
  assert.equal(subByRules('Trump won the election by a wide margin'), 'politics', '«won» не робить політику спортом');
  assert.equal(subByRules('Мер Садовий відкрив нову школу'), null, 'прізвище Садовий — не сад');
  // війна перша: удар по ракетному заводу — війна, навіть якщо згадано уряд
  assert.equal(subByRules('Уряд повідомив про наслідки ракетного удару'), 'war');
});

test('РУБРИКИ: subOf — тематична стрічка > мітка ШІ > правила > техно > суспільство', () => {
  const src = (sub) => ({ id: 's', cat: 'ukraine', type: 'independent', trust: 3, ...(sub ? { sub } : {}) });
  assert.equal(subOf([{ title: 'Уряд ухвалив бюджет', source: src('sport') }]), 'sport', 'стрічка видання важливіша за слова');
  assert.equal(subOf([{ title: 'Уряд ухвалив бюджет', cls: 'economy', source: src() }]), 'economy', 'мітка ШІ важливіша за правила');
  assert.equal(subOf([{ title: 'x', cls: 'war', source: src() }, { title: 'x', cls: 'politics', source: src() }, { title: 'x', cls: 'politics', source: src() }]), 'politics', 'більшість голосів');
  assert.equal(subOf([{ title: 'Уряд ухвалив бюджет', source: src() }]), 'politics', 'правила');
  assert.equal(subOf([{ title: 'Demo lab unveils open AI model', source: src() }]), 'tech', 'технологічний заголовок');
  assert.equal(subOf([{ title: 'У місті відкрили дитячий майданчик', source: src() }]), 'society', 'решта — суспільство');
  assert.equal(subOf([{ title: 'Headline', titleUk: 'Збірна України вийшла у фінал чемпіонату', source: src() }]), 'sport', 'правила бачать і переклад');
  assert.equal(subOf([{ title: 'x', cls: 'nonsense', source: src() }]), 'society', 'невідома мітка ігнорується');
});

test('РУБРИКИ: parseEntries приймає поле c, невідомий код відкидає; parseClasses — лише коди', () => {
  const e = parseEntries('[{"t":"Переклад один","c":"war"},{"t":"Переклад два","c":"xyz"},"Переклад три"]', 3);
  assert.deepEqual(e.map((x) => x.c), ['war', undefined, undefined]);
  assert.deepEqual(parseClasses('Ось: ["war"," Sport ", "nope", 5]', 4), ['war', 'sport', null, null]);
  assert.throws(() => parseClasses('["war"]', 2));
});

test('РУБРИКИ: classifyItems — кеш, пакети з одного джерела, збій не валить, безнадійні запам’ятовуються', async () => {
  const items = [];
  for (const src of ['a', 'b']) for (let i = 0; i < 3; i++) items.push({ id: src + i, src, lang: 'uk', title: `Заголовок ${i} із джерела ${src}` });
  items.push({ id: 'done', src: 'a', lang: 'en', title: 'Already tagged', cls: 'auto' });
  const seen = [];
  const provider = { name: 'fake', classifyModel: 'm', apiKey: 'k', call: async (batch, opts) => { seen.push({ batch, system: opts.system }); return JSON.stringify(batch.map((t) => (t.includes('джерела a') ? 'war' : 'garbage'))); } };
  const cache = {};
  const st = await classifyItems(items, cache, { provider, now: NOW });
  assert.equal(seen.length, 2, 'два джерела — два пакети');
  assert.ok(seen.every((s) => s.system.includes('JSON-масив кодів')), 'власний системний промпт класифікатора');
  assert.equal(st.classified, 3); assert.equal(st.failed, 3);
  assert.ok(items.filter((i) => i.src === 'a' && i.lang === 'uk').every((i) => i.cls === 'war'));
  assert.ok(items.filter((i) => i.src === 'b').every((i) => !i.cls), 'невідомий код → без мітки');
  assert.equal(items.find((i) => i.id === 'done').cls, 'auto', 'вже помічене не чіпаємо');
  // другий прогін: усе з кешу, жодного виклику; безнадійні (2 провали) більше не питаємо
  const fresh = items.map((i) => (i.id === 'done' ? i : { ...i, cls: undefined }));
  const st2 = await classifyItems(fresh, cache, { provider, now: NOW });
  assert.equal(seen.length, 3, 'лише пакет джерела b (перший провал ще не безнадійний)');
  assert.equal(st2.fromCache, 3);
  const st3 = await classifyItems(items.map((i) => (i.id === 'done' ? i : { ...i, cls: undefined })), cache, { provider, now: NOW });
  assert.equal(seen.length, 3, 'після двох провалів тексти з b не йдуть у платний запит');
  assert.equal(st3.skipped, 0);
  // збій постачальника
  const bad = { name: 'fake', classifyModel: 'm', apiKey: 'k', call: async () => { throw new Error('Anthropic HTTP 529'); } };
  const st4 = await classifyItems([{ id: 'z', src: 'c', lang: 'uk', title: 'Ще один заголовок' }], {}, { provider: bad, now: NOW });
  assert.equal(st4.failed, 1);
});

test('РУБРИКИ: assemble — кожна новина «України»/«Світу» має sub, стеля на рубрику, «Техно» як раніше', () => {
  const sources = [
    { id: 'u', name: 'U', lang: 'uk', country: 'UA', cat: 'ukraine', type: 'independent', trust: 3 },
    { id: 'u2', name: 'U2', lang: 'uk', country: 'UA', cat: 'ukraine', type: 'independent', trust: 3 },
    { id: 'sp', name: 'Спорт', lang: 'uk', country: 'UA', cat: 'ukraine', sub: 'sport', type: 'independent', trust: 3 },
  ];
  const items = [];
  for (let i = 0; i < PER_SUB_LIMIT + 5; i++) items.push({ id: 'w' + i, src: 'u', lang: 'uk', title: `Ракетний удар по місту номер ${i} ${'слово'.repeat(i % 3)}`, summary: '', url: 'https://u.example/' + i, ts: NOW - i * 60e3 });
  for (let i = 0; i < 3; i++) items.push({ id: 's' + i, src: 'sp', lang: 'uk', title: `Матч туру номер ${i} завершився внічию`, summary: '', url: 'https://sp.example/' + i, ts: NOW - i * 60e3 });
  items.push({ id: 'oth', src: 'u2', lang: 'uk', title: 'У місті відкрили дитячий майданчик', summary: '', url: 'https://u2.example/x', ts: NOW });
  for (const it of items) it.cmp = it.title;
  const { tabs, stories } = assemble(items, sources, NOW);
  const byId = new Map(stories.map((s) => [s.id, s]));
  const ua = tabs.ukraine.map((id) => byId.get(id));
  assert.ok(ua.every((s) => Object.prototype.hasOwnProperty.call(SUBS, s.sub)), 'у кожної новини є код рубрики');
  assert.equal(ua.filter((s) => s.sub === 'war').length, PER_SUB_LIMIT, 'війна впирається у стелю рубрики');
  assert.equal(ua.filter((s) => s.sub === 'sport').length, 3, 'спорт не витіснений війною');
  assert.equal(ua.find((s) => s.id === 'oth').sub, 'society');
  assert.ok(TAB_SUBS.ukraine.includes('garden') && !TAB_SUBS.world.includes('garden'));
});

test('ЗБІРКА: рубрики доходять до news.json, кеш рубрик пишеться й читається без платних викликів', async () => {
  const r = await run({ ANTHROPIC_API_KEY: 'test' });
  const classes = JSON.parse(await readFile(join(r.dir, 'cache/classes.json'), 'utf8'));
  assert.ok(Object.keys(classes).length > 0, 'кеш рубрик записано');
  assert.ok(r.fetchImpl.calls.classify > 0);
  assert.equal(r.data.stats.classification.failed, 0);
  const train = byTitle(r.data, 'приміської електрички');
  assert.equal(train.sub, 'economy', 'мітка ШІ (тестовий класифікатор) потрапила в картку');
  assert.equal(byTitle(r.data, 'розклад дзвінків').sub, 'society');
  assert.ok(byTitle(r.data, 'модель ШІ').cats.includes('tech'));
  for (const id of [...r.data.tabs.ukraine, ...r.data.tabs.world]) assert.ok(SUBS[r.data.stories.find((s) => s.id === id).sub]);
  // другий запуск із тим самим кешем: класифікатор не викликається
  const r2 = await run({ ANTHROPIC_API_KEY: 'test' }, {}, r.dir);
  assert.equal(r2.fetchImpl.calls.classify, 0);
  assert.equal(r2.data.stats.classification.fromCache, r.data.stats.classification.classified + r.data.stats.classification.fromCache);
});

// ---------- економія на описах тематичних стрічок і вікно садових стрічок (25.11.2026) ----------
import { windowFor, GARDEN_WINDOW_HOURS } from '../pipeline/lib.mjs';

test('ОПИСИ: у тематичній іноземній стрічці перекладається і заголовок, і опис (рішення Романа 25.11)', async () => {
  const sent = [];
  const provider = { name: 'fake', apiKey: 'k', model: 'm', call: async (batch) => { sent.push(...batch); return JSON.stringify(batch.map((t) => (/Headline/.test(t) ? 'Переклад заголовка про фінал кубка міста' : 'Переклад опису того самого матчу за кубок міста'))); } };
  const it = { id: 'a', src: 's', lang: 'en', title: 'Headline about the city cup final', summary: 'Summary about the very same city cup final match' };
  await translateItems([it], {}, { provider, now: NOW });
  assert.equal(sent.length, 2, 'у платний запит пішли і заголовок, і опис');
  assert.ok(it.titleUk && it.summaryUk, 'у картці буде і заголовок, і опис');
});

test('САД: вікно садових стрічок — 30 днів, десятиденна порада лишається у стрічці', () => {
  assert.equal(windowFor({ sub: 'garden' }), GARDEN_WINDOW_HOURS);
  assert.equal(windowFor({ cat: 'fakes' }), 168);
  assert.equal(windowFor({ cat: 'ukraine' }), 48);
  const src = { id: 'g', lang: 'uk', sub: 'garden' };
  const raw = [
    { title: 'Коли садити часник під зиму — поради городникам', link: 'https://g.example/1', date: new Date(NOW - 240 * 3600e3).toUTCString() },
    { title: 'Зовсім стара порада, якої вже не має бути', link: 'https://g.example/2', date: new Date(NOW - 800 * 3600e3).toUTCString() },
  ];
  const { items } = normalizeItems(raw, src, NOW);
  assert.equal(items.length, 1);
  assert.match(items[0].title, /часник/);
});

test('ЗБІРКА: тематична стрічка дає рубрику, опис перекладається, скорочення пояснюються словником', async () => {
  const r = await run({ ANTHROPIC_API_KEY: 'test' });
  const sport = byTitle(r.data, 'фінал кубка');
  assert.equal(sport.sub, 'sport', 'рубрика з тематичної стрічки');
  assert.ok(r.data.tabs.world.includes(sport.id));
  assert.match(sport.summary, /додатковий час/, 'опис тематичної стрічки перекладено (економію скасовано 25.11)');
  assert.ok(sport.translated);
  const garden = byTitle(r.data, 'часник');
  assert.equal(garden.sub, 'garden');
  assert.ok(r.data.tabs.ukraine.includes(garden.id), 'десятиденна садова порада у стрічці «Україна»');
  // сталий словник: українська новина без перекладу теж отримує пояснення скорочень
  const hack = byTitle(r.data, 'хакери');
  assert.ok(!hack.translated, 'новина української редакції через перекладач не проходить');
  assert.deepEqual(hack.gloss.title.map((x) => x.w), ['NYT']);
  assert.deepEqual(hack.gloss.summary.map((x) => x.w), ['AFP']);
  assert.ok(hack.gloss.title.every((x) => x.s === 1), 'позначено як пояснення зі словника, не від ШІ');
  assert.ok(hack.title.includes('NYT') && hack.summary.includes('AFP'), 'терміни стоять у тексті дослівно');
});

test('СЛОВНИК: не чіпає пояснення ШІ, шукає з межами слова, не більше двох на текст', () => {
  const ai = [{ w: 'секрети-приманки', e: 'Секрети-приманки — мічені дані.' }];
  assert.deepEqual(withStaticGloss('Текст про секрети-приманки', ai), ai, 'без скорочень нічого не додається');
  assert.equal(withStaticGloss('ГРАФІК APPLE та CAPTCHA без скорочень', []).length, 0, '«AP» усередині слова не спрацьовує');
  const many = withStaticGloss('NYT, WSJ і FT повідомили', []);
  assert.equal(many.length, 2, 'не більше двох сталих пояснень на текст');
  assert.deepEqual(many.map((x) => x.w), ['NYT', 'WSJ']);
  const mixed = withStaticGloss('NYT пише про «секрети-приманки»', ai);
  assert.deepEqual(mixed.map((x) => x.w), ['NYT', 'секрети-приманки'], 'словник іде першим, пояснення ШІ — за ним');
  const clash = withStaticGloss('NYT пише', [{ w: 'NYT', e: 'Вигадане поясненння від моделі' }]);
  assert.deepEqual(clash, [{ w: 'NYT', e: clash[0].e, s: 1 }], 'на однакове слово перемагає словник, а не ШІ');
  assert.match(clash[0].e, /The New York Times/);
  assert.ok(withStaticGloss('NYT', []).every((x) => x.e.startsWith('NYT — ')));
});

// ---------- кандидати у словник скорочень (25.11.2026) ----------
test('КАНДИДАТИ: збираються лише невідомі скорочення, загальновідомі й ті, що вже у словнику, пропускаються', () => {
  assert.deepEqual(abbrOf('Удар по ОТУ: ЗСУ збили БПЛА, пише NYT').sort(), ['ОТУ'], 'відоме, своє у словнику й загальновідоме — не кандидати');
  assert.deepEqual(abbrOf('ЦРУ, ФБР, НАТО, ООН і США — усе зрозуміло'), []);
  assert.deepEqual(abbrOf('Нова ракета ERAM і система NASAMS'), ['ERAM', 'NASAMS']);
  assert.deepEqual(abbrOf('Звичайний заголовок без скорочень'), []);
  assert.deepEqual(abbrOf('Компанія Apple виходить на ринок'), [], 'звичайні слова не ловляться');
  assert.deepEqual(abbrOf('ТЕЛЕФОНУВАННЯ ВЕЛИКИМИ ЛІТЕРАМИ'), [], 'довгі слова великими — не скорочення');
});

test('КАНДИДАТИ: частоти накопичуються між випусками, старі випадають, список обмежений', () => {
  const day = 86400e3;
  let f = mergeAbbrCandidates({}, [{ id: 1, title: 'Удар по ОТУ' }, { id: 2, title: 'ОТУ повідомило' }, { id: 3, title: 'Нова ERAM' }], NOW);
  assert.deepEqual(f.items.map((c) => [c.w, c.n]), [['ОТУ', 2], ['ERAM', 1]]);
  assert.ok(f.updated.startsWith('2026-11-20'));
  f = mergeAbbrCandidates(f, [{ id: 4, title: 'Знову ERAM' }, { id: 5, title: 'ERAM ще раз' }], NOW + day);
  assert.deepEqual(f.items.map((c) => [c.w, c.n, c.peak]).sort(), [['ERAM', 2, 2], ['ОТУ', 0, 2]],
    'n — частота цього випуску, peak — найбільша за історію (та сама новина в кількох випусках не роздуває лічильник)');
  assert.equal(f.items.find((c) => c.w === 'ОТУ').lastSeen, NOW, 'давно не бачене не оновлює дату');
  const later = mergeAbbrCandidates(f, [], NOW + (CANDIDATE_KEEP_DAYS + 2) * day);
  assert.deepEqual(later.items, [], 'кандидати, яких давно немає у стрічці, випадають');
  const one = mergeAbbrCandidates({}, [{ id: 9, title: 'ОТУ, ОТУ, знову ОТУ' }], NOW);
  assert.equal(one.items[0].n, 1, 'одна новина додає одиницю, скільки б разів скорочення в ній не стояло');
  assert.match(one.items[0].sample, /^ОТУ, ОТУ/);
  // скорочення, яке Клод переніс у словник або в загальновідомі, зникає зі списку кандидатів
  const moved = mergeAbbrCandidates({ items: [{ w: 'ОВА', n: 9, firstSeen: NOW, lastSeen: NOW, sample: 'приклад' }, { w: 'СІЗО', n: 4, firstSeen: NOW, lastSeen: NOW, sample: 'приклад' }] }, [], NOW);
  assert.deepEqual(moved.items, [], 'перенесене у словник і в загальновідомі більше не кандидат');
});

test('ЗБІРКА: файл кандидатів пишеться й накопичується між запусками', async () => {
  const r = await run({ ANTHROPIC_API_KEY: 'test' });
  const a1 = JSON.parse(await readFile(join(r.dir, 'cache/abbr.json'), 'utf8'));
  assert.ok(Array.isArray(a1.items), 'файл кандидатів має список');
  assert.ok(a1.items.every((c) => typeof c.w === 'string' && c.n >= 1 && c.sample), 'у кожного кандидата є слово, лічильник і приклад');
  assert.ok(!a1.items.some((c) => c.w === 'NYT'), 'те, що вже у словнику, в кандидати не потрапляє');
  const r2 = await run({ ANTHROPIC_API_KEY: 'test' }, {}, r.dir);
  const a2 = JSON.parse(await readFile(join(r2.dir, 'cache/abbr.json'), 'utf8'));
  assert.ok(a2.items.length >= a1.items.length);
});

// ---------- відео з YouTube (03.12.2026) ----------
const ytFeed = (entries) => `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/" xmlns="http://www.w3.org/2005/Atom">
<title>Dmytro Cybersecurity</title>${entries.map((e) => `
<entry><id>yt:video:${e.vid}</id><yt:videoId>${e.vid}</yt:videoId><title>${e.title}</title>
<link rel="alternate" href="${e.href ?? 'https://www.youtube.com/watch?v=' + e.vid}"/>
<published>${new Date(e.ts).toISOString()}</published>
<media:group><media:title>${e.title}</media:title><media:thumbnail url="https://i1.ytimg.com/vi/${e.vid}/hqdefault.jpg" width="480" height="360"/>
<media:description>${e.desc ?? ''}</media:description></media:group></entry>`).join('')}
</feed>`;
const ytSrc = { id: 'yt', name: 'Dmytro Cybersecurity', lang: 'uk', cat: 'tech', type: 'video', trust: 2 };

test('ВІДЕО: стрічка YouTube розбирається, shorts і биті id відкидаються, опис без посилань і таймкодів', () => {
  const xml = ytFeed([
    { vid: 'mmK17RIJ3wk', title: 'Нові наслідки зламів! Не без ШІ | Кіберновини 22 листопада', ts: NOW - 50 * 3600e3,
      desc: 'Огляд кібератак тижня: хмара ВПС США, 1Password, SAP.\nПідписуйтесь на канал!\nhttps://t.me/x\n00:00 Вступ\n#кібербезпека' },
    { vid: 'shortAAAAAA', title: 'Короткий ролик про фішинг сьогодні', ts: NOW - 3600e3, href: 'https://www.youtube.com/shorts/shortAAAAAA' },
    { vid: 'bad', title: 'Відео з битим ідентифікатором', ts: NOW - 3600e3 },
    { vid: 'oldAAAAAAAA', title: 'Кіберновини місячної давнини', ts: NOW - 200 * 3600e3 },
  ]);
  const { items, dropped } = normalizeItems(parseFeed(xml), ytSrc, NOW);
  assert.equal(items.length, 1);
  assert.equal(dropped, 3);
  assert.equal(items[0].url, 'https://www.youtube.com/watch?v=mmK17RIJ3wk');
  assert.equal(items[0].vid, 'mmK17RIJ3wk');
  assert.equal(items[0].lang, 'uk');
  assert.equal(items[0].summary, 'Огляд кібератак тижня: хмара ВПС США, 1Password, SAP.');
});

test('ВІДЕО: англійський заголовок отримує мову en (піде на переклад)', () => {
  const xml = ytFeed([{ vid: 'abcdefghijk', title: 'New consequences of the hacks | Cybernews', ts: NOW - 3600e3 }]);
  assert.equal(normalizeItems(parseFeed(xml), ytSrc, NOW).items[0].lang, 'en');
});

test('ВІДЕО: окрема картка в «Техно та ШІ» на третьому місці, не групується з новинами й не підтверджує їх', async () => {
  const { assemble } = await import('../pipeline/lib.mjs');
  const sources = [ytSrc,
    { id: 'a', name: 'A', lang: 'en', cat: 'tech', type: 'independent', trust: 3 },
    { id: 'b', name: 'B', lang: 'en', cat: 'tech', type: 'independent', trust: 3 }];
  const items = [
    { id: 'v1', title: 'Хакери зламали хмару ВПС США — огляд', url: 'https://www.youtube.com/watch?v=mmK17RIJ3wk', vid: 'mmK17RIJ3wk', ts: NOW - 30 * 3600e3, summary: '', src: 'yt', lang: 'uk' },
    { id: 'n1', title: 'Hackers breached US Air Force cloud platform', url: 'https://a.example/1', ts: NOW - 3600e3, summary: '', src: 'a', lang: 'en' },
    { id: 'n2', title: 'Nvidia unveils new AI chip for data centers', url: 'https://a.example/2', ts: NOW - 2 * 3600e3, summary: '', src: 'a', lang: 'en' },
    { id: 'n3', title: 'OpenAI releases a new reasoning model', url: 'https://b.example/3', ts: NOW - 3 * 3600e3, summary: '', src: 'b', lang: 'en' },
  ];
  for (const it of items) it.cmp = it.title;
  const { tabs, stories } = assemble(items, sources, NOW);
  assert.equal(tabs.tech[2], 'v1');
  const v = stories.find((s) => s.id === 'v1');
  assert.equal(v.status, 'video');
  assert.equal(v.vid, 'mmK17RIJ3wk');
  assert.ok(stories.filter((s) => s.id !== 'v1').every((s) => s.sources.every((x) => x.id !== 'yt')));
  assert.ok(!tabs.ukraine.includes('v1') && !tabs.world.includes('v1'));
});

test('ВІДЕО: збірка кладе обкладинку на сайт (data/v/<id>.jpg), а битий відповідь — без обкладинки', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'syto-yt-'));
  const sourcesPath = join(dir, 'sources.json');
  await writeFile(sourcesPath, JSON.stringify({ sources: [{ ...ytSrc, feed: 'https://www.youtube.com/feeds/videos.xml?channel_id=X' }] }));
  const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(2000, 1)]);
  const fetchImpl = async (url) => {
    if (url.includes('/feeds/')) return new Response(ytFeed([
      { vid: 'mmK17RIJ3wk', title: 'Нові наслідки зламів | Кіберновини', ts: NOW - 3600e3 },
      { vid: 'zzzzzzzzzzz', title: 'Ще один огляд кібератак тижня', ts: NOW - 7200e3 }]), { status: 200, headers: { 'content-type': 'application/atom+xml' } });
    if (url.includes('mmK17RIJ3wk')) return new Response(jpg, { status: 200, headers: { 'content-type': 'image/jpeg' } });
    return new Response('<html>', { status: 200, headers: { 'content-type': 'text/html' } });
  };
  const r = await build({ sourcesPath, outPath: join(dir, 'out/news.json'), cachePath: join(dir, 'c/tr.json'), classesPath: join(dir, 'c/cl.json'), abbrPath: join(dir, 'c/ab.json'), storePath: join(dir, 'c/it.json'), retryPauseMs: 0, env: {}, fetchImpl, now: NOW, log: () => {} });
  const vids = r.data.stories.filter((s) => s.status === 'video');
  assert.equal(vids.length, 2);
  assert.equal(vids.find((s) => s.vid === 'mmK17RIJ3wk').thumb, 'data/v/mmK17RIJ3wk.jpg');
  assert.equal(vids.find((s) => s.vid === 'zzzzzzzzzzz').thumb, undefined);
  assert.equal((await readFile(join(dir, 'out/v/mmK17RIJ3wk.jpg'))).length, jpg.length);
});

// ---------- Shorts і канали зі змішаними темами (04.12.2026) ----------
const shSrc = { id: 'np', name: 'Нові правила', lang: 'uk', cat: 'tech', type: 'video', shorts: true, onlyTech: true, trust: 1 };

test('SHORTS: каналу з "shorts": true короткі ролики дозволені й отримують посилання /watch?v=; іншим — ні', () => {
  const xml = ytFeed([{ vid: 'JejB0NP4cOo', title: 'ШІ-агенти зламали головних мисливців за хакерами для ФБР', ts: NOW - 3600e3, href: 'https://www.youtube.com/shorts/JejB0NP4cOo' }]);
  const ok = normalizeItems(parseFeed(xml), shSrc, NOW).items;
  assert.equal(ok.length, 1);
  assert.equal(ok[0].url, 'https://www.youtube.com/watch?v=JejB0NP4cOo');
  assert.equal(normalizeItems(parseFeed(xml), ytSrc, NOW).items.length, 0);
});

test('SHORTS: з каналу "onlyTech" у «Техно та ШІ» йдуть лише технологічні ролики; не більше 2 з каналу і 3 загалом', async () => {
  const { assemble } = await import('../pipeline/lib.mjs');
  const sources = [ytSrc, shSrc];
  const v = (id, src, title, h, extra = {}) => ({ id, title, url: 'https://www.youtube.com/watch?v=' + id.padEnd(11, 'x'), vid: id.padEnd(11, 'x'), ts: NOW - h * 3600e3, summary: '', src, lang: 'uk', cmp: title, ...extra });
  const items = [
    v('s1', 'np', 'ШІ-агенти зламали мисливців за хакерами ФБР', 1),
    v('s2', 'np', 'Чиновники 20 років шукали печатку', 2),                        // не техно — не показуємо
    v('s3', 'np', 'Як соцмережа втратила мільйон паролів', 3, { cls: 'tech' }),   // техно за міткою класифікатора
    v('s4', 'np', 'Хакери поклали сервери гри за ніч', 4, { cls: 'tech' }),       // третій з каналу — поза лімітом
    v('d1', 'yt', 'Кіберновини тижня', 30),
  ];
  const { tabs, stories } = assemble(items, sources, NOW);
  const vids = stories.filter((s) => s.status === 'video').map((s) => s.id);
  assert.deepEqual(vids, ['s1', 's3', 'd1']);
  assert.ok(!vids.includes('s2') && !tabs.tech.includes('s2'));
});
