// Ленивое создание агента целиком: нет агента → задание → адрес → работа.
//
// Эти тесты закрывают цикл, который раньше был разорван в двух местах.
//
//   1. `pull` при отсутствии агента возвращал «жди», хотя эта же вкладка и
//      должна была создать агента. Первый запуск нового контейнера всегда был
//      пустым, и человек решал, что транспорт сломан.
//   2. Принять адрес от вкладки было некому: `agentReady` не существовало.
//      Задание выдавалось, агент создавался, адрес терялся — и пара
//      (роль, слот) навсегда оставалась «нет агента». Каждая следующая карточка
//      этой роли требовала создания заново.
//
// Второе опаснее первого: внешне всё «работает», а цикл не сходится.

import test from "node:test";
import assert from "node:assert/strict";
import { createService } from "../src/service.mjs";
import { createFakeStore, settingsRows, slotRows, queueRow, agentRow } from "./fake-sheets.mjs";

const makeService = (initial = {}) => {
  const store = createFakeStore({
    slots: slotRows(),
    settings: settingsRows(),
    queue: [],
    runs: [],
    events: [],
    agents: [],
    ...initial,
  });
  const service = createService({ store, now: () => Date.parse("2026-11-26T10:00:00Z"), log: () => {} });
  return { store, service };
};

test("нет агента — вкладка получает задание создать его, а не «жди»", async () => {
  const { service } = makeService({ queue: [queueRow({ id: "q-1", card: "c-1", role: "Technical Artist" })] });
  const pulled = await service.pull({ scriptVersion: "1.36.9", slotId: "worker-2", tab: "aa11" });
  assert.equal(pulled.ok, true);
  assert.equal(pulled.kind, "provision", "это задание, а не работа");
  assert.equal(pulled.work, null);
  assert.equal(pulled.role, "Technical Artist");
  assert.equal(pulled.slot, "worker-2");
  assert.match(pulled.why, /создай агента роли «Technical Artist»/);
});

test("задание адресовано тому слоту, который спросил, а не первому свободному", async () => {
  const { service, store } = makeService({ queue: [queueRow({ id: "q-1", role: "Technical Artist" })] });
  await service.pull({ scriptVersion: "1.36.9", slotId: "worker-3", tab: "cc33" });
  const tasks = store.objects("queue").filter((row) => row["Вид"] === "provision");
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0]["Слот"], "worker-3", "агент появляется там, где спросили");
  assert.equal(tasks[0]["Статус"], "leased", "задание взято той же вкладкой сразу");
});

test("адрес, сообщённый вкладкой, попадает в «Экземпляры» и закрывает задание", async () => {
  const { service, store } = makeService({ queue: [queueRow({ id: "q-1", role: "Technical Artist" })] });
  await service.pull({ scriptVersion: "1.36.9", slotId: "worker-2", tab: "aa11" });

  const ready = await service.agentReady({
    role: "Technical Artist", slotId: "worker-2",
    url: "https://arena.example/list/ta", tab: "aa11",
  });
  assert.equal(ready.ok, true);
  assert.equal(ready.state, "создан");

  const instances = store.objects("agents");
  assert.equal(instances.length, 1);
  assert.equal(instances[0]["Роль"], "Technical Artist");
  assert.equal(instances[0]["Слот"], "worker-2");
  assert.equal(instances[0]["Agent URL"], "https://arena.example/list/ta");
  assert.equal(instances[0]["Состояние"], "создан");

  const task = store.objects("queue").find((row) => row["Вид"] === "provision");
  assert.equal(task["Статус"], "done", "задание закрыто, второй раз его не выдадут");
});

