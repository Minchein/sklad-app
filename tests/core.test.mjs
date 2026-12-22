import test from 'node:test';
import assert from 'node:assert/strict';
import * as c from '../docs/core.js';

let n = 0;
const op = (kind, serial, extra = {}) => ({
  id: `id${++n}`, date: '2026-12-22T10:00:00+03:00', kind, serial, type: kind === 'accept' ? 'ИБП' : '',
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
  assert.throws(() => c.csvToJournal(c.journalToCsv([]) + 'x,Непонятно,ИБП,1\n'), /строка 2/);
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
