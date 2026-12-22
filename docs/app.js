import { TYPES, TYPES_PLURAL, KINDS, STATUS, normalizeSerial, csvToJournal, journalToCsv, mergeOps, whyNot, countStock, localIso } from './core.js';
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
function show(name, title, ...content) {
  cleanup?.();
  cleanup = null;
  screen = name;
  app.replaceChildren(
    h('header', {},
      name !== 'home' && settings && h('button', { className: 'back', onclick: goBack }, '‹ Назад'),
      h('h1', {}, title),
      name === 'home' && h('button', { onclick: () => go(settingsScreen) }, 'Настройки')),
    h('main', {}, ...content));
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
  let status = syncedAt ? `Сохранено в базе, ${when(syncedAt)}` : 'База ещё не загружена';
  if (waiting) status = `Ждут отправки в базу: ${waiting} шт.`;
  if (syncing) status = 'Обмен с базой…';

  show('home', 'Склад',
    h('div', { className: 'counts' }, TYPES.map((t) =>
      h('button', { onclick: () => go(stockScreen, t) }, h('b', {}, counts[t]), h('span', {}, TYPES_PLURAL[t])))),
    rejected.length > 0 && h('div', { className: 'alert', role: 'alert' },
      h('b', {}, 'Не записано в базу'),
      rejected.map(({ op, reason }) => h('p', {}, `${KINDS[op.kind]}, ${op.serial}: ${reason}`)),
      h('button', { className: 'plain', onclick: () => { store.del('rejected'); home(); } }, 'Понятно')),
    Object.entries(ACTIONS).map(([kind, a]) =>
      h('button', { className: `big ${kind}`, onclick: () => go(operationScreen, kind) }, a.title)),
    h('button', { className: 'plain', onclick: () => go(stockScreen, '') }, 'Поиск и остатки'),
    h('div', { className: 'row' },
      h('div', {}, h('p', { className: 'muted' }, status), syncError && h('p', { className: 'note bad' }, syncError)),
      h('button', { className: 'plain', onclick: sync, disabled: syncing }, 'Обновить')));
}