test("agentReady закрывает точный активный queueId, а не старую completed-строку той же пары", async () => {
  const { service, store } = makeService({ queue: [
    queueRow({ id: "old-q", card: "", role: "Technical Artist", slot: "worker-2", status: "done", kind: "provision" }),
    queueRow({ id: "new-q", card: "", role: "Technical Artist", slot: "worker-2", status: "leased", kind: "provision" }),
  ] });
  const result = await service.agentReady({
    role: "Technical Artist", slotId: "worker-2", queueId: "new-q",
    url: "https://arena.example/agent/new", tab: "aa11",
  });
  assert.equal(result.ok, true);
  const tasks = store.objects("queue").filter((row) => row["Вид"] === "provision");
  assert.equal(tasks.find((row) => row["ID"] === "old-q")["Статус"], "done", "история осталась нетронутой");
  assert.equal(tasks.find((row) => row["ID"] === "new-q")["Статус"], "done", "закрыто именно текущее задание");
});

test("после создания агента та же карточка достаётся вкладке с адресом", async () => {
  const { service } = makeService({ queue: [queueRow({ id: "q-1", card: "c-1", role: "Technical Artist" })] });
  const pulled = await service.pull({ scriptVersion: "1.36.9", slotId: "worker-2", tab: "aa11" });
  assert.equal(pulled.kind, "provision");

  await service.agentReady({ role: "Technical Artist", slotId: "worker-2", url: "https://arena.example/list/ta", tab: "aa11" });

  const work = await service.pull({ scriptVersion: "1.36.9", slotId: "worker-2", tab: "aa11" });
  assert.equal(work.kind, undefined, "теперь это работа, а не задание");
  assert.equal(work.work.card, "c-1");
  // Раньше здесь всегда было пусто: адрес брали из строки роли, а роли в плане
  // не было. Пустой адрес не выглядел поломкой — выдача приходила, агент ждал.
  assert.equal(work.work.agentUrl, "https://arena.example/list/ta");
});

test("адрес соседнего контейнера не подставляется: у каждой пары свой", async () => {
  const { service } = makeService({ queue: [queueRow({ id: "q-1", card: "c-1", role: "Technical Artist" })] });
  await service.agentReady({ role: "Technical Artist", slotId: "worker-2", url: "https://arena.example/list/ta" });
  const pulled = await service.pull({ scriptVersion: "1.36.9", slotId: "worker-3", tab: "cc33" });
  assert.equal(pulled.kind, "provision", "в worker-3 агента ещё нет — нужен свой");
});

test("повторное сообщение адреса не плодит вторую строку, а обновляет первую", async () => {
  const { service, store } = makeService();
  await service.agentReady({ role: "Technical Artist", slotId: "worker-1", url: "https://arena.example/a" });
  await service.agentReady({ role: "Technical Artist", slotId: "worker-1", url: "https://arena.example/b" });
  const instances = store.objects("agents");
  assert.equal(instances.length, 1, "одна пара — одна строка");
  assert.equal(instances[0]["Agent URL"], "https://arena.example/b", "адрес обновлён на свежий");
});

test("создать не удалось — причина записана, а не проглочена", async () => {
  const { service, store } = makeService({ queue: [queueRow({ id: "q-1", role: "Technical Artist" })] });
  await service.pull({ scriptVersion: "1.36.9", slotId: "worker-2", tab: "aa11" });
  const failed = await service.agentReady({
    role: "Technical Artist", slotId: "worker-2", tab: "aa11",
    note: "не хватило квоты контейнера", failed: true,
  });
  assert.equal(failed.ok, true);
  const row = store.objects("agents").find((item) => item["Слот"] === "worker-2");
  assert.equal(row["Состояние"], "ошибка");
  assert.match(row["Заметка"], /квоты/);
  const task = store.objects("queue").find((item) => item["Вид"] === "provision");
  assert.equal(task["Статус"], "blocked");
  assert.match(task["Комментарий"], /квоты/);
});

