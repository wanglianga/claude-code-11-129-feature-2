// 端到端冒烟：真实浏览器中驱动 React UI，验证发帧、模拟、日志与 IndexedDB 恢复。
// 运行：npm run smoke（需先启动 vite dev，或脚本内部自行处理）
import { chromium } from 'playwright';

const BASE = process.env.SMOKE_URL || 'http://localhost:8099';
const errors = [];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const page = await chromium.launch({ headless: true }).then((b) => b.newPage({ baseURL: BASE }));
page.on('console', (m) => {
  if (m.type() === 'error') errors.push(`console.error: ${m.text()}`);
});
page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));

await page.goto('/');
await page.waitForFunction(() => window.__lab !== undefined);

const getState = () => page.evaluate(() => window.__lab.getState());
const action = (name, ...args) => page.evaluate(([n, a]) => window.__lab.getState()[n](...a), [name, args]);
const scenarioSelect = () => page.locator('.toolbar select').first();

async function loadScenario(id) {
  await scenarioSelect().selectOption(id);
  await sleep(100);
}
async function selectDevice(id) {
  await action('setSelection', { type: 'device', id });
}
async function sendFromHost(hostId, dst, bytes = 10, budget = 8) {
  await selectDevice(hostId);
  await page.locator('input[name="dst"]').fill(dst);
  await page.locator('input[name="bytes"]').fill(String(bytes));
  await page.locator('input[name="budget"]').fill(String(budget));
  await page.getByRole('button', { name: '发送帧' }).click();
  await sleep(50);
}
async function runIdle() {
  await page.locator('.sim-actions').getByRole('button', { name: /跑到静止/ }).click();
  await sleep(200);
}
const host = (s, name) => s.project.devices.find((d) => d.kind === 'host' && d.name === name);
const sw = (s, name) => s.project.devices.find((d) => d.kind === 'switch' && d.name === name);
const kinds = (s) => s.project.logs.map((l) => l.kind);
const recv = (s, id) => s.project.hostRuntime[id].received.length;

// ---------- 场景① 首次未知洪泛（走 UI 发帧表单） ----------
await loadScenario('flood');
let s = await getState();
const h1 = host(s, 'H1'), h2 = host(s, 'H2'), h3 = host(s, 'H3');
await sendFromHost(h1.id, h2.mac);
// 单步几次，确认 SVG 在途帧出现
await page.getByRole('button', { name: /单步/ }).click();
await sleep(80);
const inflightCount = await page.locator('.inflight').count();
if (!(inflightCount >= 1)) throw new Error('单步后画布未出现 SVG 在途帧');
await runIdle();
s = await getState();
if (recv(s, h2.id) !== 1 || recv(s, h3.id) !== 1) throw new Error('场景①：洪泛交付数量不对');
if (!kinds(s).includes('flood') || !kinds(s).includes('learn')) throw new Error('场景①：缺少 flood/learn 日志');
if (s.project.switchRuntime[sw(s, 'SW1').id].table.length !== 1) throw new Error('场景①：学习表应为 1 项');
if (await page.locator('.log-row').count() < 3) throw new Error('场景①：日志表未渲染实际事件');

// ---------- 场景② 学习后单播 ----------
await sendFromHost(h2.id, h1.mac);
await runIdle();
s = await getState();
if (!kinds(s).includes('unicast')) throw new Error('场景②：缺少 unicast 日志');
if (recv(s, h3.id) !== 1) throw new Error('场景②：单播不应再送达 H3');

