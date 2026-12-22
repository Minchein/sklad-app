import { TYPES, TYPES_PLURAL, KINDS, STATUS, normalizeSerial, csvToJournal, journalToCsv, mergeOps, whyNot, rankCodes, labelInfo, expandRange, findModel, countModels, countStock, localIso } from './core.js';
import { MODELS, parseKnownSerial } from './models.js';
import { icon, logo } from './icons.js';
import { createClient } from './github.js';
import { startScanner, readPhoto, cameraError } from './scanner.js';

const app = document.getElementById('app');
const LIST_LIMIT = 200;
const ACTIONS = {
  accept: { title: 'Принять товар', verb: 'Принять', done: 'Принято' },
  ship: { title: 'Отправить на отгрузку', verb: 'Отгрузить', done: 'Отгружено' },
  writeoff: { title: 'Списание', verb: 'Списать', done: 'Списано' },
};

// ---------- Хранение на телефоне ----------
const store = {
  get(key, fallback) { try { return JSON.parse(localStorage.getItem(`sklad.${key}`)) ?? fallback; } catch { return fallback; } },
  set(key, value) { localStorage.setItem(`sklad.${key}`, JSON.stringify(value)); },
  del(key) { localStorage.removeItem(`sklad.${key}`); },
};
const JOURNAL_KEY = new URL('journal.csv', location.href).href;
async function loadJournal() {
  try {
    const r = await (await caches.open('sklad-data')).match(JOURNAL_KEY);
    return r ? csvToJournal(await r.text()) : [];
  } catch { return []; }
}
async function saveJournal() {
  try { await (await caches.open('sklad-data')).put(JOURNAL_KEY, new Response(journalToCsv(journal))); } catch (e) { console.error(e); }
}

let settings = store.get('settings', null);
let journal = [];
let items = new Map();
let syncing = false;
let syncError = '';
let cleanup = null;
let screen = 'home';

const queue = () => store.get('queue', []);
const recompute = () => { items = mergeOps(journal, queue()).items; };

// ---------- Мелочи интерфейса ----------
function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k in el && k !== 'list') el[k] = v;
    else el.setAttribute(k, v);
  }
  el.append(...children.flat().filter((c) => c != null && c !== false));
  return el;
}
let toastTimer;
function toast(text) {
  const t = document.getElementById('toast');
  t.textContent = text;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 3500);
}
let audio;
function beep(ok) {
  navigator.vibrate?.(ok ? 80 : [80, 60, 80]);
  try {
    audio ??= new AudioContext();
    audio.resume();
    const o = audio.createOscillator(), g = audio.createGain();
    o.frequency.value = ok ? 1200 : 300;
    g.gain.value = 0.15;
    o.connect(g).connect(audio.destination);
    o.start();
    o.stop(audio.currentTime + (ok ? 0.1 : 0.3));
  } catch { /* звук необязателен */ }
}
/** Окно подтверждения снизу экрана. Возвращает true, если человек согласился. */
const sheet = document.getElementById('sheet');
function ask({ title, lines, ok, tone }) {
  return new Promise((resolve) => {
    sheet.replaceChildren(
      h('h2', { id: 'sheet-title' }, title),
      h('div', { className: 'lines' }, lines.filter(Boolean).map((l) => h('p', {}, l))),
      h('button', { className: `big submit ${tone}`, onclick: () => sheet.close('ok') }, ok),
      h('button', { className: 'plain', onclick: () => sheet.close() }, 'Отмена'));
    sheet.returnValue = '';
    sheet.onclose = () => resolve(sheet.returnValue === 'ok');
    sheet.onclick = (e) => { if (e.target === sheet) sheet.close(); };
    sheet.showModal();
  });
}
function show(name, title, ...content) {
  cleanup?.();
  cleanup = null;
  if (sheet.open) sheet.close();
  screen = name;
  app.replaceChildren(
    h('header', {},
      name === 'home' ? logo()
        : settings && h('button', { className: 'round', 'aria-label': 'Назад', onclick: goBack }, icon('back')),
      h('h1', {}, title),
      name === 'home' && h('button', { className: 'round', 'aria-label': 'Настройки', onclick: () => go(settingsScreen) }, icon('settings'))),
    h('main', { className: name }, ...content));
  scrollTo(0, 0);
}
// Системная кнопка «Назад» возвращает на главный экран, а не закрывает приложение.
function go(fn, ...args) {
  if (!history.state?.inner) history.pushState({ inner: true }, '');
  fn(...args);
}
function goBack() { if (history.state?.inner) history.back(); else home(); }
addEventListener('popstate', () => (settings ? home() : settingsScreen()));

