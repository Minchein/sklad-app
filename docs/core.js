// Логика учёта без привязки к экрану и сети. Источник истины — журнал операций,
// остатки всегда вычисляются из него.

import { MODELS, parseKnownSerial } from './models.js';

export const TYPES = ['ИБП', 'Монитор', 'Системный блок'];
export const TYPES_PLURAL = { 'ИБП': 'ИБП', 'Монитор': 'Мониторы', 'Системный блок': 'Системные блоки' };
export const KINDS = { accept: 'Приём', ship: 'Отгрузка', writeoff: 'Списание' };
export const STATUS = { accept: 'На складе', ship: 'Отгружен', writeoff: 'Списан' };

const KIND_BY_NAME = Object.fromEntries(Object.entries(KINDS).map(([k, v]) => [v, k]));
const JOURNAL_HEADER = ['Дата', 'Операция', 'Тип', 'Модель', 'Серийный номер', 'Город', 'Клиент', 'Комментарий', 'Сотрудник', 'ID'];
const ITEMS_HEADER = ['Серийный номер', 'Тип', 'Модель', 'Статус', 'Дата', 'Город', 'Клиент', 'Комментарий'];

const LOOKALIKES = { А: 'A', В: 'B', С: 'C', Е: 'E', Н: 'H', К: 'K', М: 'M', О: 'O', Р: 'P', Т: 'T', Х: 'X', У: 'Y' };

/** Приводит серийный номер к одному виду, чтобы скан и ручной ввод совпадали. */
export function normalizeSerial(raw) {
  return String(raw)
    .replace(/[\u0000-\u001f\u007f\s]+/g, '')
    .toUpperCase()
    .replace(/[АВСЕНКМОРТХУ]/g, (c) => LOOKALIKES[c]);
}

/** Модель из справочника по магазинному штрихкоду или по серийному номеру. */
export function findModel(serial, ean) {
  const code = parseKnownSerial(serial)?.code;
  return (ean && MODELS.find((m) => m.ean === ean)) || (code && MODELS.find((m) => m.code === code)) || null;
}

/** Служебные коды этикетки: магазинный EAN и количество штук в коробке. */
export function labelInfo(codes) {
  const only = (list) => (new Set(list).size === 1 ? list[0] : null);
  return {
    ean: only(codes.filter((c) => /^(EAN13|EAN8|UPC)/.test(c.format)).map((c) => c.text)),
    quantity: Number(only(codes.filter((c) => c.format === 'Code128' && /^\d{1,3}$/.test(c.text)).map((c) => c.text))) || null,
  };
}

/**
 * Коробка с диапазоном номеров «первый → последний». Возвращает все номера, если
 * диапазон совпал с количеством на этикетке, иначе null.
 */
export function expandRange(serials, quantity) {
  if (serials.length !== 2 || !(quantity > 1)) return null;
  const [a, b] = serials.map(parseKnownSerial).sort((x, y) => x?.number - y?.number);
  if (!a || !b || a.prefix !== b.prefix || b.number - a.number + 1 !== quantity) return null;
  return Array.from({ length: quantity }, (_, i) => a.build(a.number + i));
}

