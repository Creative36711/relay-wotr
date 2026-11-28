// D-032: номер выдачи, который даёт служба, — UUID.
//
// 28.11 служба выдавала `r-20261128200440-4rg6kggm`. Этот номер уходит в три
// места, и все три хотят UUID:
//
//   1. карточка Notion — поле «Run ID» (его потом читает агент и сверяет маркер);
//   2. шлюз журналов — `createLog(dispatchId, runId)`, иначе «Некорректные
//      Dispatch ID или Run ID» и выдача падает;
//   3. вкладка — доказательство доставки по чату и сверка маркера ответа
//      (`isUuid(expect.runId)`), иначе ответ агента не принимается никогда.
//
// Проба держит оба конца: формат того, что служба пишет в книгу, и то, что он
// совпадает с форматом, который проверяет вкладка.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createService } from '../src/service.mjs';
import { makeRun, newRunId, uuidv7, parseQueue } from '../src/queue.mjs';
import { createFakeStore, settingsRows, slotRows, queueRow } from './fake-sheets.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

test('новый Run ID — UUID и растёт по времени', () => {
  const early = newRunId(Date.parse('2026-11-28T20:00:00Z'));
  const late = newRunId(Date.parse('2026-11-28T20:00:01Z'));
  assert.match(early, UUID, 'это UUID: его принимает и шлюз, и вкладка');
  assert.match(late, UUID);
  assert.ok(late > early, 'время в префиксе: порядок выдач в книге остаётся по времени');
  assert.equal(early.slice(14, 15), '7', 'версия 7 — время внутри номера, а не только случайность');
});

test('свои миллисекунды не сталкиваются: хвост различается', () => {
  const at = Date.parse('2026-11-28T20:00:00Z');
  const ids = new Set(Array.from({ length: 50 }, () => uuidv7(at)));
  assert.equal(ids.size, 50, 'пятьдесят выдач в одну миллисекунду — пятьдесят разных номеров');
});

test('выдача службы: в книгу уходит UUID, а не r-…', async () => {
  // Не «makeRun сам по себе», а тот же путь, что на бою: строка очереди →
  // pull → запись в «Выдачи». Иначе проба осталась бы зелёной, даже если
  // формат поменяют в обход makeRun.
  const store = createFakeStore({
    slots: slotRows(), settings: settingsRows(), events: [], agents: [], runs: [],
    queue: [queueRow({ id: 'q-1', card: '41f6f0cf-5705-8170-bd35-c3a330ee8e37', role: 'Integration Auditor', slot: 'worker-2' })],
    agents: [['Integration Auditor', 'worker-2', 'https://arena.example/ia', 'создан', '', '', '', '']],
  });
  const service = createService({ store, now: () => Date.parse('2026-11-28T20:00:00Z'), log: () => {} });
  const pulled = await service.pull({ scriptVersion: "1.39.0", slotId: 'worker-2', tab: 'aa11' });
  assert.equal(pulled.ok, true);
  assert.ok(pulled.work, `работа выдана: ${pulled.why || ''}`);
  const issue = store.objects('runs')[0];
  assert.match(issue['Run ID'], UUID, 'в «Выдачи» лежит UUID');
  assert.equal(pulled.work.runId, issue['Run ID'], 'вкладке уехал тот же номер');
});

test('карточка из отчёта: номер выдачи годится для журнала и для маркера', () => {
  const runId = newRunId(Date.parse('2026-11-28T20:04:40Z'));
  // Шлюз журналов: /^[0-9a-f-]{36}$/ — ровно 36 знаков, дефисы и hex.
  assert.match(runId, /^[0-9a-f-]{36}$/i, 'createLog примет номер');
  assert.equal(runId.length, 36, 'длина журнального номера');
  // Вкладка: isUuid для маркера ответа и доказательства доставки.
  assert.match(runId, UUID, 'isUuid(expect.runId) пройдёт');
  // Карточка: id строки «Запросов» — отдельный UUID и он не подменяется
  // номером выдачи (это разные вещи, и смешать их значило бы снова получить
  // «битый id» в адресе записи).
  const card = '41f6f0cf-5705-8170-bd35-c3a330ee8e37';
  const row = parseQueue([queueRow({ id: 'q-41f6', card, role: 'Integration Auditor' })])[0];
  assert.equal(row['Карточка'], card, 'id карточки — UUID, его не трогаем');
  assert.notEqual(runId, card, 'номер выдачи не совпадает с номером карточки');
});