const when = (iso) => {
  const d = new Date(iso);
  return isNaN(d) ? iso : d.toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
};

// ---------- Синхронизация ----------
async function sync() {
  if (syncing || !settings) return;
  syncing = true;
  syncError = '';
  refreshHome();
  const sent = queue();
  try {
    const res = await createClient(settings).sync(sent);
    journal = res.journal;
    await saveJournal();
    const ids = new Set(sent.map((o) => o.id));
    if (res.rejected.length) store.set('rejected', [...store.get('rejected', []), ...res.rejected]);
    store.set('queue', queue().filter((o) => !ids.has(o.id)));
    store.set('syncedAt', localIso());
  } catch (e) {
    syncError = e.message;
  }
  syncing = false;
  recompute();
  refreshHome();
  if (!syncError && queue().length) sync();
}
function refreshHome() { if (screen === 'home') home(); }
addEventListener('online', sync);
document.addEventListener('visibilitychange', () => { if (!document.hidden) sync(); });
setInterval(() => { if (!document.hidden && queue().length) sync(); }, 30000);

// ---------- Главный экран ----------
function home() {
  const counts = countStock(items);
  const waiting = queue().length;
  const rejected = store.get('rejected', []);
  const syncedAt = store.get('syncedAt', '');
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  let status = syncedAt ? `Сохранено в базе, ${when(syncedAt)}` : 'База ещё не загружена', state = syncedAt ? 'ok' : 'wait';
  if (waiting) { status = `Ждут отправки в базу: ${waiting} шт.`; state = 'wait'; }
  if (syncError) state = 'fail';
  if (syncing) { status = 'Обмен с базой…'; state = 'busy'; }

  show('home', 'Склад',
    h('section', { className: 'hero' },
      h('button', { className: 'total', onclick: () => go(stockScreen, '') }, h('span', {}, 'На складе'), h('b', {}, total)),
      h('div', { className: 'counts' }, TYPES.map((t) =>
        h('button', { onclick: () => go(stockScreen, t) }, h('b', {}, counts[t]), h('span', {}, TYPES_PLURAL[t]))))),
    rejected.length > 0 && h('div', { className: 'alert', role: 'alert' },
      h('b', {}, 'Не записано в базу'),
      rejected.map(({ op, reason }) => h('p', {}, `${KINDS[op.kind]}, ${op.serial}: ${reason}`)),
      h('button', { className: 'plain', onclick: () => { store.del('rejected'); home(); } }, 'Понятно')),
    h('div', { className: 'actions' }, Object.entries(ACTIONS).map(([kind, a]) =>
      h('button', { className: `tile ${kind}`, onclick: () => go(operationScreen, kind) }, h('i', {}, icon(kind)), a.title))),
    h('button', { className: 'plain wide', onclick: () => go(stockScreen, '') }, icon('search'), 'Поиск и остатки', icon('next')),
    h('div', { className: `sync ${state}` },
      h('div', {}, h('p', { className: 'muted' }, status), syncError && h('p', { className: 'note bad' }, syncError)),
      h('button', { className: 'round', 'aria-label': 'Обновить', onclick: sync, disabled: syncing }, icon('refresh'))));
}