const LABELLED = /(?:^|[^A-Z0-9])(?:S\/N|SN|SERIAL(?:[ _-]?(?:NUMBER|NO))?)\.?(?:\s*[:=#]\s*|\s+)([A-Z0-9][A-Z0-9\-\/.]{3,39})/i;
const MAC = /^(?:[0-9A-F]{12}|[0-9A-F]{2}(?:[:-][0-9A-F]{2}){5})$/;

/** Контрольная цифра товарных кодов GTIN (EAN, UPC, ITF-14). */
function isGtin(s) {
  if (!/^(\d{8}|\d{12,14})$/.test(s)) return false;
  const sum = [...s].reverse().reduce((a, d, i) => a + d * (i % 2 ? 3 : 1), 0);
  return sum % 10 === 0;
}

/**
 * Достаёт серийный номер из содержимого кода любого типа и оценивает, насколько он
 * похож на серийный. null, если это заведомо не он (код модели, ссылка, описание).
 */
export function readSerial({ text, format = '' }) {
  if (/^(EAN|UPC|ISBN)/i.test(format)) return null; // одинаков у всех товаров одной модели
  let raw = String(text).trim();
  if (/^Codabar/i.test(format)) raw = raw.replace(/^[A-D](.+)[A-D]$/i, '$1'); // служебные буквы начала и конца
  const gs1 = raw.match(/\(21\)([^()\u001d]+)/); // GS1: поле 21 и есть серийный номер
  if (gs1) return { serial: normalizeSerial(gs1[1]), score: 10 };
  if (/^\(0[12]\)\d{14}/.test(raw)) return null;
  const labelled = raw.match(LABELLED);
  if (labelled) return { serial: normalizeSerial(labelled[1]), score: 10 };
  if (/:\/\/|www\.|[;|\n\r{}?&=]/i.test(raw) || raw.length > 40 || /^(P\/N|PN|MAC|MODEL|EAN)\s*[:=#]/i.test(raw)) return null;
  const s = normalizeSerial(raw);
  if (s.length < 4 || (/^ITF/i.test(format) && isGtin(s))) return null;

  if (parseKnownSerial(s)) return { serial: s, score: 20, known: true };
  if (MODELS.some((m) => m.model === s)) return null;

  let score = 0;
  if (s.length < 6) score -= 3;
  else if (s.length < 8) score -= 1;
  else if (s.length <= 24) score += 2;
  const digits = s.replace(/\D/g, '').length;
  if (digits >= 5) score += 2;
  if (!digits) score -= 4;
  if (/\d{4}$/.test(s)) score += 1;
  if (/[^A-Z0-9-]/.test(s)) score -= 2;
  if (s.includes('-')) score -= 1;
  if (/^1P/.test(s)) score -= 4; // так помечают код детали
  if (MAC.test(s) && /[A-F:]/.test(s)) score -= 6;
  if (isGtin(s)) score -= 3;
  return score <= -2 ? null : { serial: s, score }; // цвет («BLACK»), MAC-адрес и подобное
}

const shape = (s) => s.replace(/\d/g, '9').replace(/[A-Z]/g, 'A');

/** Серийные номера из кадра, самый вероятный первым. known: номера, уже принятые раньше. */
export function rankCodes(codes, known = []) {
  const shapes = new Set([...known].map(shape));
  const best = new Map();
  for (const code of codes) {
    const r = readSerial(code);
    if (!r?.serial) continue;
    if (shapes.has(shape(r.serial))) r.score += 4;
    r.aimed = !!code.aimed;
    if (r.aimed) r.score += 3; // человек навёл на этот код линию
    if (!(best.get(r.serial)?.score >= r.score)) best.set(r.serial, r);
  }
  return [...best.values()].sort((a, b) => b.score - a.score);
}

export function toCsv(rows) {
  return rows
    .map((r) => r.map((v) => {
      const s = String(v ?? '');
      return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    }).join(','))
    .join('\n') + '\n';
}

export function parseCsv(text) {
  const rows = [];
  let row = [], cell = '', quoted = false;
  const s = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted) {
      if (c !== '"') cell += c;
      else if (s[i + 1] === '"') { cell += '"'; i++; }
      else quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else if (c !== '\r') cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.length > 1 || r[0]);
}

export function journalToCsv(ops) {
  return toCsv([JOURNAL_HEADER, ...ops.map((o) =>
    [o.date, KINDS[o.kind], o.type, o.model, o.serial, o.city, o.client, o.comment, o.user, o.id])]);
}

export function csvToJournal(text) {
  const rows = parseCsv(text);
  if (!rows.length) return [];
  const header = rows[0].join();
  const old = header === JOURNAL_HEADER.filter((x) => x !== 'Модель').join(); // журнал первой версии, без модели
  if (!old && header !== JOURNAL_HEADER.join()) {
    throw new Error('Не удалось прочитать operations.csv: обновите приложение или проверьте заголовки столбцов');
  }
  return rows.slice(1).map((r, i) => {
    if (old) r.splice(3, 0, '');
    const kind = KIND_BY_NAME[r[1]];
    if (!kind || !r[4]) throw new Error(`Ошибка в operations.csv, строка ${i + 2}`);
    const [date, , type, model, serial, city = '', client = '', comment = '', user = '', id = ''] = r;
    return { date, kind, type, model, serial, city, client, comment, user, id };
  });
}

/** Состояние каждого серийного номера: последняя операция плюс история. */
export function buildItems(ops) {
  const items = new Map();
  for (const op of ops) applyOp(items, op);
  return items;
}

function applyOp(items, op) {
  const before = items.get(op.serial);
  const history = before?.history ?? [];
  const model = op.model || before?.model || findModel(op.serial)?.model || '';
  history.push(op);
  items.set(op.serial, { serial: op.serial, type: op.type, model, kind: op.kind, last: op, history });
}

/** Причина, по которой операцию нельзя провести, или null. */
export function whyNot(items, kind, serial) {
  const item = items.get(serial);
  if (kind === 'accept') return item?.kind === 'accept' ? 'уже числится на складе' : null;
  if (!item) return 'не найден в базе, сначала примите его на склад';
  if (item.kind === 'ship') {
    const to = [item.last.city, item.last.client].filter(Boolean).join(', ');
    return `уже отгружен${to ? ` (${to})` : ''}`;
  }
  if (item.kind === 'writeoff') return 'уже списан';
  return null;
}

/**
 * Дописывает новые операции в журнал. Повторы (по ID) пропускаются, а операции,
 * невозможные после действий с других телефонов, возвращаются в rejected.
 */
export function mergeOps(journal, incoming) {
  const merged = [...journal];
  const ids = new Set(journal.map((o) => o.id));
  const items = buildItems(journal);
  const added = [], rejected = [];
  for (const op of incoming) {
    if (ids.has(op.id)) continue;
    const reason = whyNot(items, op.kind, op.serial);
    if (reason) { rejected.push({ op, reason }); continue; }
    const full = op.kind === 'accept' ? op : { ...op, type: items.get(op.serial).type, model: items.get(op.serial).model };
    applyOp(items, full);
    merged.push(full);
    added.push(full);
    ids.add(op.id);
  }
  return { journal: merged, items, added, rejected };
}

export function countStock(items) {
  const counts = Object.fromEntries(TYPES.map((t) => [t, 0]));
  for (const it of items.values()) if (it.kind === 'accept') counts[it.type] = (counts[it.type] ?? 0) + 1;
  return counts;
}

/** Сколько на складе по моделям: [[тип, модель, количество], …]. */
export function countModels(items) {
  const counts = new Map();
  for (const it of items.values()) {
    if (it.kind !== 'accept') continue;
    const key = `${it.type}\n${it.model}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts].map(([k, n]) => [...k.split('\n'), n])
    .sort((a, b) => TYPES.indexOf(a[0]) - TYPES.indexOf(b[0]) || a[1].localeCompare(b[1]));
}

export function itemsToCsv(items) {
  const rows = [...items.values()].map((it) =>
    [it.serial, it.type, it.model, STATUS[it.kind], it.last.date, it.last.city, it.last.client, it.last.comment]);
  return toCsv([ITEMS_HEADER, ...rows]);
}

export function summaryMarkdown(items, date) {
  const counts = countStock(items);
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  return `# Остатки на складе

Обновлено: ${date}

| Товар | Количество |
|---|---:|
${Object.entries(counts).map(([t, n]) => `| ${TYPES_PLURAL[t] ?? t} | ${n} |`).join('\n')}
| **Всего** | **${total}** |

| Модель | Товар | Количество |
|---|---|---:|
${countModels(items).map(([t, m, n]) => `| ${(m || 'Не указана').replace(/\|/g, '/')} | ${t} | ${n} |`).join('\n')}

- [items.csv](items.csv): каждый серийный номер и где он сейчас
- [operations.csv](operations.csv): журнал всех операций

\`items.csv\` и этот файл создаются автоматически из журнала.
`;
}

export function commitMessage(ops) {
  const n = {};
  for (const o of ops) n[o.kind] = (n[o.kind] ?? 0) + 1;
  return Object.entries(n).map(([k, c]) => `${KINDS[k]}: ${c} шт.`).join(', ');
}

/** Местное время со смещением, например 2026-12-22T14:05:33+03:00. */
export function localIso(d = new Date()) {
  const p = (n) => String(Math.floor(Math.abs(n))).padStart(2, '0');
  const off = -d.getTimezoneOffset();
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
    + `${off < 0 ? '-' : '+'}${p(off / 60)}:${p(off % 60)}`;
}