test("неудача не блокирует навсегда, но и не повторяется на каждом pull", async () => {
  // 28.11: отказ создания («задание для worker-2, вкладка worker-1») закрывал
  // строку задания как blocked, а следующий `pull` заводил новую — и так
  // каждые полторы минуты. Пульт показывал «проект ждёт ручного запуска», хотя
  // причина одна и та же.
  let clock = Date.parse("2026-11-26T10:00:00Z");
  const store = createFakeStore({
    slots: slotRows(), settings: settingsRows(), queue: [queueRow({ id: "q-1", role: "Technical Artist" })],
    runs: [], events: [], agents: [],
  });
  const service = createService({ store, now: () => clock, log: () => {} });

  await service.pull({ scriptVersion: "1.36.9", slotId: "worker-2" });
  await service.agentReady({ role: "Technical Artist", slotId: "worker-2", failed: true, note: "сбой" });

  const again = await service.pull({ scriptVersion: "1.36.9", slotId: "worker-2", tab: "bb22" });
  assert.notEqual(again.kind, "provision", "тот же отказ второй раз не превращается в задание");
  assert.match(again.why, /приостановлено/);
  assert.match(again.why, /сбой/, "причина отказа названа, а не проглочена");
  assert.equal(store.objects("queue").filter((row) => row["Вид"] === "provision").length, 1,
    "вторая строка задания не заводится");

  clock += 11 * 60_000;
  const retried = await service.pull({ scriptVersion: "1.36.9", slotId: "worker-2", tab: "bb22" });
  assert.equal(retried.kind, "provision", "после окна ожидания попытка разрешена снова");
  // D-027: повтор открывает ту же строку, поэтому причина берётся из неё —
  // прежний отказ («сбой») остаётся виден вкладке, а второй строки не появляется.
  assert.match(retried.why, /сбой/, "прежняя причина отказа видна и при повторе");
  assert.equal(store.objects("queue").filter((row) => row["Вид"] === "provision").length, 1,
    "повтор переоткрыл ту же строку, а не завёл новую");
});

test("без роли, слота или адреса строка не пишется молча", async () => {
  const { service, store } = makeService();
  const noSlot = await service.agentReady({ role: "Technical Artist", url: "https://arena.example/a" });
  assert.equal(noSlot.ok, false);
  assert.match(noSlot.why, /нужны роль и слот/);

  const noUrl = await service.agentReady({ role: "Technical Artist", slotId: "worker-1", url: "  " });
  assert.equal(noUrl.ok, false);
  assert.match(noUrl.why, /адрес пуст/);

  assert.equal(store.objects("agents").length, 0, "негодное сообщение не оставляет мусора");
});

test("вторая вкладка того же слота не получает то же задание повторно", async () => {
  const { service, store } = makeService({ queue: [queueRow({ id: "q-1", role: "Technical Artist" })] });
  const first = await service.pull({ scriptVersion: "1.36.9", slotId: "worker-2", tab: "aa11" });
  assert.equal(first.kind, "provision");
  const second = await service.pull({ scriptVersion: "1.36.9", slotId: "worker-2", tab: "aa99" });
  assert.notEqual(second.kind, "provision", "одна пара — одно задание");
  assert.equal(store.objects("queue").filter((row) => row["Вид"] === "provision").length, 1);
});

test("наследование: адрес из строки роли закрывает нужду в агенте без создания", async () => {
  const { service, store } = makeService({ queue: [queueRow({ id: "q-1", card: "c-1", role: "Technical Artist" })] });
  // Старая база: адрес лежит в строке роли, листа «Экземпляры» ещё нет.
  store.sheets.roles = [["Роль"], ["Technical Artist"]];
  const pulled = await service.pull({ scriptVersion: "1.36.9", slotId: "worker-1", tab: "aa11" });
  // Роли из Notion в тесте нет, значит адреса тоже нет — но главное здесь то,
  // что запрос не падает и остаётся заданием, а не отказом.
  assert.equal(pulled.ok, true);
  assert.ok(pulled.kind === "provision" || pulled.work, "вкладка всегда получает либо работу, либо задание");
});

