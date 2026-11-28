// D-027: удержанный pull не переписывает журнал каждую минуту.
//
// 28.11 админская вкладка с сохранённым ожиданием `plan` держала pull с 12:50
// до 13:27. Гейт записи был «тот же ключ ИЛИ прошло 60 с», поэтому в книгу
// уходила одинаковую warn-строка раз в минуту — тридцать пять строк подряд, в
// которых настоящие события не читались.
//
// Проверяем само правило: одна запись на смену состояния и тихая отметка не
// чаще получаса.

import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const client = await readFile(new URL("../src/46-relay-client.js", import.meta.url), "utf8");

test("повторная запись удержания гейтится сменой состояния, а не таймером минуты", () => {
  const block = client.slice(
    client.indexOf("if (pending || waiting) {"),
    client.indexOf("relayClient.lastLocalHold = \"\";", client.indexOf("if (pending || waiting) {")),
  );
  assert.ok(block.length > 200, "блок удержания на месте");
  assert.match(block, /relayClient\.lastLocalHold !== holdKey/,
    "запись привязана к смене ключа удержания");
  assert.doesNotMatch(block, /lastHoldReportAt \|\| 0\) >= 60000/,
    "прежний ежеминутный гейт убран");
});

test("долгое удержание оставляет тихую отметку, чтобы не путать с умершей вкладкой", () => {
  assert.match(client, /HOLD_HEARTBEAT_MS = 30 \* 60_000/, "отметка не чаще получаса");
  assert.match(client, /holdHeartbeat: true/, "отметка отличима от первой записи");
  assert.match(client, /level: "info"/, "отметка не поднимает warn");
});

test("текст первой записи сохранён: пульт и тесты опираются на него", () => {
  assert.match(client, /Админская вкладка не опросила очередь Relay/);
  assert.match(client, /Клиент \$\{slotId\} удерживает pull/);
});