// ---------- Приём, отгрузка, списание ----------
function operationScreen(kind) {
  const action = ACTIONS[kind];
  const draftKey = `draft.${kind}`;
  const draft = { type: '', city: '', client: '', comment: '', serials: [], ...store.get(draftKey, {}) };
  const ignored = new Set(); // коды с этикетки, которые человек не выбрал (модель, MAC и т. п.)
  let scanner = null, closed = false, lastBad = '';
  const save = () => store.set(draftKey, draft);

  const note = h('p', { className: 'note', role: 'status' });
  const setNote = (text, bad) => { note.textContent = text; note.className = `note${bad ? ' bad' : ''}`; };
  const list = h('ul');
  const chooser = h('div', { className: 'panel', hidden: true });
  const submit = h('button', { className: `big submit ${kind}`, onclick: confirm });

  function render() {
    const n = draft.serials.length;
    list.replaceChildren(...draft.serials.map((s) => {
      const type = kind !== 'accept' && items.get(s)?.type;
      return h('li', { className: 'row' },
        h('div', {}, h('div', { className: 'sn' }, s), type && h('div', { className: 'muted' }, type)),
        h('button', { className: 'x', 'aria-label': `Убрать ${s}`, onclick: () => {
          draft.serials = draft.serials.filter((x) => x !== s);
          ignored.clear();
          ignored.add(s); // иначе камера тут же добавит его обратно
          save(); render(); setNote('');
        } }, 'Убрать'));
    }));
    submit.textContent = n ? `${action.verb}: ${n} шт.` : 'Отсканируйте товар';
    submit.disabled = !n;
  }

  function add(serial) {
    if (draft.serials.includes(serial)) { setNote(`${serial} уже в списке`); return false; }
    const reason = whyNot(items, kind, serial);
    if (reason) {
      setNote(`${serial}: ${reason}`, true);
      if (lastBad !== serial) beep(false);
      lastBad = serial;
      return false;
    }
    draft.serials.unshift(serial);
    lastBad = '';
    save(); render(); beep(true);
    setNote(`Добавлен ${serial}`);
    return true;
  }

  function onCodes(raw) {
    const all = [...new Set(raw.map(normalizeSerial))].filter(Boolean);
    const codes = all.filter((s) => !ignored.has(s) && !draft.serials.includes(s));
    if (!codes.length) return;
    // При отгрузке и списании подходят только номера, которые есть на складе.
    const fit = codes.filter((s) => !whyNot(items, kind, s));
    // Товар из кадра уже в списке, остальное на этикетке: модель и прочие коды.
    if (kind !== 'accept' && !fit.length && all.length > codes.length) return;
    if (codes.length === 1) add(codes[0]);
    else if (kind !== 'accept' && fit.length === 1) add(fit[0]);
    else if (kind !== 'accept' && !fit.length) { setNote(`Нет на складе: ${codes.join(', ')}`, true); if (lastBad !== codes.join()) beep(false); lastBad = codes.join(); }
    else choose(kind === 'accept' ? codes : fit);
  }

  function choose(codes) {
    scanner?.pause();
    beep(true);
    const close = () => { chooser.hidden = true; scanner?.resume(); };
    const boxes = codes.map((s) => h('input', { type: 'checkbox', value: s, onchange: () => { ok.disabled = !boxes.some((b) => b.checked); } }));
    const ok = h('button', { className: 'big submit navy', disabled: true, onclick: () => {
      for (const b of boxes) if (b.checked) add(b.value); else ignored.add(b.value);
      close();
    } }, 'Добавить выбранные');
    chooser.replaceChildren(
      h('h2', {}, 'В кадре несколько кодов. Где серийный номер?'),
      h('p', { className: 'muted' }, 'Обычно он подписан S/N или Serial.'),
      h('ul', {}, codes.map((s, i) => h('li', {}, h('label', {}, boxes[i], h('span', { className: 'sn' }, s))))),
      ok,
      h('button', { className: 'plain', onclick: close }, 'Сканировать заново'));
    chooser.hidden = false;
    chooser.scrollIntoView({ block: 'nearest' });
  }

  function confirm() {
    const missing = kind === 'accept' ? !draft.type && 'Выберите вид товара'
      : kind === 'ship' ? (!draft.city.trim() && 'Укажите город') || (!draft.client.trim() && 'Укажите клиента') : '';
    if (missing) { toast(missing); beep(false); scrollTo(0, 0); return; }
    const n = draft.serials.length;
    const details = kind === 'accept' ? `Вид товара: ${draft.type}` : kind === 'ship' ? `${draft.city.trim()}, ${draft.client.trim()}` : 'Товар уйдёт с остатков.';
    if (!window.confirm(`${action.title}: ${n} шт.\n${details}`)) return;
    const date = localIso();
    const ops = [...draft.serials].reverse().map((serial) => ({
      id: crypto.randomUUID(), date, kind, serial,
      type: kind === 'accept' ? draft.type : items.get(serial)?.type ?? '',
      city: kind === 'ship' ? draft.city.trim() : '',
      client: kind === 'ship' ? draft.client.trim() : '',
      comment: draft.comment.trim(),
      user: settings.user ?? '',
    }));
    store.set('queue', [...queue(), ...ops]);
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
      h('input', { value: draft[key], list: id, autocomplete: 'off', oninput: (e) => { draft[key] = e.target.value; save(); } }),
      h('datalist', { id }, suggestions.map((v) => h('option', { value: v }))));
  };
  const used = (key) => [...new Set([...journal, ...queue()].reverse().map((o) => o[key]).filter(Boolean))].slice(0, 100);
  const typeButtons = TYPES.map((t) => h('button', { 'aria-pressed': String(draft.type === t), onclick: () => {
    draft.type = t; save();
    typeButtons.forEach((b, i) => b.setAttribute('aria-pressed', String(TYPES[i] === t)));
  } }, t));

  // Камера
  const video = h('video', { muted: true, playsInline: true, onclick: () => scanner?.focus() });
  const tools = h('div', { className: 'tools' });
  const camMsg = h('div', { className: 'msg' }, 'Включаю камеру…');
  const camera = h('div', { className: 'camera off' }, video, camMsg, tools);
  const fail = (text) => { camMsg.textContent = text; camMsg.hidden = false; camera.classList.add('off'); };
  async function startCamera() {
    try {
      const s = await startScanner(video, onCodes, fail, store.get('camera', ''));
      if (closed || document.hidden) { s.stop(); return; }
      scanner = s;
      if (!chooser.hidden) s.pause();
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
      ignored.clear();
      if (!codes.length) { setNote('На снимке не найден штрихкод. Снимите этикетку ближе и ровнее.', true); beep(false); }
      else if (codes.every((c) => draft.serials.includes(normalizeSerial(c)))) setNote('Этот номер уже в списке');
      else onCodes(codes);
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
    lastBad = '';
    if (add(s)) manual.value = '';
  }

  show(kind, action.title,
    kind === 'accept' && h('div', { className: 'seg', role: 'group', 'aria-label': 'Вид товара' }, typeButtons),
    kind === 'ship' && field('Город', 'city', used('city')),
    kind === 'ship' && field('Клиент', 'client', used('client')),
    camera,
    h('p', { className: 'muted' }, 'Держите телефон в 20–30 см от этикетки. Нажмите на изображение, чтобы навести резкость.'),
    photo, h('button', { className: 'plain', onclick: () => photo.click() }, 'Не читается? Сфотографировать'),
    note, chooser,
    h('div', { className: 'row' }, h('label', {}, 'Серийный номер вручную', manual),
      h('button', { className: 'plain', style: 'align-self:end;min-height:50px', onclick: addManual }, 'Добавить')),
    list,
    field(kind === 'writeoff' ? 'Причина списания (необязательно)' : 'Комментарий (необязательно)', 'comment'),
    submit);
  render();
  document.addEventListener('visibilitychange', onVisible);
  cleanup = () => { closed = true; stopCamera(); document.removeEventListener('visibilitychange', onVisible); };
  startCamera();
}