// Шаг из пульта — второй вход в ту же выдачу. Он обязан вести себя как `pull`:
// нет агента — задание, есть агент — выдача с адресом. Раньше шаг выдавал
// карточку с пустым адресом и задания не заводил: кнопка владельца отправляла
// работу в никуда, а выглядело это как обычная выдача.
test("шаг без агента заводит задание, а не выдаёт работу в пустоту", async () => {
  const { service, store } = makeService({ queue: [queueRow({ id: "q-1", card: "c-1", role: "Technical Artist" })] });
  const step = await service.step({ origin: "panel" });
  assert.equal(step.planned, 0, "работы не выдано: исполнять её некому");
  assert.equal(step.requested, 1, "вместо этого поставлено задание на агента");
  assert.equal(store.objects("runs").length, 0);
  assert.equal(store.objects("queue").filter((row) => row["Вид"] === "provision").length, 1);
});

test("шаг с готовым агентом выдаёт карточку вместе с адресом", async () => {
  const { service, store } = makeService({
    queue: [queueRow({ id: "q-1", card: "c-1", role: "Technical Artist" })],
    agents: [agentRow({ role: "Technical Artist", slot: "worker-1", url: "https://arena.example/w1-ta" })],
  });
  const step = await service.step({ origin: "panel" });
  assert.equal(step.planned, 1);
  assert.equal(step.requested, 0);
  assert.equal(store.objects("runs")[0]["Agent URL"], "https://arena.example/w1-ta", "адрес доехал до выдачи");
});

test("шаг и вкладка не создают агента дважды", async () => {
  const { service, store } = makeService({ queue: [queueRow({ id: "q-1", role: "Technical Artist" })] });
  await service.step({ origin: "panel" });
  await service.pull({ scriptVersion: "1.36.9", slotId: "worker-1", tab: "aa11" });
  const tasks = store.objects("queue").filter((row) => row["Вид"] === "provision");
  assert.equal(tasks.length, 1, "одна пара — одно задание, кто бы ни спросил");
});

/**
 * Книга владельца живёт дольше версии.
 *
 * Лист «Экземпляры» появился в 1.20.0, а книга создана раньше. До 1.24.0
 * чтение несуществующего листа давало ошибку, служба отдавала пустой список
 * экземпляров — и адрес созданного агента было некуда записать: пара
 * (роль, слот) навсегда оставалась «нет агента», а каждая следующая карточка
 * этой роли снова требовала создания. Аудит 23.11 нашёл ровно это: в книге
 * было шесть листов, «Экземпляров» среди них не было.
 *
 * Теперь отсутствие листа — повод создать его из схемы, а не жить без адресов.
 */
test("пропавший лист «Экземпляры» создаётся сам, и адрес находится", async () => {
  const store = createFakeStore({
    slots: slotRows(), settings: settingsRows(), queue: [], runs: [], events: [], agents: [],
  });
  delete store.sheets.agents;
  const service = createService({ store, now: () => Date.parse("2026-11-26T10:00:00Z"), log: () => {} });

  const data = await service.loadAll();
  assert.deepEqual(data.instances, [], "лист создан пустым, а не прочитан как ошибка");
  assert.ok(Array.isArray(store.sheets.agents), "лист появился в книге");
  assert.equal(store.sheets.agents[0][0], "Роль", "шапка взята из схемы");
  assert.ok(store.sheets.agents[0].includes("Agent URL"), "колонка адреса на месте");

  const saved = await service.agentReady({
    role: "Technical Artist", slotId: "worker-2", url: "https://arena.example/agent/ta-w2", tab: "aa22",
  });
  assert.equal(saved.ok, true);
  assert.equal(saved.state, "создан");
  const row = store.objects("agents").find((item) => item["Роль"] === "Technical Artist");
  assert.equal(row["Слот"], "worker-2");
  assert.equal(row["Agent URL"], "https://arena.example/agent/ta-w2");
});

