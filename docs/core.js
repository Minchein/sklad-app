// Логика учёта без привязки к экрану и сети. Источник истины — журнал операций,
// остатки всегда вычисляются из него.

export const TYPES = ['ИБП', 'Монитор', 'Системный блок'];
export const TYPES_PLURAL = { 'ИБП': 'ИБП', 'Монитор': 'Мониторы', 'Системный блок': 'Системные блоки' };
export const KINDS = { accept: 'Приём', ship: 'Отгрузка', writeoff: 'Списание' };
export const STATUS = { accept: 'На складе', ship: 'Отгружен', writeoff: 'Списан' };

const KIND_BY_NAME = Object.fromEntries(Object.entries(KINDS).map(([k, v]) => [v, k]));
const JOURNAL_HEADER = ['Дата', 'Операция', 'Тип', 'Серийный номер', 'Город', 'Клиент', 'Комментарий', 'Сотрудник', 'ID'];
const ITEMS_HEADER = ['Серийный номер', 'Тип', 'Статус', 'Дата', 'Город', 'Клиент', 'Комментарий'];

const LOOKALIKES = { А: 'A', В: 'B', С: 'C', Е: 'E', Н: 'H', К: 'K', М: 'M', О: 'O', Р: 'P', Т: 'T', Х: 'X', У: 'Y' };

/** Приводит серийный номер к одному виду, чтобы скан и ручной ввод совпадали. */
export function normalizeSerial(raw) {
  return String(raw)
    .replace(/[\u0000-\u001f\u007f\s]+/g, '')
    .toUpperCase()
    .replace(/[АВСЕНКМОРТХУ]/g, (c) => LOOKALIKES[c]);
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
    [o.date, KINDS[o.kind], o.type, o.serial, o.city, o.client, o.comment, o.user, o.id])]);
}

export function csvToJournal(text) {
  const rows = parseCsv(text);
  if (!rows.length) return [];
  if (rows[0].join() !== JOURNAL_HEADER.join()) {
    throw new Error('Файл operations.csv изменён вручную: не совпадают заголовки столбцов');
  }
  return rows.slice(1).map((r, i) => {
    const kind = KIND_BY_NAME[r[1]];
    if (!kind || !r[3]) throw new Error(`Ошибка в operations.csv, строка ${i + 2}`);
    const [date, , type, serial, city = '', client = '', comment = '', user = '', id = ''] = r;
    return { date, kind, type, serial, city, client, comment, user, id };
  });
}

/** Состояние каждого серийного номера: последняя операция плюс история. */
export function buildItems(ops) {
  const items = new Map();
  for (const op of ops) applyOp(items, op);
  return items;
}

function applyOp(items, op) {
  const history = items.get(op.serial)?.history ?? [];
  history.push(op);
  items.set(op.serial, { serial: op.serial, type: op.type, kind: op.kind, last: op, history });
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
    const full = op.kind === 'accept' ? op : { ...op, type: items.get(op.serial).type };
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

export function itemsToCsv(items) {
  const rows = [...items.values()].map((it) =>
    [it.serial, it.type, STATUS[it.kind], it.last.date, it.last.city, it.last.client, it.last.comment]);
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