// ---------- 场景③ 老化再洪泛 ----------
await loadScenario('aging');
s = await getState();
const a1 = host(s, 'H1'), a2 = host(s, 'H2'), a3 = host(s, 'H3');
const swA = sw(s, 'SW1');
await sendFromHost(a1.id, a2.mac);
await runIdle();
s = await getState();
if (s.project.switchRuntime[swA.id].table.length !== 1) throw new Error('场景③：首帧后应有学习项');
await action('runUntil', s.project.now + 30);
s = await getState();
if (!kinds(s).includes('age')) throw new Error('场景③：缺少老化事件');
if (s.project.switchRuntime[swA.id].table.length !== 0) throw new Error('场景③：老化后学习表应清空');
await selectDevice(a1.id);
await sendFromHost(a1.id, a2.mac);
await runIdle();
s = await getState();
if (kinds(s).filter((k) => k === 'flood').length !== 2) throw new Error('场景③：老化后应再次洪泛');
if (recv(s, a3.id) !== 2) throw new Error('场景③：H3 应收到两次洪泛');

// ---------- 场景④ 地址换口 ----------
await loadScenario('move');
s = await getState();
const m1 = host(s, 'H1'), m2 = host(s, 'H2'), swM = sw(s, 'SW1');
await sendFromHost(m1.id, m2.mac);
await runIdle();
const oldLink = s.project.links.find((l) => l.a.deviceId === m1.id || l.b.deviceId === m1.id);
await action('toggleLinkConnected', oldLink.id);
await action('removeLinkById', oldLink.id);
await action('clickPort', m1.id, 0);
await action('clickPort', swM.id, 3);
await sendFromHost(m1.id, m2.mac);
await runIdle();
s = await getState();
if (!kinds(s).includes('move')) throw new Error('场景④：缺少地址移动事件');
const entry = s.project.switchRuntime[swM.id].table.find((e) => e.mac === m1.mac);
if (entry.port !== 3) throw new Error('场景④：学习项应覆盖到端口 3');

// ---------- 场景⑤ 缓冲不足 ----------
await loadScenario('buffer');
s = await getState();
const b1 = host(s, 'H1');
await sendFromHost(b1.id, 'ff:ff:ff:ff:ff:ff');
await runIdle();
s = await getState();
if (!kinds(s).includes('drop-buffer')) throw new Error('场景⑤：缺少缓冲不足整帧丢弃');
if (s.project.switchRuntime[sw(s, 'SW1').id].bufferUsed !== 0) throw new Error('场景⑤：丢弃后缓冲应归零');

// ---------- 场景⑥ 环路预算停止 ----------
await loadScenario('loop');
s = await getState();
const l1 = host(s, 'H1');
await sendFromHost(l1.id, '02:00:00:00:00:99', 10, 5);
await runIdle();
s = await getState();
if (!kinds(s).includes('drop-budget')) throw new Error('场景⑥：缺少预算耗尽丢弃');
const idle = await page.evaluate(() => {
  const st = window.__lab.getState();
  return st.project.inFlight.length === 0 &&
    Object.values(st.project.switchRuntime).every((rt) =>
      rt.sharedQueue.length === 0 && rt.portQueues.every((q) => q.length === 0) &&
      rt.transmitting.every((t) => t === null));
});
if (!idle) throw new Error('场景⑥：环路未在预算耗尽后静止');

// ---------- 队头阻塞对照（经 store 切换两种队列模型） ----------
async function holExperiment(model) {
  await loadScenario('hol');
  s = await getState();
  const swH = sw(s, 'SW1');
  await action('updateSwitch', swH.id, { queueModel: model });
  const sender = host(s, 'Sender'), slow = host(s, 'Hslow'), fast = host(s, 'Hfast');
  await action('sendFrame', slow.id, sender.mac, 10, 8);
  await action('runIdle');
  await action('sendFrame', fast.id, sender.mac, 10, 8);
  await action('runIdle');
  await action('sendFrame', sender.id, slow.mac, 100, 8);
  await action('sendFrame', sender.id, slow.mac, 100, 8);
  await action('sendFrame', sender.id, fast.mac, 100, 8);
  await action('runIdle');
  s = await getState();
  const at = (name) => s.project.hostRuntime[host(s, name).id].received.filter((r) => r.frame.payloadBytes === 100)[0].at;
  return { fast: at('Hfast'), slow: at('Hslow') };
}
const perPort = await holExperiment('per-port');
if (!(perPort.fast < perPort.slow)) throw new Error('队头阻塞：每出口 FIFO 应让快出口先走');
const shared = await holExperiment('shared');
if (!(shared.fast > shared.slow)) throw new Error('队头阻塞：共享 FIFO 应挡住快出口');