// ---------- Приём, отгрузка, списание ----------
function operationScreen(kind) {
  const action = ACTIONS[kind];
  const draftKey = `draft.${kind}`;
  const draft = { type: '', city: '', client: '', comment: '', serials: [], others: {}, model: '', models: {}, eans: {}, ...store.get(draftKey, {}) };
  // Коды, которые человек убрал из списка: не добавляем обратно, пока они остаются в кадре.
  const ignored = new Map();
  const IGNORE_MS = 3000;
  // Коды моделей и прочее с уже принятых коробок: это точно не серийные номера.
  const notSerials = new Set(store.get('notSerials', []));
  let last = { serial: '', score: 0, at: -Infinity };
  let scanner = null, closed = false, lastBad = '';
  const save = () => store.set(draftKey, draft);

  const note = h('p', { className: 'note', role: 'status' });
  const setNote = (text, bad) => { note.textContent = text; note.className = `note${bad ? ' bad' : ''}`; };
  const list = h('ul');
  const submit = h('button', { className: `big submit ${kind}`, onclick: confirm });

  function render() {
    const n = draft.serials.length;
    list.replaceChildren(...draft.serials.map((s) => {
      const about = kind === 'accept' ? modelOf(s) || 'Модель не определена' : [items.get(s)?.type, items.get(s)?.model].filter(Boolean).join(' · ');
      return h('li', { className: 'row' },
        h('div', {}, h('div', { className: 'sn' }, s), h('div', { className: 'muted' }, about)),
        draft.others[s]?.length > 0 && h('button', { className: 'x', 'aria-label': `Другой код вместо ${s}`, onclick: () => swap(s) }, 'Другой код'),
        h('button', { className: 'x', 'aria-label': `Убрать ${s}`, onclick: () => {
          for (const x of [s, ...(draft.others[s] ?? [])]) ignored.set(x, performance.now());
          draft.serials = draft.serials.filter((x) => x !== s);
          delete draft.others[s];
          delete draft.eans[s];
          save(); render(); setNote('');
        } }, icon('close')));
    }));
    submit.textContent = n ? `${action.verb}: ${n} шт.` : 'Отсканируйте товар';
    submit.disabled = !n;
  }

  // Модель: определилась по этикетке, раньше принималась с таким же кодом или введена вручную.
  const learnedEans = store.get('eanModels', {});
  const learnedCodes = new Map();
  for (const it of items.values()) {
    const code = parseKnownSerial(it.serial)?.code;
    if (code && it.model) learnedCodes.set(code, it.model);
  }
  const autoModel = (s) => {
    const ean = draft.eans[s];
    return findModel(s, ean)?.model || learnedEans[ean] || learnedCodes.get(parseKnownSerial(s)?.code) || '';
  };
  const modelOf = (s) => autoModel(s) || draft.model.trim();

  function add(serial, ean) {
    if (draft.serials.includes(serial)) { setNote(`${serial} уже в списке`); return false; }
    const reason = whyNot(items, kind, serial);
    if (reason) {
      setNote(`${serial}: ${reason}`, true);
      if (lastBad !== serial) beep(false);
      lastBad = serial;
      return false;
    }
    draft.serials.unshift(serial);
    if (kind === 'accept') {
      if (ean) draft.eans[serial] = ean;
      const type = findModel(serial, ean)?.type;
      if (type && !draft.type) setType(type);
    }
    lastBad = '';
    save(); render(); beep(true); flash();
    setNote(`Добавлен ${[serial, kind === 'accept' && autoModel(serial)].filter(Boolean).join(', ')}`);
    return true;
  }

  // Запоминает остальные коды с той же этикетки, чтобы выбор можно было исправить одним нажатием.
  function setOthers(serial, codes) {
    if (kind !== 'accept') return;
    const others = [...new Set([...(draft.others[serial] ?? []), ...codes])].filter((x) => !draft.serials.includes(x) && !whyNot(items, kind, x));
    if (others.length === (draft.others[serial]?.length ?? 0)) return;
    draft.others[serial] = others;
    save(); render();
  }

  function replace(from, to) {
    const others = [...(draft.others[from] ?? []).filter((x) => x !== to), from];
    delete draft.others[from];
    draft.serials = draft.serials.map((x) => (x === from ? to : x));
    draft.others[to] = others;
    if (draft.eans[from]) draft.eans[to] = draft.eans[from];
    delete draft.eans[from];
    notSerials.delete(to);
    save(); render();
    setNote(`Добавлен ${to}`);
  }

  function swap(serial) {
    const next = draft.others[serial].find((x) => !draft.serials.includes(x) && !whyNot(items, kind, x));
    if (!next) return;
    last = { serial: next, score: Infinity, at: performance.now() }; // выбор человека не меняем
    replace(serial, next);
  }

  function addKnown(known, { ean, quantity, all, now, fromPhoto }) {
    // Сначала по ошибке попал другой код этой же этикетки: заменяем его.
    if (kind === 'accept' && draft.serials.includes(last.serial) && !parseKnownSerial(last.serial)
      && last.score !== Infinity && now - last.at < 5000 && all.some((c) => c.serial === last.serial)) {
      draft.serials = draft.serials.filter((x) => x !== last.serial);
      delete draft.others[last.serial];
      delete draft.eans[last.serial];
    }
    const serials = known.map((c) => c.serial);
    const box = expandRange(serials, quantity);
    // При отгрузке соседние коробки в кадре не трогаем, берём ту, на которую навели.
    const targets = box ?? (kind === 'accept' ? serials : serials.filter((s) => !whyNot(items, kind, s)).slice(0, 1));
    const fresh = (targets.length ? targets : serials.slice(0, 1)).filter((s) => !draft.serials.includes(s));
    if (!fresh.length) {
      if (fromPhoto) setNote('Этот номер уже в списке');
      return;
    }
    if (box === null && kind !== 'accept' && serials.some((s) => draft.serials.includes(s))) return;
    const good = fresh.filter((s) => !whyNot(items, kind, s));
    if (!good.length) { add(fresh[0]); return; } // покажет причину
    for (const s of good) add(s, ean);
    last = { serial: good.at(-1), score: Infinity, at: now };
    if (box) setNote(`Коробка, ${quantity} шт.: добавлено ${good.length}`);
    else if (quantity > 1) setNote(`Добавлено ${good.length}, но в коробке ${quantity} шт. Покажите камере оба номера диапазона.`, true);
  }

  function onCodes(codes, fromPhoto = false) {
    const now = performance.now();
    const all = rankCodes(codes, items.keys());
    const { ean, quantity } = labelInfo(codes);
    if (!all.length) {
      if (now - last.at < IGNORE_MS || !ean) return;
      const model = findModel('', ean)?.model;
      setNote(fromPhoto ? 'Серийный номер на снимке не читается. Снимите ближе, чтобы этикетка заняла весь кадр.'
        : `${model ? `Вижу ${model}. ` : ''}Ищу серийный номер: наведите линию на его штрихкод и поднесите чуть ближе.`, fromPhoto);
      return;
    }
    const usable = all.filter(({ serial }) => {
      if (fromPhoto || !ignored.has(serial)) return true;
      const active = now - ignored.get(serial) < IGNORE_MS;
      if (active) ignored.set(serial, now); else ignored.delete(serial);
      return !active;
    }).filter(({ serial, known }) => kind !== 'accept' || known || !notSerials.has(serial));

    // Номера по известному шаблону: сомнений нет, остальные коды этикетки не нужны.
    const known = usable.filter((c) => c.known);
    if (all.some((c) => c.known)) {
      if (known.length) addKnown(known, { ean, quantity, all, now, fromPhoto });
      return;
    }
    const fresh = usable.filter(({ serial }) => !draft.serials.includes(serial));

    const listed = all.filter(({ serial }) => draft.serials.includes(serial)).map((c) => c.serial);
    if (listed.length) {
      // Эта коробка уже добавлена. Если с первого взгляда попал не лучший код, исправляем.
      const better = fresh.find((c) => c.score > last.score && !whyNot(items, kind, c.serial));
      if (kind === 'accept' && better && listed.includes(last.serial) && now - last.at < 5000) {
        setOthers(last.serial, fresh.map((c) => c.serial));
        replace(last.serial, better.serial);
        last = { ...better, at: last.at };
        beep(true);
      } else if (listed.length === 1) {
        setOthers(listed[0], fresh.map((c) => c.serial));
        if (fromPhoto) setNote('Этот номер уже в списке');
      }
      return;
    }
    if (!fresh.length) {
      if (fromPhoto) setNote('На снимке нет нового серийного номера.', true);
      return;
    }
    // При отгрузке и списании подходит только номер, который есть на складе.
    const pick = (kind !== 'accept' && fresh.find((c) => !whyNot(items, kind, c.serial))) || fresh[0];
    if (add(pick.serial, ean)) {
      last = { ...pick, at: now };
      setOthers(pick.serial, fresh.map((c) => c.serial));
    }
  }

  function acceptDetails() {
    const counts = {};
    for (const s of draft.serials) { const m = modelOf(s) || 'модель не указана'; counts[m] = (counts[m] ?? 0) + 1; }
    const odd = draft.serials.map((s) => findModel(s, draft.eans[s])?.type).find((t) => t && t !== draft.type);
    return [draft.type, ...Object.entries(counts).map(([m, n]) => `${m}: ${n} шт.`),
      odd && `Внимание: в списке есть ${odd}, проверьте вид товара.`];
  }

  async function confirm() {
    const missing = kind === 'accept' ? !draft.type && 'Выберите вид товара'
      : kind === 'ship' ? (!draft.city.trim() && 'Укажите город') || (!draft.client.trim() && 'Укажите клиента') : '';
    if (missing) { toast(missing); beep(false); scrollTo(0, 0); return; }
    const n = draft.serials.length;
    const details = kind === 'accept' ? acceptDetails() : kind === 'ship' ? [draft.city.trim(), draft.client.trim()] : ['Товар уйдёт с остатков.'];
    if (!await ask({ title: `${action.verb} ${n} шт.?`, lines: [...details, draft.comment.trim()], ok: action.verb, tone: kind }) || closed) return;
    const date = localIso();
    const ops = [...draft.serials].reverse().map((serial) => ({
      id: crypto.randomUUID(), date, kind, serial,
      type: kind === 'accept' ? draft.type : items.get(serial)?.type ?? '',
      model: kind === 'accept' ? modelOf(serial) : items.get(serial)?.model ?? '',
      city: kind === 'ship' ? draft.city.trim() : '',
      client: kind === 'ship' ? draft.client.trim() : '',
      comment: draft.comment.trim(),
      user: settings.user ?? '',
    }));
    store.set('queue', [...queue(), ...ops]);
    if (kind === 'accept') {
      for (const other of Object.values(draft.others).flat()) if (!draft.serials.includes(other)) notSerials.add(other);
      store.set('notSerials', [...notSerials].slice(-1000));
      for (const s of draft.serials) if (draft.eans[s] && modelOf(s)) learnedEans[draft.eans[s]] = modelOf(s);
      store.set('eanModels', learnedEans);
    }
    store.del(draftKey);
    recompute();
    goBack();
    toast(`${action.done}: ${n} шт.`);
    sync();
  }

  // Поля формы
  const field = (label, key, suggestions = []) => {
    const id = `dl-${key}`;
    return h('label', {}, label,
      h('input', { value: draft[key], list: id, autocomplete: 'off', oninput: (e) => { draft[key] = e.target.value; save(); if (key === 'model') render(); } }),
      h('datalist', { id }, suggestions.map((v) => h('option', { value: v }))));
  };
  const used = (key) => [...new Set([...journal, ...queue()].reverse().map((o) => o[key]).filter(Boolean))].slice(0, 100);
  const typeButtons = TYPES.map((t) => h('button', { 'aria-pressed': String(draft.type === t), onclick: () => setType(t) }, icon(t), h('span', {}, t)));
  function setType(t) {
    draft.type = t; save();
    typeButtons.forEach((b, i) => b.setAttribute('aria-pressed', String(TYPES[i] === t)));
  }

  // Камера
  const video = h('video', { muted: true, playsInline: true, onclick: () => scanner?.focus() });
  const tools = h('div', { className: 'tools' });
  const camMsg = h('div', { className: 'msg' }, 'Включаю камеру…');
  const camera = h('div', { className: 'camera off' }, video, camMsg, tools);
  const flash = () => {
    camera.classList.remove('hit');
    void camera.offsetWidth; // перезапускает анимацию
    camera.classList.add('hit');
  };
  const fail = (text) => { camMsg.textContent = text; camMsg.hidden = false; camera.classList.add('off'); };
  async function startCamera() {
    try {
      const s = await startScanner(video, onCodes, fail, store.get('camera', ''));
      if (closed || document.hidden) { s.stop(); return; }
      scanner = s;
      camMsg.hidden = true;
      camera.classList.remove('off');
      if (s.zooms.length > 1) {
        tools.append(h('button', { 'aria-label': 'Увеличение', onclick: async (e) => {
          const b = e.currentTarget;
          const next = s.zooms[(s.zooms.indexOf(s.zoom) + 1) % s.zooms.length];
          try { await s.setZoom(next); b.textContent = `${next}×`; } catch { toast('Увеличение недоступно'); }
        } }, `${s.zoom}×`));
      }
      if (s.nextCamera) {
        tools.append(h('button', { onclick: () => {
          store.set('camera', s.nextCamera);
          stopCamera();
          startCamera();
        } }, 'Другая камера'));
      }
      if (s.hasTorch) {
        let on = false;
        tools.append(h('button', { onclick: async (e) => {
          const b = e.currentTarget;
          try { await s.torch(!on); on = !on; b.textContent = on ? 'Выключить свет' : 'Свет'; } catch { toast('Фонарик недоступен'); }
        } }, 'Свет'));
      }
    } catch (e) {
      console.error(e);
      fail(cameraError(e));
    }
  }
  const stopCamera = () => { scanner?.stop(); scanner = null; tools.replaceChildren(); };
  // iPhone останавливает камеру, когда приложение свёрнуто.
  const onVisible = () => { stopCamera(); if (!document.hidden) startCamera(); };

  // Запасной путь: снимок обычной камерой телефона, у неё всегда есть автофокус.
  const photo = h('input', { type: 'file', accept: 'image/*', capture: 'environment', hidden: true, onchange: async () => {
    const file = photo.files[0];
    if (!file) return;
    setNote('Читаю снимок…');
    try {
      const codes = await readPhoto(file);
      if (closed) return;
      setNote('');
      if (!codes.length) { setNote('На снимке не найден штрихкод. Снимите этикетку ближе и ровнее.', true); beep(false); }
      else onCodes(codes, true);
    } catch (e) {
      console.error(e);
      setNote('Не удалось прочитать снимок', true);
    } finally {
      photo.value = '';
    }
  } });

  const manual = h('input', { autocapitalize: 'characters', autocomplete: 'off', spellcheck: false, enterKeyHint: 'done', onkeydown: (e) => { if (e.key === 'Enter') addManual(); } });
  function addManual() {
    const s = normalizeSerial(manual.value);
    if (!s) return;
    ignored.delete(s);
    notSerials.delete(s);
    lastBad = '';
    if (add(s)) manual.value = '';
  }

  show(kind, action.title,
    kind === 'accept' && h('div', { className: 'seg types', role: 'group', 'aria-label': 'Вид товара' }, typeButtons),
    kind === 'ship' && field('Город', 'city', used('city')),
    kind === 'ship' && field('Клиент', 'client', used('client')),
    camera,
    h('p', { className: 'muted hint' }, 'Наведите линию на серийный номер с 20–30 см. Если мутно, нажмите на изображение.'),
    note, list,
    photo, h('button', { className: 'plain', onclick: () => photo.click() }, icon('photo'), 'Не читается? Сфотографировать'),
    h('div', { className: 'row' }, h('label', {}, 'Серийный номер вручную', manual),
      h('button', { className: 'plain end', onclick: addManual }, 'Добавить')),
    kind === 'accept' && field('Модель, если не определилась сама', 'model', [...new Set([...MODELS.map((m) => m.model), ...used('model')])]),
    field(kind === 'writeoff' ? 'Причина списания (необязательно)' : 'Комментарий (необязательно)', 'comment'),
    h('div', { className: 'dock' }, submit));
  render();
  document.addEventListener('visibilitychange', onVisible);
  cleanup = () => { closed = true; stopCamera(); document.removeEventListener('visibilitychange', onVisible); };
  startCamera();
}

