// Сквозная проверка: настоящее распознавание с поддельной камеры и имитация GitHub API.
// Нужны playwright (Chromium) и ffmpeg.
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { readFile, writeFile, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, extname } from 'node:path';
import assert from 'node:assert/strict';
import { writeBarcode, prepareZXingModule } from 'zxing-wasm/writer';
import { csvToJournal, journalToCsv } from '../docs/core.js';
const { chromium } = createRequire(import.meta.url)('playwright');

prepareZXingModule({ overrides: { wasmBinary: await readFile(new URL('../node_modules/zxing-wasm/dist/writer/zxing_writer.wasm', import.meta.url)) } });
const tmp = process.env.E2E_OUT ?? await mkdtemp(join(tmpdir(), 'sklad-'));
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };
const server = createServer(async (req, res) => {
  const path = new URL(req.url, 'http://x').pathname.replace('/sklad/', '') || 'index.html';
  try {
    const body = await readFile(new URL(`../docs/${path}`, import.meta.url));
    res.writeHead(200, { 'content-type': MIME[extname(path)] ?? 'text/plain' }).end(body);
  } catch { res.writeHead(404).end(); }
}).listen(0);
const url = `http://localhost:${server.address().port}/sklad/`;

// --- Имитация GitHub: commits -> { path: content } ---
const gh = { commits: {}, trees: {}, head: null, n: 0, race: null, log: [], down: false };
const id = (p) => `${p}${++gh.n}`;
const journalOf = () => csvToJournal(gh.commits[gh.head].files['sklad/operations.csv']);
function pushFiles(files, message) {
  const sha = id('c');
  gh.commits[sha] = { files, message, parent: gh.head };
  gh.head = sha;
}
async function github(route) {
  const req = route.request(), m = req.method();
  const p = new URL(req.url()).pathname.replace('/repos/me/db', '');
  const ok = (json) => route.fulfill({ json });
  const err = (status) => route.fulfill({ status, json: {} });
  gh.log.push(`${m} ${p}`);
  if (gh.down) return route.abort();
  if (req.headers().authorization !== 'Bearer good') return err(401);
  if (p === '') return ok({ default_branch: 'main', private: true });
  if (p.startsWith('/git/ref/')) return gh.head ? ok({ object: { sha: gh.head } }) : err(409);
  if (m === 'PUT') { pushFiles({ 'sklad/README.md': 'x', 'mine.txt': 'keep' }, 'init'); return ok({}); }
  if (p.startsWith('/git/commits/')) return ok({ tree: { sha: `t-${p.split('/').pop()}` } });
  if (p.startsWith('/git/trees/')) {
    const [, sha, dir] = p.split('/').pop().match(/^t-(c\d+)(-d)?$/);
    const f = gh.commits[sha].files;
    return ok({ tree: dir ? Object.keys(f).filter((k) => k.startsWith('sklad/')).map((k) => ({ path: k.slice(6), type: 'blob', sha: `b-${sha}-${k.slice(6)}` }))
      : [{ path: 'sklad', type: 'tree', sha: `t-${sha}-d` }] });
  }
  if (p.startsWith('/git/blobs/')) {
    const [, sha, name] = p.split('/').pop().match(/^b-(c\d+)-(.+)$/);
    return route.fulfill({ body: gh.commits[sha].files[`sklad/${name}`] });
  }
  const body = req.postDataJSON();
  if (p === '/git/trees') {
    const sha = id('n');
    gh.trees[sha] = { ...gh.commits[body.base_tree.slice(2)].files, ...Object.fromEntries(body.tree.map((t) => [t.path, t.content])) };
    return ok({ sha });
  }
  if (p === '/git/commits') {
    const sha = id('c');
    gh.commits[sha] = { files: gh.trees[body.tree], message: body.message, parent: body.parents[0] };
    return ok({ sha });
  }
  if (m === 'PATCH') {
    if (gh.race) { gh.race(); gh.race = null; }
    if (gh.commits[body.sha].parent !== gh.head) return err(422);
    gh.head = body.sha;
    return ok({});
  }
  return err(500);
}