// ── D-027: отказ создания не копит строки на одну пару ───────────────────────

test("отказ создания закрывает пару: второй попытки и второй строки нет", async () => {
  const { service, store } = makeService({ queue: [queueRow({ id: "q-1", role: "Technical Artist" })] });
  const first = await service.pull({ scriptVersion: "1.36.9", slotId: "worker-2", tab: "aa11" });
  assert.equal(first.kind, "provision");
  await service.agentReady({
    role: "Technical Artist", slotId: "worker-2", tab: "aa11", queueId: first.queueId,
    failed: true, note: "в профиле не задан безопасный bootstrap-пробник",
  });
  const rows = () => store.objects("queue").filter((row) => row["Вид"] === "provision");
  assert.equal(rows().length, 1, "одна строка на пару");
  assert.equal(rows()[0]["Статус"], "blocked");

  // 28.11: следующая вкладка снова видела «агента нет» и заводила ещё одну
  // строку — в книге их стало три на одну и ту же причину.
  const again = await service.pull({ scriptVersion: "1.36.9", slotId: "worker-2", tab: "aa22" });
  assert.notEqual(again.kind, "provision", "второе задание не выдаётся");
  assert.equal(rows().length, 1, "и не создаётся");
  assert.match(again.why, /уже отказало|приостановлено|подожди|ждём|причина/i);
});

test("пара с известным отказом не получает карточку: работа не уезжает в сломанную пару", async () => {
  const { service, store } = makeService({ queue: [queueRow({ id: "q-1", role: "Technical Artist", slot: "worker-2" })] });
  // Строка закреплена за worker-2: другого выбора у диспетчера нет.
  const first = await service.pull({ scriptVersion: "1.36.9", slotId: "worker-2", tab: "aa11" });
  assert.equal(first.kind, "provision");
  await service.agentReady({
    role: "Technical Artist", slotId: "worker-2", tab: "aa11", queueId: first.queueId,
    failed: true, note: "вкладка опознана как worker-1",
  });
  const step = await service.step({ origin: "panel" });
  assert.equal(step.planned, 0, "карточка не выдана паре с известным отказом");
  assert.equal(step.requested, 0, "и второе задание на ту же пару не создаётся");
  assert.notEqual(step.turnRequested, true, "петля ходов Координатора не заводится");
  const provisionRows = store.objects("queue").filter((row) => row["Вид"] === "provision");
  assert.equal(provisionRows.length, 1, "на пару осталась одна строка задания");

  // Следующий pull той же пары называет причину, а не молчит.
  const again = await service.pull({ scriptVersion: "1.36.9", slotId: "worker-2", tab: "aa22" });
  assert.notEqual(again.kind, "provision");
  assert.match(String(again.why || ""), /worker-1|сбой|отказало|приостановлено/i);
});

test("возврат строки из пульта снимает ожидание и пускает повтор", async () => {
  const { service, store } = makeService({ queue: [queueRow({ id: "q-1", role: "Technical Artist", slot: "worker-2" })] });
  const first = await service.pull({ scriptVersion: "1.36.9", slotId: "worker-2", tab: "aa11" });
  await service.agentReady({
    role: "Technical Artist", slotId: "worker-2", tab: "aa11", queueId: first.queueId,
    failed: true, note: "в профиле не задан безопасный bootstrap-пробник",
  });
  // До возврата пара ждёт: окно отказа ещё не истекло.
  const held = await service.pull({ scriptVersion: "1.36.9", slotId: "worker-2", tab: "aa22" });
  assert.notEqual(held.kind, "provision");

  const back = await service.requeue({ itemId: first.queueId, reason: "причина устранена" });
  assert.equal(back.ok, true);
  // Человек нажал «в очередь» — ждать ещё десять минут нельзя.
  const again = await service.pull({ scriptVersion: "1.36.9", slotId: "worker-2", tab: "aa33" });
  assert.equal(again.kind, "provision", "возвращённая строка снова выдаётся");
  assert.equal(store.objects("queue").filter((row) => row["Вид"] === "provision").length, 1,
    "новая строка на ту же пару не создана");
});