// ---------- 拔线：在途帧丢弃、重插不复活 ----------
await loadScenario('flood');
s = await getState();
const f1 = host(s, 'H1'), f2 = host(s, 'H2');
await selectDevice(f1.id);
await sendFromHost(f1.id, f2.mac, 100, 8);
const link = s.project.links.find((l) => l.a.deviceId === f1.id || l.b.deviceId === f1.id);
await action('toggleLinkConnected', link.id);
await runIdle();
s = await getState();
if (recv(s, f2.id) !== 0) throw new Error('拔线：在途帧应被丢弃');
await action('toggleLinkConnected', link.id);
await runIdle();
s = await getState();
if (recv(s, f2.id) !== 0) throw new Error('拔线：重插不应复活旧帧');

// ---------- IndexedDB 工程恢复 ----------
await loadScenario('flood');
s = await getState();
await sendFromHost(host(s, 'H1').id, host(s, 'H2').mac);
await runIdle();
await sleep(600); // 等待自动写入 IndexedDB
const before = await getState();
const snapshot = { now: before.project.now, logs: before.project.logs.length, seq: before.project.nextEventSeq };
await page.reload();
await page.waitForFunction(() => window.__lab !== undefined);
await sleep(300);
const after = await getState();
if (after.project.now !== snapshot.now || after.project.logs.length !== snapshot.logs || after.project.nextEventSeq !== snapshot.seq) {
  throw new Error('IndexedDB 恢复后时钟/日志/事件序号不一致');
}

// ---------- 可靠传送会话：选择重传、确定性故障与仅一次交付 ----------
await loadScenario('reliable');
const relHost = (s) => s.project.devices.filter((d) => d.kind === 'host');
const firstSession = (s) => Object.values(s.project.reliable.sessions)[0];

// 实验 A：无故障基准 —— 3 块、零重传、零乱序峰值、交付一次
await action('runReliableExperiment', 'clean');
await runIdle();
s = await getState();
let st = firstSession(s);
if (st.status !== 'delivered') throw new Error('可靠-基准：会话应交付，实际 ' + st.status);
if (st.dataFrameCount !== 3) throw new Error('可靠-基准：数据帧应为 3（零重传），实际 ' + st.dataFrameCount);
if (st.maxOutOfOrder !== 0) throw new Error('可靠-基准：乱序峰值应为 0');
if (s.project.reliable.deliveries.length !== 1) throw new Error('可靠-基准：应用应只交付一次');
if (s.project.reliable.deliveries[0].content !== 'ABCDEFGHIJ') throw new Error('可靠-基准：交付内容不一致');

// 实验 B：三块窗口只丢首次中间块（data 序次 2 = 块 1 首传，一次性规则）
await action('runReliableExperiment', 'middle-drop');
await runIdle();
s = await getState();
st = firstSession(s);
if (st.status !== 'delivered') throw new Error('可靠-丢中间块：会话应最终交付，实际 ' + st.status);
if (st.dataFrameCount !== 4) throw new Error('可靠-丢中间块：应有 1 次重传（共 4 数据帧），实际 ' + st.dataFrameCount);
if (st.maxOutOfOrder !== 1) throw new Error('可靠-丢中间块：乱序缓存峰值应为 1，实际 ' + st.maxOutOfOrder);
if (s.project.reliable.deliveries.length !== 1) throw new Error('可靠-丢中间块：交付仍只能有一次');
if (!s.project.reliable.events.some((e) => e.kind === 'fault-drop')) throw new Error('可靠-丢中间块：缺少故障丢帧事件');
if (!s.project.reliable.events.some((e) => e.kind === 'data-retransmit')) throw new Error('可靠-丢中间块：缺少重传事件');