// ---------- Остатки и поиск ----------
function stockScreen(type) {
  let status = 'accept', query = '';
  const list = h('ul');
  const models = h('ul');
  const total = h('p', { className: 'muted', role: 'status' });
  const seg = (label, options, get, set) => {
    const buttons = options.map(([v, text]) => h('button', { 'aria-pressed': String(get() === v), onclick: () => {
      set(v); buttons.forEach((b, i) => b.setAttribute('aria-pressed', String(options[i][0] === v))); render();
    } }, text));
    return h('div', { className: 'chips', role: 'group', 'aria-label': label }, buttons);
  };
  function render() {
    const q = query.trim().toLowerCase(), qs = normalizeSerial(query);
    const found = [...items.values()].reverse().filter((it) =>
      (!type || it.type === type) && (!status || it.kind === status)
      && (!q || it.serial.includes(qs) || `${it.model} ${it.last.city} ${it.last.client}`.toLowerCase().includes(q)));
    const byModel = status === 'accept' && !q ? countModels(items).filter(([t]) => !type || t === type) : [];
    models.replaceChildren(...byModel.map(([t, m, n]) => h('li', { className: 'model' }, h('span', {}, m || `${t}, модель не указана`), h('b', {}, `${n} шт.`))));
    total.textContent = found.length > LIST_LIMIT ? `Найдено: ${found.length}, показаны первые ${LIST_LIMIT}` : `Найдено: ${found.length}`;
    list.replaceChildren(...found.slice(0, LIST_LIMIT).map((it) => h('li', {}, h('details', {},
      h('summary', {}, h('span', { className: 'sn' }, it.serial),
        h('div', { className: 'muted' }, [it.model || it.type, STATUS[it.kind], it.last.city, it.last.client].filter(Boolean).join(' · '))),
      h('div', { className: 'hist' }, it.history.map((o) =>
        h('p', { className: 'muted' }, [when(o.date), KINDS[o.kind], o.city, o.client, o.comment, o.user].filter(Boolean).join(' · '))))))));
  }
  show('stock', 'Остатки',
    h('label', { className: 'find' }, 'Серийный номер, модель, город или клиент', h('input', { type: 'search', oninput: (e) => { query = e.target.value; render(); } })),
    seg('Вид товара', [['', 'Все'], ...TYPES.map((t) => [t, TYPES_PLURAL[t]])], () => type, (v) => { type = v; }),
    seg('Статус', [['accept', 'На складе'], ['ship', 'Отгружены'], ['writeoff', 'Списаны'], ['', 'Все']], () => status, (v) => { status = v; }),
    models, total, list);
  render();
}