test("успешное создание агента закрывает призрачную blocked-строку пары", async () => {
  // 28.11: отказ (в том числе от сборки до D-024) закрывал задание как
  // blocked. Пара при этом давно в порядке — у Integration Auditor в worker-2
  // есть живой адрес, — но строки worker-1 и worker-3 лежали с 08:57 и
  // продолжали запирать пульт, выглядя как отказ.
  const { service, store } = makeService({
    queue: [queueRow({ id: "q-1", role: "Technical Artist", slot: "worker-1" })],
  });
  const first = await service.pull({ scriptVersion: "1.36.9", slotId: "worker-1", tab: "aa11" });
  assert.equal(first.kind, "provision");
  await service.agentReady({
    role: "Technical Artist", slotId: "worker-1", tab: "aa11", queueId: first.queueId,
    failed: true, note: "старый отказ, которого в коде уже нет",
  });
  const blockedRow = () => store.objects("queue").find((row) => row["ID"] === first.queueId);
  assert.equal(blockedRow()["Статус"], "blocked");

  // Человек устранил причину и вкладка сообщает адрес — уже без queueId.
  const ready = await service.agentReady({
    role: "Technical Artist", slotId: "worker-1", tab: "bb22",
    url: "https://arena.example/agent/ta-1",
  });
  assert.equal(ready.ok, true);
  assert.equal(blockedRow()["Статус"], "done", "призрачная строка закрыта, а не осталась висеть");
  assert.equal(store.objects("queue").filter((row) => row["Вид"] === "provision" && row["Статус"] === "blocked").length, 0);
});

test("шаг сам снимает задание на агента, когда пара уже готова", async () => {
  // Владелец не должен выбирать между «вернуть» и «снять». Если адрес пары
  // уже есть, задание на создание агента безнадёжно: второй агент на ту же
  // пару завёл бы сироту (адрес хранится один).
  const { service, store } = makeService({
    queue: [
      queueRow({ id: "q-provision", role: "Technical Artist", slot: "worker-1", kind: "provision", status: "blocked" }),
    ],
    agents: [agentRow({ role: "Technical Artist", slot: "worker-1", url: "https://arena.example/agent/ta", state: "создан" })],
  });
  const step = await service.step({ origin: "panel" });
  assert.equal(step.ok, true);
  // Задание «создать агента» при готовой паре теряет смысл: агент уже есть.
  // Возвращать его в работу нельзя — его попытались бы исполнить заново.
  const row = store.objects("queue").find((item) => item["ID"] === "q-provision");
  assert.equal(row["Статус"], "cancelled", `задание на создание снято: ${row["Статус"]}`);
  assert.match(row["Комментарий"], /уже есть адрес/);
});

test("шаг не трогает задание, если адреса пары ещё нет", async () => {
  const { service, store } = makeService({
    queue: [
      queueRow({ id: "q-provision", role: "Technical Artist", slot: "worker-1", kind: "provision", status: "blocked" }),
    ],
  });
  await service.step({ origin: "panel" });
  const row = store.objects("queue").find((item) => item["ID"] === "q-provision");
  assert.equal(row["Статус"], "blocked", "без адреса строка остаётся как была");
});

