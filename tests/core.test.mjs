import test from 'node:test';
import assert from 'node:assert/strict';
import * as c from '../docs/core.js';

let n = 0;
const op = (kind, serial, extra = {}) => ({
  id: `id${++n}`, date: '2026-12-22T10:00:00+03:00', kind, serial, type: kind === 'accept' ? 'ИБП' : '', model: '',
  city: '', client: '', comment: '', user: '', ...extra,
});

test('серийный номер: регистр, пробелы, кириллица', () => {
  assert.equal(c.normalizeSerial(' as12 34\u001d'), 'AS1234');
  assert.equal(c.normalizeSerial('СН-77а'), 'CH-77A');
});

test('журнал переживает запись в CSV и чтение', () => {
  const ops = [op('accept', '00123'), op('ship', '00123', { type: 'ИБП', city: 'Пермь', client: 'ООО "Ромашка", филиал', comment: 'строка\nвторая' })];
  assert.deepEqual(c.csvToJournal(c.journalToCsv(ops)), ops);
  assert.deepEqual(c.csvToJournal('\uFEFF' + c.journalToCsv(ops).replace(/\n(?!вторая)/g, '\r\n')), ops);
});

test('испорченный журнал не читается молча', () => {
  assert.throws(() => c.csvToJournal('a,b\n1,2\n'), /заголовки/);
  assert.throws(() => c.csvToJournal(c.journalToCsv([]) + 'x,Непонятно,ИБП,,1\n'), /строка 2/);
});

test('приём, отгрузка, списание и возврат', () => {
  const r = c.mergeOps([], [op('accept', 'A'), op('accept', 'B', { type: 'Монитор' }), op('accept', 'C', { type: 'Монитор' }), op('ship', 'A'), op('writeoff', 'B')]);
  assert.equal(r.rejected.length, 0);
  assert.deepEqual(c.countStock(r.items), { 'ИБП': 0, 'Монитор': 1, 'Системный блок': 0 });
  assert.equal(r.journal[4].type, 'Монитор'); // тип берётся со склада
  const back = c.mergeOps(r.journal, [op('accept', 'A')]);
  assert.equal(c.countStock(back.items)['ИБП'], 1);
  assert.equal(back.items.get('A').history.length, 3);
});

test('невозможные операции отклоняются', () => {
  const r = c.mergeOps([], [op('accept', 'A'), op('accept', 'A'), op('ship', 'X'), op('ship', 'A', { city: 'Уфа', client: 'К' }), op('ship', 'A'), op('writeoff', 'A')]);
  assert.deepEqual(r.rejected.map((x) => x.reason), [
    'уже числится на складе', 'не найден в базе, сначала примите его на склад', 'уже отгружен (Уфа, К)', 'уже отгружен (Уфа, К)']);
});

test('повторная отправка не создаёт дублей', () => {
  const ops = [op('accept', 'A')];
  const r = c.mergeOps(c.mergeOps([], ops).journal, ops);
  assert.equal(r.journal.length, 1);
  assert.equal(r.added.length + r.rejected.length, 0);
});

test('дата со смещением', () => {
  const d = new Date('2026-12-22T10:00:05Z');
  assert.match(c.localIso(d), /^2026-12-2\dT\d\d:\d\d:05[+-]\d\d:\d\d$/);
  assert.equal(new Date(c.localIso(d)).getTime(), d.getTime());
});

test('серийный номер достаётся из кодов разных типов', () => {
  const sn = (text, format) => c.readSerial({ text, format })?.serial ?? null;
  assert.equal(sn('(01)04601234567893(21)AB12345', 'Code128'), 'AB12345');
  assert.equal(sn('https://example.com/r?model=X1&sn=Q7788123', 'QRCode'), 'Q7788123');
  assert.equal(sn('MODEL: X1\nS/N: ZX-99812\nMAC: 001122AABBCC', 'QRCode'), 'ZX-99812');
  assert.equal(sn('SN12345678', 'Code128'), 'SN12345678');
  assert.equal(sn('https://example.com/support', 'QRCode'), null);
  assert.equal(sn('A9300456123B', 'Codabar'), '9300456123');
  assert.equal(sn('4006381333931', 'EAN13'), null);
  assert.equal(sn('14006381333938', 'ITF'), null);
});

test('из нескольких кодов выбирается серийный номер', () => {
  const top = (list, known) => c.rankCodes(list.map((x) => (typeof x === 'string' ? { text: x, format: 'Code128' } : x)), known)[0].serial;
  assert.equal(top(['SMT1500I', 'AS2134567890']), 'AS2134567890');
  assert.equal(top(['001A2B3C4D5E', '210-AXYZ', 'CN0V7G2H']), 'CN0V7G2H');
  assert.equal(top(['LS24F350FHIXCI', '0ZLNHTMK400123']), '0ZLNHTMK400123');
  assert.equal(top(['B0C1D2E3F4A5', '1P20XW001RT', 'PF3ABCDE']), 'PF3ABCDE');
  assert.equal(top(['AB1234567', 'XK77-1'], ['QW55-9']), 'AB1234567');
  assert.equal(top(['AB1234567', { text: '7XK2J53', format: 'Code39', aimed: true }], ['8YL3K64']), '7XK2J53');
});

test('журнал первой версии без модели читается', () => {
  const [o] = c.csvToJournal('Дата,Операция,Тип,Серийный номер,Город,Клиент,Комментарий,Сотрудник,ID\nd,Приём,ИБП,2601011961234L,,,,Иван,7\n');
  assert.deepEqual([o.model, o.serial, o.user, o.id], ['', '2601011961234L', 'Иван', '7']);
  assert.equal(c.buildItems([o]).get(o.serial).model, 'PTL-2K-LCD');
});

test('модель: по EAN, по номеру, сохраняется при отгрузке', () => {
  assert.equal(c.findModel('2601012961234L').model, 'PTL-3K-LCD');
  assert.equal(c.findModel('ZZ12345', '6901102013018').model, 'PT-1K-LCD');
  assert.equal(c.findModel('ZZ12345'), null);
  const r = c.mergeOps([], [op('accept', 'ZZ12345', { model: 'X-5' }), op('ship', 'ZZ12345')]);
  assert.equal(r.journal[1].model, 'X-5');
  assert.deepEqual(c.countModels(c.mergeOps([], [op('accept', '2601011961234L'), op('accept', 'Q1234')]).items), [['ИБП', '', 1], ['ИБП', 'PTL-2K-LCD', 1]]);
});

test('этикетка: цвет и количество не серийные номера, шаблон важнее всего', () => {
  const codes = [['1', 'Code128'], ['BLACK', 'Code128'], ['4870207652045', 'EAN13']].map(([text, format]) => ({ text, format, aimed: true }));
  assert.deepEqual(c.rankCodes(codes), []);
  assert.deepEqual(c.labelInfo(codes), { ean: '4870207652045', quantity: 1 });
  assert.equal(c.rankCodes([{ text: 'AS2134567890', format: 'Code128', aimed: true }, { text: '2601011961234L', format: 'Code128' }])[0].serial, '2601011961234L');
});

test('диапазон номеров на коробке', () => {
  assert.deepEqual(c.expandRange(['2601011460012L', '2601011460009L'], 4), ['2601011460009L', '2601011460010L', '2601011460011L', '2601011460012L']);
  assert.equal(c.expandRange(['2601011460009L', '2601011460012L'], 2), null);
  assert.equal(c.expandRange(['2601011460009L', '2601011960010L'], 2), null);
  assert.equal(c.expandRange(['2601011460009L'], 2), null);
});