// ---------- Настройки ----------
function settingsScreen() {
  const s = settings ?? {};
  const repo = h('input', { value: s.repo ?? '', placeholder: 'имя/sklad-data', autocapitalize: 'none', autocomplete: 'off', spellcheck: false });
  const token = h('input', { type: 'password', value: s.token ?? '', placeholder: 'github_pat_…', autocomplete: 'off' });
  const user = h('input', { value: s.user ?? '', autocomplete: 'off' });
  const note = h('p', { className: 'note bad', role: 'alert' });
  const button = h('button', { className: 'big submit ink', onclick: async () => {
    const next = {
      repo: repo.value.trim().replace(/^https?:\/\/github\.com\//i, '').replace(/(\.git)?\/*$/, ''),
      token: token.value.trim(), user: user.value.trim(),
    };
    if (!/^[\w.-]+\/[\w.-]+$/.test(next.repo)) { note.textContent = 'Укажите репозиторий в виде имя/репозиторий'; return; }
    if (!next.token) { note.textContent = 'Вставьте токен'; return; }
    const moved = settings && settings.repo.toLowerCase() !== next.repo.toLowerCase();
    if (moved && (syncing || queue().length)) { note.textContent = 'Сначала дождитесь отправки операций в текущую базу'; return; }
    button.disabled = true;
    note.textContent = '';
    try {
      const info = await createClient(next).info();
      if (!info.private && !await ask({ title: 'Репозиторий открыт всем', lines: ['Серийные номера и клиенты будут видны посторонним в интернете. Лучше сделать его закрытым (Private).'], ok: 'Всё равно использовать', tone: 'writeoff' })) return;
      if (moved) { journal = []; await saveJournal(); store.del('syncedAt'); recompute(); }
      settings = next;
      store.set('settings', settings);
      navigator.storage?.persist?.();
      goBack();
      sync();
    } catch (e) {
      note.textContent = e.message;
    } finally {
      button.disabled = false;
    }
  } }, 'Проверить и сохранить');

  show('settings', settings ? 'Настройки' : '',
    !settings && h('div', { className: 'welcome' }, logo(), h('h2', {}, 'Склад'), h('p', { className: 'muted' }, 'Подключите базу, чтобы начать учёт.')),
    h('label', {}, 'Репозиторий с базой', repo),
    h('label', {}, 'Токен GitHub', token),
    h('label', {}, 'Ваше имя (попадёт в журнал)', user),
    note, button,
    h('h2', {}, 'Где взять токен'),
    h('ol', {},
      h('li', {}, 'Откройте ', h('a', { href: 'https://github.com/settings/personal-access-tokens/new', target: '_blank', rel: 'noopener' }, 'создание токена на GitHub'), '.'),
      h('li', {}, 'Repository access: Only select repositories, выберите репозиторий с базой.'),
      h('li', {}, 'Permissions: добавьте Contents, доступ Read and write.'),
      h('li', {}, 'Нажмите Generate token и вставьте токен сюда.')),
    h('p', { className: 'muted' }, 'Токен хранится только на этом телефоне и отправляется только в GitHub.'));
}

// ---------- Запуск ----------
journal = await loadJournal();
recompute();
if (history.state?.inner) history.replaceState(null, '');
if (settings) { home(); sync(); } else settingsScreen();
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(console.error);