// 实验 C：再丢确认帧（ack 序次 1）—— 块 0 重传一次、接收端去重、仍只交付一次
await action('runReliableExperiment', 'ack-drop');
await runIdle();
s = await getState();
st = firstSession(s);
if (st.status !== 'delivered') throw new Error('可靠-丢确认：会话应最终交付，实际 ' + st.status);
if (st.dataFrameCount !== 4) throw new Error('可靠-丢确认：应有 1 次块重传（共 4 数据帧），实际 ' + st.dataFrameCount);
const block0 = st.cache.find((c) => c.seq === 0);
if (!block0 || block0.arrivals !== 2) throw new Error('可靠-丢确认：块 0 应到达 2 次（去重），实际 ' + (block0?.arrivals));
if (s.project.reliable.deliveries.length !== 1) throw new Error('可靠-丢确认：重复块不得重复交付');
if (!st.sender.every((b) => b.acked)) throw new Error('可靠-丢确认：补发确认后所有块都应获确认');

// 实验 D：取消隔离 —— 取消后用相同内容开新会话，旧数据不推进新游标
await action('runReliableExperiment', 'clean');
s = await getState();
const oldCode = firstSession(s).session;
await action('cancelReliable', oldCode);
await runIdle();
const [rh1, rh2] = relHost(await getState());
const createR = await page.evaluate(([a, b]) => {
  const rr = window.__lab.getState().createReliable(a, b, 'ABCDEFGHIJ', { blockSize: 4, windowSize: 3, timeoutMs: 120, maxRetries: 3 });
  return rr;
}, [rh1.id, rh2.id]);
if (!createR || createR === oldCode) throw new Error('可靠-取消：新会话代号必须不同');
await runIdle();
s = await getState();
const oldSt = s.project.reliable.sessions[oldCode];
const newSt = s.project.reliable.sessions[createR];
if (oldSt.status !== 'cancelled' || oldSt.recvBase !== 0) throw new Error('可靠-取消：旧会话游标不应被迟到帧推进');
if (newSt.status !== 'delivered' || newSt.recvBase !== 3) throw new Error('可靠-取消：新会话应独立完成');
if (s.project.reliable.deliveries.length !== 1 || s.project.reliable.deliveries[0].session !== createR) {
  throw new Error('可靠-取消：只有新会话产生一次交付');
}

// 实验 E：刷新恢复 —— 重试次数与计时器随工程持久化，不获额外重试
await action('runReliableExperiment', 'middle-drop');
for (let i = 0; i < 4; i++) await page.getByRole('button', { name: /单步/ }).click();
s = await getState();
const beforeRel = {
  session: firstSession(s).session,
  dataFrames: firstSession(s).dataFrameCount,
  nextSessionSeq: s.project.reliable.nextSessionSeq,
};
await sleep(400);
await page.reload();
await page.waitForFunction(() => window.__lab !== undefined);
await sleep(300);
s = await getState();
const restoredSt = s.project.reliable.sessions[beforeRel.session];
if (!restoredSt) throw new Error('可靠-刷新：会话现场未恢复');
if (s.project.reliable.nextSessionSeq !== beforeRel.nextSessionSeq) throw new Error('可靠-刷新：会话代号计数未保持');
await runIdle();
s = await getState();
const afterSt = s.project.reliable.sessions[beforeRel.session];
if (afterSt.status !== 'delivered') throw new Error('可靠-刷新：恢复后会话应能继续到交付');
if (afterSt.dataFrameCount !== 4) throw new Error('可靠-刷新：重传次数应与不刷新一致（4 数据帧），实际 ' + afterSt.dataFrameCount);

if (errors.length) throw new Error('浏览器控制台错误：\n' + errors.join('\n'));
console.log('SMOKE OK：六场景 + 队头阻塞 + 拔线 + IndexedDB + 可靠会话（基准/丢块/丢ACK/取消隔离/刷新恢复）全部通过，无控制台错误');
await page.context().browser().close();
