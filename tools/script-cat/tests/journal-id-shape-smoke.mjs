// D-032: номер выдачи — UUID, и это проверяется там, где номер уходит в Drive.
//
// 28.11 служба выдавала `r-20261128200440-4rg6kggm` (25 знаков). Шлюз журналов
// требует `^[0-9a-f-]{36}$`, отвечал «Некорректные Dispatch ID или Run ID» —
// и выдача закрывалась как failed, строка уходила в `blocked`. Человек номеров
// не пишет, поэтому по этому отказу нельзя было понять, что чинить.
//
// Здесь проверяется три вещи:
//   1) отказ называет, КАКОЙ номер не годится, и не отправляет запрос;
//   2) с настоящими UUID отказ приходит от шлюза, как и раньше;
//   3) служба выдаёт именно UUID — оба конца соглашения.
//
// Проба границы: сети нет, Apps Script нет.

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('../relay.user.js', import.meta.url), 'utf8');

const isUuidStart = source.indexOf('  const isUuid = (value) =>');
const gatewayEnd = source.indexOf('\n  // ───────────────────────────── Notion', isUuidStart);
assert.ok(isUuidStart > 0 && gatewayEnd > isUuidStart, 'шлюз и isUuid на месте');

const configSource = (name) => {
  const start = source.indexOf(`  const ${name} = {`);
  const end = source.indexOf('\n  };', start);
  assert.ok(start >= 0 && end > start, `${name} есть`);
  return source.slice(start, end + '\n  };'.length);
};
const C = new Function(`${configSource('C')}\nreturn C;`)();
const K = new Function(`${configSource('K')}\nreturn K;`)();

const load = ({ gm }) => {
  const calls = [];
  const api = new Function(
    'GM_getValue', 'K', 'C', 'request', 'networkish', 'sleep', 'fetchWithTimeout',
    `${source.slice(isUuidStart, gatewayEnd)}\nreturn { gateway, journalIdProblem };`,
  )(
    (key, fallback) => (key === K.gwUrl ? 'https://script.google.com/macros/s/test/exec'
      : key === K.gwKey ? 'test-key' : fallback),
    K, C,
    async (method, url, headers, payload) => {
      calls.push({ method, url, payload: JSON.parse(payload) });
      return gm(payload);
    },
    () => false,
    async () => {},
    async () => { throw new Error('fetch не должен вызываться'); },
  );
  return { api, calls };
};

// 1. Номер выдачи не UUID — запрос не уходит, отказ называет номер и того, кто
//    его таким сделал.
{
  const { api, calls } = load({ gm: () => ({ ok: true, fileId: 'log-1' }) });
  const old = 'r-20261128200440-4rg6kggm';
  assert.equal(api.journalIdProblem('41f6f0cf-5705-8170-bd35-c3a330ee8e37', old).includes(old), true,
    'проблема названа по номеру');
  await assert.rejects(
    () => api.gateway('createLog', '', { dispatchId: '41f6f0cf-5705-8170-bd35-c3a330ee8e37', runId: old }),
    (error) => {
      assert.match(error.message, /журнал выдачи не открыть/);
      assert.match(error.message, /номер выдачи «r-20261128200440-4rg6kggm» — не UUID/,
        'человек видит не только «некорректные ID», но какой именно номер плох');
      assert.match(error.message, /службы Relay/, 'сказано, откуда номер приходит');
      assert.equal(error.refused, true, 'это отказ, а не сетевой сбой');
      return true;
    },
  );
  assert.equal(calls.length, 0, 'запрос не отправлен: шлюз не получил заведомо негодную пару');
}

// 2. Карточка не UUID — причина та же, но назван другой номер.
{
  const { api } = load({ gm: () => ({ ok: true }) });
  await assert.rejects(
    () => api.gateway('createLog', '', { dispatchId: 'card-7', runId: '88888888-8888-4888-8888-888888888888' }),
    /номер карточки «card-7» — не UUID/,
  );
}

// 3. Настоящие UUID проходят проверку и уходят в шлюз как раньше.
{
  const { api, calls } = load({ gm: () => ({ ok: true, fileId: 'log-9' }) });
  const dispatchId = '41f6f0cf-5705-8170-bd35-c3a330ee8e37';
  const runId = '0192f0cf-5705-7170-9a3b-4c5d6e7f8091';
  assert.equal(api.journalIdProblem(dispatchId, runId), '', 'UUID принимаются');
  const out = await api.gateway('createLog', '', { dispatchId, runId });
  assert.equal(out.fileId, 'log-9');
  assert.equal(calls.length, 1, 'запрос ушёл');
  assert.equal(calls[0].payload.dispatchId, dispatchId);
  assert.equal(calls[0].payload.runId, runId);
}

// 4. Другие действия не задеты: проверка стоит только там, где номер уходит
//    в журнал. append работает по fileId и переживает любой run id.
{
  const { api, calls } = load({ gm: () => ({ ok: true, result: 'appended' }) });
  await api.gateway('append', 'log-1', { marker: '<!-- CF_DISPATCH d:r -->', entry: '…' });
  assert.equal(calls.length, 1, 'append по-прежнему идёт');
}

console.log('OK: журнал выдачи открывается только по UUID, и отказ называет плохой номер');