// --- Этикетки для поддельной камеры ---
async function label(name, codes) {
  const parts = await Promise.all(codes.map(async ([title, format, text]) =>
    `<p>${title}: ${text}</p>${(await writeBarcode(text, { format, scale: 3 })).svg}`));
  const b = await chromium.launch();
  const page = await b.newPage({ viewport: { width: 1280, height: 720 } });
  await page.setContent(`<style>body{margin:0;background:#777;display:grid;place-items:center;height:100vh}div{background:#fff;padding:12px 50px;transform:rotate(3deg)}p{font:18px sans-serif;margin:6px 0 2px}svg{display:block}</style><div>${parts.join('')}</div>`);
  await page.screenshot({ path: join(tmp, `${name}.png`) });
  await b.close();
  const out = join(tmp, `${name}.mjpeg`);
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-loop', '1', '-i', join(tmp, `${name}.png`), '-vf', 'gblur=sigma=0.8', '-pix_fmt', 'yuvj420p', '-t', '1', '-r', '10', out]);
  return out;
}

async function phone(video, { settings = true } = {}) {
  const browser = await chromium.launch({ args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-video-capture=${video}`] });
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: 'ru-RU' });
  await ctx.route('https://api.github.com/**', github);
  const page = await ctx.newPage();
  page.setDefaultTimeout(10000);
  page.errors = [];
  page.on('pageerror', (e) => page.errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) page.errors.push(m.text()); });
  if (settings) await page.addInitScript(() => localStorage.setItem('sklad.settings', JSON.stringify({ repo: 'me/db', token: 'good', user: 'Иван' })));
  await page.goto(url);
  return { page, ctx, browser };
}
const saved = (page) => page.getByText('Сохранено в базе').waitFor();
const shot = (page, name) => page.screenshot({ path: join(tmp, `screen-${name}.png`), fullPage: true });

const boxA = await label('a', [['P/N', 'Code128', 'SMT1500I'], ['S/N', 'Code128', 'AS2134567890'], ['EAN', 'EAN13', '4006381333931']]);
const boxC = await label('c', [['QTY', 'Code128', '3'], ['FROM', 'Code128', '2601011460009L'], ['TO', 'Code128', '2601011460011L'], ['EAN', 'EAN13', '6901102013018']]);
const boxB = await label('b', [['S/N', 'Code39', 'CN0V7G2H']]);

// 1. Настройка и приём в пустой репозиторий, несколько кодов на этикетке
let { page, ctx, browser } = await phone(boxA, { settings: false });
await page.getByLabel('Репозиторий с базой').fill('https://github.com/me/db');
await page.getByLabel('Токен GitHub').fill('bad');
await page.getByRole('button', { name: 'Проверить и сохранить' }).click();
await page.getByText('Токен неверный').waitFor();
await shot(page, 'settings');
await page.getByLabel('Токен GitHub').fill('good');
await page.getByLabel('Ваше имя').fill('Иван');
await page.getByRole('button', { name: 'Проверить и сохранить' }).click();
await saved(page);
await page.getByRole('button', { name: 'Принять товар' }).click();
await page.getByRole('button', { name: 'Убрать AS2134567890' }).waitFor();
await page.getByRole('button', { name: 'Другой код' }).click();
await page.getByRole('button', { name: 'Убрать SMT1500I' }).waitFor();
await page.waitForTimeout(1500);
await page.getByRole('button', { name: 'Другой код' }).click(); // выбор человека сам не меняется
await page.getByRole('button', { name: 'Убрать AS2134567890' }).waitFor();
await page.waitForTimeout(1500);
assert.equal(await page.locator('.sn:visible').count(), 1, 'невыбранный код не добавляется сам');
for (const s of ['mon-001', 'mon-002']) {
  await page.getByLabel('Серийный номер вручную').fill(s);
  await page.getByRole('button', { name: 'Добавить', exact: true }).click();
}
await page.getByRole('button', { name: 'Принять: 3 шт.' }).click();
await page.getByText('Выберите вид товара').waitFor();
await page.getByRole('button', { name: 'ИБП' }).click();
await shot(page, 'accept');
await page.getByRole('button', { name: 'Принять: 3 шт.' }).click();
await page.getByRole('dialog').getByRole('button', { name: 'Принять' }).click();
await page.getByText('Принято: 3 шт.').waitFor();
await saved(page);
assert.equal(journalOf().length, 3);
assert.equal(journalOf()[0].user, 'Иван');
assert.equal(gh.commits[gh.head].files['mine.txt'], 'keep');
assert.match(gh.commits[gh.head].files['sklad/README.md'], /\| ИБП \| 3 \|/);

// 2. Отгрузка: из двух кодов сам выбирается тот, что есть на складе; гонка с другим телефоном
await page.getByRole('button', { name: 'Отправить на отгрузку' }).click();
await page.getByRole('button', { name: 'Отгрузить: 1 шт.' }).waitFor();
await page.waitForTimeout(1500);
assert.equal(await page.locator('.note.bad').count(), 0, 'код модели не вызывает ошибку, когда товар уже в списке');
await page.getByLabel('Серийный номер вручную').fill('MON-001');
await page.getByRole('button', { name: 'Добавить', exact: true }).click();
await page.getByRole('button', { name: 'Отгрузить: 2 шт.' }).click();
await page.getByText('Укажите город').waitFor();
await page.getByLabel('Город').fill('Казань');
await page.getByLabel('Клиент').fill('ООО "Ромашка", филиал');
await shot(page, 'ship');
gh.race = () => {
  const f = gh.commits[gh.head].files;
  const other = [...journalOf(), { ...journalOf()[1], id: 'other-phone', kind: 'writeoff' }];
  pushFiles({ ...f, 'sklad/operations.csv': journalToCsv(other) }, 'Другой телефон');
};
await page.getByRole('button', { name: 'Отгрузить: 2 шт.' }).click();
await shot(page, 'sheet');
await page.getByRole('dialog').getByRole('button', { name: 'Отгрузить' }).click();
await page.getByText('MON-001: уже списан').waitFor();
await saved(page);
assert.equal(journalOf().length, 5, 'чужая запись сохранена, своя добавлена');
assert.deepEqual([journalOf()[4].kind, journalOf()[4].city, journalOf()[4].client], ['ship', 'Казань', 'ООО "Ромашка", филиал']);
await shot(page, 'home');
await page.getByRole('button', { name: 'Понятно' }).click();

// 3. Списание без сети, перезапуск без сети, отправка после восстановления
await page.evaluate(() => navigator.serviceWorker.ready);
gh.down = true;
await ctx.setOffline(true);
await page.reload();
await page.getByRole('button', { name: 'Списание' }).click();
await page.getByText('AS2134567890').first().waitFor(); // «Нет на складе…»
await page.getByLabel('Серийный номер вручную').fill('MON-002');
await page.getByRole('button', { name: 'Добавить', exact: true }).click();
await page.getByLabel('Причина списания').fill('Разбит экран');
await page.getByRole('button', { name: 'Списать: 1 шт.' }).click();
await page.getByRole('dialog').getByRole('button', { name: 'Списать' }).click();
await page.getByText('Ждут отправки в базу: 1 шт.').waitFor();
await page.reload();
await page.getByText('Ждут отправки в базу: 1 шт.').waitFor();
gh.down = false;
await ctx.setOffline(false);
await saved(page);
assert.equal(journalOf().at(-1).comment, 'Разбит экран');
await page.getByRole('button', { name: 'Поиск и остатки' }).click();
await page.getByRole('button', { name: 'Все' }).last().click();
await page.getByText('Найдено: 3').waitFor();
await page.getByLabel('Серийный номер, модель').fill('казань');
await page.getByText('Найдено: 1').waitFor();
await page.locator('summary').click();
await shot(page, 'stock');
await page.goBack();
await page.getByRole('button', { name: 'Принять товар' }).waitFor();
assert.deepEqual(page.errors, []);
await browser.close();

// 4. Второй телефон: одиночный код добавляется сам, база подгружается
({ page, browser } = await phone(boxB));
// Телефон с двумя задними камерами, автофокусом, увеличением и фонариком
await page.addInitScript(() => {
  window.applied = [];
  const P = MediaStreamTrack.prototype;
  P.getCapabilities = () => ({ focusMode: ['continuous', 'single-shot'], zoom: { min: 1, max: 8 }, torch: true });
  P.applyConstraints = async (c) => { window.applied.push(c.advanced[0]); };
  const real = MediaDevices.prototype.enumerateDevices;
  MediaDevices.prototype.enumerateDevices = async function () {
    return [...await real.call(this), { kind: 'videoinput', deviceId: 'second', label: 'camera 2, facing back' }, { kind: 'videoinput', deviceId: 'f', label: 'camera 1, facing front' }];
  };
});
await page.reload();
await saved(page);
await page.getByRole('button', { name: 'Принять товар' }).click();
await page.getByText('Добавлен CN0V7G2H').waitFor();
await page.locator('video').click();
await page.getByRole('button', { name: 'Увеличение' }).click();
await page.getByRole('button', { name: 'Свет' }).click();
await page.getByRole('button', { name: 'Выключить свет' }).waitFor();
assert.deepEqual(await page.evaluate(() => window.applied), [
  { focusMode: 'continuous', zoom: 2 }, { focusMode: 'single-shot', zoom: 2 },
  { focusMode: 'single-shot', zoom: 3 }, { focusMode: 'single-shot', zoom: 3, torch: true }]);
await shot(page, 'camera');
await page.getByRole('button', { name: 'Другая камера' }).click();
await page.getByRole('button', { name: 'Свет', exact: true }).waitFor(); // камеры second нет, взята обычная
assert.equal(await page.evaluate(() => localStorage.getItem('sklad.camera')), '"second"');
await page.locator('input[type=file]').setInputFiles(join(tmp, 'b.png'));
await page.getByText('Этот номер уже в списке').waitFor();
await page.locator('input[type=file]').setInputFiles(join(tmp, 'a.png'));
await page.getByRole('button', { name: 'Убрать AS2134567890' }).waitFor(); // возврат отгруженного
await page.getByRole('button', { name: 'Убрать CN0V7G2H' }).click();
await page.getByRole('button', { name: 'Убрать AS2134567890' }).click();
await page.waitForTimeout(1500);
await page.getByRole('button', { name: 'Отсканируйте товар' }).waitFor();
assert.deepEqual(page.errors, []);
// Снимки с кодами разных типов: номер находится без вопросов
const TYPES_TO_READ = [['Code93', 'QA9300123'], ['Codabar', 'A9300456123B'], ['ITF', '9300456129'], ['QRCode', 'https://x.ru/?sn=QR9300123'], ['DataMatrix', 'DM9300123'], ['Aztec', 'AZ9300123'], ['PDF417', 'S/N: PD9300123']];
const photos = [];
const maker = await chromium.launch();
for (const [format, text] of TYPES_TO_READ) {
  const svg = (await writeBarcode(text, { format, scale: 4 })).svg;
  const p = await maker.newPage({ viewport: { width: 1000, height: 600 } });
  await p.setContent(`<body style="margin:0;background:#fff;display:grid;place-items:center;height:100vh"><div style="transform:rotate(4deg)">${svg}</div>`);
  photos.push([format, text, await p.screenshot()]);
}
await maker.close();
for (const [format, text, buffer] of photos) {
  await page.locator('input[type=file]').setInputFiles({ name: 'p.png', mimeType: 'image/png', buffer });
  const want = text.replace(/^.*(sn=|S\/N: )/, '').replace(/^A(\d+)B$/, '$1');
  await page.getByRole('button', { name: `Убрать ${want}` }).waitFor({ timeout: 5000 }).catch(() => assert.fail(`${format} не прочитан`));
}
await shot(page, 'types');
assert.deepEqual(page.errors, []);
await browser.close();

// 5. Коробка с диапазоном: модель, вид товара и все номера определяются сами
({ page, browser } = await phone(boxC));
await saved(page);
await page.getByRole('button', { name: 'Принять товар' }).click();
await page.getByRole('button', { name: 'Принять: 3 шт.' }).waitFor();
await page.getByText('2601011460010L').waitFor();
await shot(page, 'range');
await page.getByRole('button', { name: 'Принять: 3 шт.' }).click();
await page.getByRole('dialog').getByRole('button', { name: 'Принять' }).click();
await page.getByText('Принято: 3 шт.').waitFor();
await saved(page);
assert.deepEqual(journalOf().slice(-3).map((o) => [o.type, o.model]), Array(3).fill(['ИБП', 'PT-1K-LCD']));
assert.match(gh.commits[gh.head].files['sklad/README.md'], /\| PT-1K-LCD \| ИБП \| 3 \|/);
await page.getByRole('button', { name: 'Поиск и остатки' }).click();
await page.getByText('Найдено').waitFor();
await shot(page, 'models');
assert.deepEqual(page.errors, []);
await browser.close();
server.close();
console.log('Всё работает. Снимки экрана:', tmp);