// ---------- Остатки и поиск ----------
function stockScreen(type) {
  let status = 'accept', query = '';
  const list = h('ul');
  const total = h('p', { className: 'muted', role: 'status' });
  const seg = (label, options, get, set) => {
    const buttons = options.map(([v, text]) => h('button', { 'aria-pressed': String(get() === v), onclick: () => {
      set(v); buttons.forEach((b, i) => b.setAttribute('aria-pressed', String(options[i][0] === v))); render();
    } }, text));
    return h('div', { className: 'seg four', role: 'group', 'aria-label': label }, buttons);
  };
  function render() {
    const q = query.trim().toLowerCase(), qs = normalizeSerial(query);
    const found = [...items.values()].reverse().filter((it) =>
      (!type || it.type === type) && (!status || it.kind === status)
      && (!q || it.serial.includes(qs) || `${it.last.city} ${it.last.client}`.toLowerCase().includes(q)));
    total.textContent = found.length > LIST_LIMIT ? `Найдено: ${found.length}, показаны первые ${LIST_LIMIT}` : `Найдено: ${found.length}`;
    list.replaceChildren(...found.slice(0, LIST_LIMIT).map((it) => h('li', {}, h('details', {},
      h('summary', {}, h('span', { className: 'sn' }, it.serial),
        h('div', { className: 'muted' }, [it.type, STATUS[it.kind], it.last.city, it.last.client].filter(Boolean).join(' · '))),
      h('div', { className: 'hist' }, it.history.map((o) =>
        h('p', { className: 'muted' }, [when(o.date), KINDS[o.kind], o.city, o.client, o.comment, o.user].filter(Boolean).join(' · '))))))));
  }
  show('stock', 'Остатки',
    h('label', {}, 'Серийный номер, город или клиент', h('input', { type: 'search', oninput: (e) => { query = e.target.value; render(); } })),
    seg('Вид товара', [['', 'Все'], ...TYPES.map((t) => [t, TYPES_PLURAL[t]])], () => type, (v) => { type = v; }),
    seg('Статус', [['accept', 'На складе'], ['ship', 'Отгружены'], ['writeoff', 'Списаны'], ['', 'Все']], () => status, (v) => { status = v; }),
    total, list);
  render();
}

// ---------- Настройки ----------
function settingsScreen() {
  const s = settings ?? {};
  const repo = h('input', { value: s.repo ?? '', placeholder: 'имя/sklad-data', autocapitalize: 'none', autocomplete: 'off', spellcheck: false });
  const token = h('input', { type: 'password', value: s.token ?? '', placeholder: 'github_pat_…', autocomplete: 'off' });
  const user = h('input', { value: s.user ?? '', autocomplete: 'off' });
  const note = h('p', { className: 'note bad', role: 'alert' });
  const button = h('button', { className: 'big submit navy', onclick: async () => {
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
      if (!info.private && !window.confirm('Этот репозиторий открыт всем в интернете: серийные номера и клиенты будут видны посторонним. Всё равно использовать?')) return;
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

  show('settings', 'Настройки',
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