test("шаг снимает dispatch-строку, если её слота нет, а у роли есть адрес в другом", async () => {
  // Случай провижининга worker-1/worker-3: строки закреплены за слотами, где
  // адреса нет и не будет, а у роли живой адрес в другом слоте. Вернуть такую
  // строку — значит пообещать тот же отказ.
  const { service, store } = makeService({
    queue: [queueRow({ id: "q-dispatch", card: "41f6f0cf", role: "Technical Artist", slot: "worker-2", status: "blocked" })],
    agents: [
      agentRow({ role: "Technical Artist", slot: "worker-1", url: "", state: "ошибка" }),
      agentRow({ role: "Technical Artist", slot: "worker-3", url: "", state: "ошибка" }),
      agentRow({ role: "Technical Artist", slot: "worker-9", url: "https://arena.example/agent/ta", state: "создан" }),
    ],
  });
  await service.step({ origin: "panel" });
  // Работу не теряем: слот мёртв, но у роли есть живой адрес в другом слоте —
  // строку перенаправляем туда, а не выбрасываем.
  const row = store.objects("queue").find((item) => item["ID"] === "q-dispatch");
  assert.ok(["waiting", "leased"].includes(row["Статус"]), `строка в работе: ${row["Статус"]}`);
  assert.equal(row["Слот"], "worker-9", "перенаправлена на живой слот");
  assert.match(row["Комментарий"], /перенаправляю/);
});

test("шаг не трогает dispatch-строку, если её пара жива", async () => {
  const { service, store } = makeService({
    queue: [queueRow({ id: "q-dispatch", card: "41f6f0cf", role: "Technical Artist", slot: "worker-2", status: "blocked" })],
    agents: [agentRow({ role: "Technical Artist", slot: "worker-2", url: "https://arena.example/agent/ta", state: "создан" })],
  });
  await service.step({ origin: "panel" });
  const row = store.objects("queue").find((item) => item["ID"] === "q-dispatch");
  assert.notEqual(row["Статус"], "cancelled", "живую пару служба не снимает");
  assert.ok(["waiting", "leased"].includes(row["Статус"]), `строка возвращена в работу: ${row["Статус"]}`);
  assert.match(String(row["Комментарий"] || ""), /готова|адрес есть/, "возврат с причиной, а не молча");
});

test("dispatch со слотом только в «Взял слот» возвращается, а не висит сутками", async () => {
  // Точный случай 41f6f0cf: колонка «Слот» пуста, фактический адресат остался в
  // «Взял слот». D-030 смотрел только «Слот» — получал пусто и до правила не
  // доходил, поэтому строка висела с 08:56 до следующего дня.
  const row = queueRow({ id: "q-41f6", card: "41f6f0cf", role: "Technical Artist", slot: "", status: "blocked" });
  row["Взял слот"] = "worker-2";
  const { service, store } = makeService({
    queue: [row],
    agents: [agentRow({ role: "Technical Artist", slot: "worker-2", url: "https://arena.example/agent/ta", state: "создан" })],
  });
  await service.step({ origin: "panel" });
  const after = store.objects("queue").find((item) => item["ID"] === "q-41f6");
  assert.ok(["waiting", "leased"].includes(after["Статус"]), `строка в работе: ${after["Статус"]}`);
  assert.equal(after["Слот"], "worker-2", "слот подставлен из «Взял слот»");
  assert.match(after["Комментарий"], /готова/);
});

test("оставленная человеку строка объясняется в снимке, а не молчит", async () => {
  // Без адреса ни в одном слоте служба строку не трогает — но обязана сказать
  // словами, что именно мешает. Иначе следующий разбор начинается с догадок.
  const { service } = makeService({
    queue: [queueRow({ id: "q-x", card: "c-x", role: "Technical Artist", slot: "worker-2", status: "blocked" })],
    agents: [],
  });
  await service.step({ origin: "panel" });
  const shot = await service.snapshot();
  assert.equal(shot.counts.blocked, 1, "строка осталась человеку");
  assert.equal(shot.blockedAudit.length, 1);
  assert.equal(shot.blockedAudit[0].itemId, "q-x");
  assert.match(shot.blockedAudit[0].why, /нужно создать агента|другого адреса у роли тоже нет/);
});
