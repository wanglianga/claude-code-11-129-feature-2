import { describe, expect, it } from 'vitest';
import { engineOf, createProject, makeHost, makeLink, makeSwitch, addDevice, addLink } from '../project';
import { Engine } from '../engine';
import { Project } from '../types';
import { sha256Text } from './sha256';
import {
  assembleAndVerify,
  buildManifest,
  checkBlockAgainstManifest,
  decodePdu,
  encodePdu,
  splitIntoChunks,
} from './protocol';
import { ReliableManager } from './manager';
import {
  FaultDirection,
  FrameReliableMeta,
  ReliableTransport,
  ReliableTransportRequest,
  SessionState,
} from './types';

const RATE = 10; // 字节/毫秒
const PROP = 1;
// 实测教学拓扑下数据 PDU（约 130B）经主机→交换机→主机的往返时延约 60~75ms，
// 基准超时取 120ms 保证无故障时不误触发重传；故障实验再按需缩短。
const BASE_TIMEOUT = 120;

/** 两台主机经一台交换机互联的最小教学拓扑 */
function twoHostProject(): Project {
  const p = createProject('可靠会话测试');
  const sw = makeSwitch('SW1', 400, 200, { portCount: 4, bufferCapacity: 64, agingMs: 100000 });
  const h1 = makeHost('H1', 100, 150, 1);
  const h2 = makeHost('H2', 700, 150, 2);
  [sw, h1, h2].forEach((d) => addDevice(p, d));
  addLink(p, makeLink({ deviceId: h1.id, port: 0 }, { deviceId: sw.id, port: 0 }, RATE, PROP));
  addLink(p, makeLink({ deviceId: h2.id, port: 0 }, { deviceId: sw.id, port: 1 }, RATE, PROP));
  return p;
}

function hosts(p: Project) {
  const [h1, h2] = p.devices.filter((d) => d.kind === 'host');
  return { h1: h1.id, h2: h2.id };
}

function addFault(
  eng: Engine,
  direction: FaultDirection,
  sendOrder: number,
  action: 'drop' | 'duplicate' | 'delay',
  extra: { once?: boolean; delayMs?: number; session?: string } = {},
) {
  eng.reliable.addFault({
    session: extra.session ?? '',
    direction,
    sendOrder,
    action,
    delayMs: extra.delayMs ?? 0,
    once: extra.once ?? false,
  });
}

function sessionOf(p: Project, code: string): SessionState {
  return p.reliable.sessions[code];
}

function openSession(eng: Engine, p: Project, message: string, opts: Partial<{ blockSize: number; windowSize: number; timeoutMs: number; maxRetries: number }> = {}) {
  const { h1, h2 } = hosts(p);
  const r = eng.reliable.createSession(h1, h2, message, {
    blockSize: 4,
    windowSize: 3,
    timeoutMs: BASE_TIMEOUT,
    maxRetries: 3,
    ...opts,
  });
  expect(r.ok).toBe(true);
  if (!r.ok) throw new Error(r.error);
  return r.session;
}

const MSG3 = 'ABCDEFGHIJ'; // 10 字节，块长 4 → 3 块（4/4/2）

describe('SHA-256 已知答案与分块/清单', () => {
  it('SHA-256 与标准摘要一致', () => {
    expect(sha256Text('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(sha256Text('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });

  it('按正块长顺序分块，序号从 0 开始，覆盖全部字节', () => {
    expect(splitIntoChunks(MSG3, 4)).toEqual(['ABCD', 'EFGH', 'IJ']);
    expect(splitIntoChunks('x', 4)).toEqual(['x']);
    expect(() => splitIntoChunks('a', 0)).toThrow();
    expect(() => splitIntoChunks('', 4)).toThrow();
  });

  it('多字节字符不会被切成非法 UTF-8，重组后字节数守恒', () => {
    const msg = '中文可靠传输测试abc'; // 含 3 字节汉字
    const chunks = splitIntoChunks(msg, 5);
    expect(chunks.join('')).toBe(msg);
    const manifest = buildManifest(msg, chunks);
    expect(manifest.totalBlocks).toBe(chunks.length);
    expect(manifest.totalBytes).toBe(new TextEncoder().encode(msg).length);
  });

  it('清单校验拒绝坏块号、坏长度、坏摘要，冲突内容无法通过核对', () => {
    const chunks = splitIntoChunks(MSG3, 4);
    const manifest = buildManifest(MSG3, chunks);
    expect(checkBlockAgainstManifest(manifest, { seq: 0, content: 'ABCD', length: 4, blockHash: manifest.blocks[0].hash }).ok).toBe(true);
    expect(checkBlockAgainstManifest(manifest, { seq: 9, content: 'ABCD', length: 4 }).ok).toBe(false);
    expect(checkBlockAgainstManifest(manifest, { seq: 0, content: 'ABCE', length: 4 }).ok).toBe(false);
    expect(checkBlockAgainstManifest(manifest, { seq: 0, content: 'ABC', length: 3 }).ok).toBe(false);
    const bad = assembleAndVerify(manifest, ['ABCD', 'EFGH', 'XX']);
    expect(bad.ok).toBe(false);
    const good = assembleAndVerify(manifest, chunks);
    expect(good.ok).toBe(true);
    if (good.ok) expect(good.content).toBe(MSG3);
  });

  it('PDU 编解码带协议前缀，普通文本不会被误判', () => {
    const pdu = { kind: 'data' as const, session: 'RS0001', seq: 2, content: 'IJ' };
    const { text } = encodePdu(pdu);
    expect(decodePdu(text)?.seq).toBe(2);
    expect(decodePdu('hello world')).toBeNull();
  });
});

describe('可靠会话端到端：无故障基准', () => {
  it('三块消息一次交付、仅交付一次，内容与摘要一致', () => {
    const p = twoHostProject();
    const eng = engineOf(p);
    const code = openSession(eng, p, MSG3);
    eng.runUntilIdle();

    const st = sessionOf(p, code);
    expect(st.status).toBe('delivered');
    expect(st.dataFrameCount).toBe(3); // 无重传
    expect(st.maxOutOfOrder).toBe(0);
    expect(p.reliable.deliveries).toHaveLength(1);
    expect(p.reliable.deliveries[0].content).toBe(MSG3);
    expect(st.sender.every((b) => b.acked)).toBe(true);
    expect(eng.isIdle).toBe(true);
  });

  it('每次新建会话代号都不同，序号不回绕', () => {
    const p = twoHostProject();
    const eng = engineOf(p);
    const a = openSession(eng, p, MSG3);
    eng.runUntilIdle();
    const b = openSession(eng, p, MSG3);
    eng.runUntilIdle();
    expect(a).not.toBe(b);
    expect(p.reliable.nextSessionSeq).toBe(3);
  });

  it('接收窗口不会把残缺文本当完整消息：收齐前无交付', () => {
    const p = twoHostProject();
    const eng = engineOf(p);
    const code = openSession(eng, p, MSG3);
    // 只跑到前两个数据块到达
    for (let i = 0; i < 60 && sessionOf(p, code).recvBase < 2; i++) eng.step();
    expect(p.reliable.deliveries).toHaveLength(0);
    eng.runUntilIdle();
    expect(p.reliable.deliveries).toHaveLength(1);
  });
});

describe('实验一：三块窗口只丢首次中间块（数据方向序次 2 = 块 1 首传）', () => {
  function run(faulted: boolean) {
    const p = twoHostProject();
    const eng = engineOf(p);
    if (faulted) addFault(eng, 'data', 2, 'drop');
    const code = openSession(eng, p, MSG3, { windowSize: 3 });
    eng.runUntilIdle();
    return { p, st: sessionOf(p, code) };
  }

  it('对照重传数、乱序占用与完成时刻', () => {
    const base = run(false);
    const lost = run(true);

    // 重传数：基准 0 次，丢中间块后块 1 重传 1 次
    expect(base.st.dataFrameCount - 3).toBe(0);
    expect(lost.st.dataFrameCount - 3).toBe(1);
    // 乱序占用：块 2 先缓存等待块 1，峰值 1 块；基准为 0
    expect(base.st.maxOutOfOrder).toBe(0);
    expect(lost.st.maxOutOfOrder).toBe(1);
    // 完成时刻：故障实验晚于基准（多等一个超时周期）
    expect(lost.st.deliveredAt!).toBeGreaterThan(base.st.deliveredAt!);
    // 两种方式都完成相同消息，且都只交付一次
    expect(lost.st.status).toBe('delivered');
    expect(base.p.reliable.deliveries).toHaveLength(1);
    expect(lost.p.reliable.deliveries).toHaveLength(1);
    expect(lost.p.reliable.deliveries[0].content).toBe(MSG3);
    // 重传帧确实重新进入交换机队列（有独立帧号档案）
    const reliableDataFrames = lost.p.sentFrames.filter((f) => f.frame.reliable?.pduKind === 'data');
    expect(reliableDataFrames).toHaveLength(4);
  });
});

describe('实验二：丢确认帧后的重复块去重', () => {
  it('ACK 序次 1（块 0 的确认）丢失：超时重传一次，接收端去重，应用仍只交付一次', () => {
    const p = twoHostProject();
    const eng = engineOf(p);
    addFault(eng, 'ack', 1, 'drop');
    const code = openSession(eng, p, MSG3);
    eng.runUntilIdle();

    const st = sessionOf(p, code);
    expect(st.status).toBe('delivered');
    expect(st.dataFrameCount).toBe(4); // 3 首传 + 块 0 重传 1 次
    expect(st.cache.find((c) => c.seq === 0)?.arrivals).toBe(2); // 重复块被记录但不重复交付
    expect(p.reliable.deliveries).toHaveLength(1);
    expect(p.reliable.deliveries[0].content).toBe(MSG3);
    // 确认补发后所有块最终都获确认
    expect(st.sender.every((b) => b.acked)).toBe(true);
  });

  it('故障 duplicate 产生重放副本：接收端 arrivals 增加但交付仍只有一次，重放不再二次命中规则', () => {
    const p = twoHostProject();
    const eng = engineOf(p);
    addFault(eng, 'data', 2, 'duplicate');
    const code = openSession(eng, p, MSG3);
    eng.runUntilIdle();

    const st = sessionOf(p, code);
    expect(st.status).toBe('delivered');
    expect(st.cache.find((c) => c.seq === 1)?.arrivals).toBe(2);
    expect(p.reliable.deliveries).toHaveLength(1);
    // 重放帧与原始帧都在发帧档案中
    expect(p.sentFrames.filter((f) => f.frame.reliable?.pduKind === 'data').length).toBeGreaterThanOrEqual(4);
    // 重放副本不二次命中：故障规则 hits 仅 1
    expect(p.reliable.faults[0].hits).toBe(1);
  });

  it('故障 delay 只推迟到达时刻，不造成重传或重复交付', () => {
    const p = twoHostProject();
    const eng = engineOf(p);
    addFault(eng, 'data', 2, 'delay', { delayMs: 20 });
    const code = openSession(eng, p, MSG3);
    eng.runUntilIdle();
    const st = sessionOf(p, code);
    expect(st.status).toBe('delivered');
    expect(st.dataFrameCount).toBe(3);
    expect(p.reliable.deliveries).toHaveLength(1);
    expect(p.reliable.events.some((e) => e.kind === 'fault-delay')).toBe(true);
  });
});

describe('重试上限与会话失败', () => {
  it('maxRetries=0 且首传被丢：立即失败，保留未确认范围，不宣布成功', () => {
    const p = twoHostProject();
    const eng = engineOf(p);
    addFault(eng, 'data', 2, 'drop'); // 块 1 首传
    const code = openSession(eng, p, MSG3, { maxRetries: 0, timeoutMs: 100 });
    eng.runUntilIdle();

    const st = sessionOf(p, code);
    expect(st.status).toBe('failed');
    expect(st.failedUnacked).toContain(1);
    expect(st.failReason).toBeTruthy();
    expect(p.reliable.deliveries.filter((d) => d.session === code)).toHaveLength(0);
    // 失败后计时器全部解除，网络能够静止
    expect(eng.reliable.nextTimerTime()).toBeNull();
    expect(eng.isIdle).toBe(true);
  });

  it('maxRetries=1 时块可重传一次；第二次再丢才失败，首次发送不计重试', () => {
    const p = twoHostProject();
    const eng = engineOf(p);
    // 块 1：首传序次 2 被丢，第一次重传取得序次 4（块 2 首传占用 3、ACK 不占数据序次）
    addFault(eng, 'data', 2, 'drop');
    addFault(eng, 'data', 4, 'drop');
    const code = openSession(eng, p, MSG3, { maxRetries: 1, timeoutMs: 100 });
    eng.runUntilIdle();
    const st = sessionOf(p, code);
    expect(st.status).toBe('failed');
    expect(st.sender[1].attempts).toBe(2); // 1 次首传 + 1 次重试
    expect(st.failedUnacked).toContain(1);
  });
});

describe('握手可靠性', () => {
  it('首个 hello 丢失后按超时重发握手，会话仍能建立并交付', () => {
    const p = twoHostProject();
    const eng = engineOf(p);
    addFault(eng, 'control', 1, 'drop');
    const code = openSession(eng, p, MSG3);
    eng.runUntilIdle();
    const st = sessionOf(p, code);
    expect(st.status).toBe('delivered');
    expect(st.helloAttempts).toBeGreaterThan(1);
    expect(p.reliable.deliveries).toHaveLength(1);
  });

  it('hello-ack 丢失后重发 hello 幂等，接收端不会建立两份清单', () => {
    const p = twoHostProject();
    const eng = engineOf(p);
    addFault(eng, 'control', 2, 'drop'); // 第一个 hello-ack
    const code = openSession(eng, p, MSG3);
    eng.runUntilIdle();
    const st = sessionOf(p, code);
    expect(st.status).toBe('delivered');
    expect(st.manifest?.totalBlocks).toBe(3);
    // 接收端只握定一次清单；发起端在 hello-ack 到达后才 open（重发 hello 不重复建清单）
    const receiverOpens = p.reliable.events.filter(
      (e) => e.session === code && e.kind === 'session-open' && e.detail.startsWith('接收端'),
    );
    expect(receiverOpens).toHaveLength(1);
    const initiatorOpens = p.reliable.events.filter(
      (e) => e.session === code && e.kind === 'session-open' && e.detail.startsWith('发起端'),
    );
    expect(initiatorOpens).toHaveLength(1);
    expect(st.helloAttempts).toBeGreaterThan(1);
  });
});

describe('消息取消与新会话隔离', () => {
  it('取消后用相同内容开新会话：旧确认/旧数据不推进新游标，代号不同且各自独立', () => {
    const p = twoHostProject();
    const eng = engineOf(p);
    addFault(eng, 'control', 1, 'drop'); // 让旧会话停在握手中
    const oldCode = openSession(eng, p, MSG3);
    for (let i = 0; i < 3; i++) eng.step();
    eng.reliable.cancelSession(oldCode);
    expect(sessionOf(p, oldCode).status).toBe('cancelled');
    eng.runUntilIdle(); // 排空旧在途帧，迟到帧被取消态忽略
    eng.reliable.clearFaults();

    const r = eng.reliable.createSession(hosts(p).h1, hosts(p).h2, MSG3, {
      blockSize: 4,
      windowSize: 3,
      timeoutMs: BASE_TIMEOUT,
      maxRetries: 3,
    });
    expect(r.ok).toBe(true);
    if (!r.ok) throw new Error(r.error);
    const newCode = r.session;
    expect(newCode).not.toBe(oldCode);
    eng.runUntilIdle();

    const oldSt = sessionOf(p, oldCode);
    const newSt = sessionOf(p, newCode);
    expect(oldSt.recvBase).toBe(0); // 旧游标未被任何迟到帧推进
    expect(newSt.status).toBe('delivered');
    expect(newSt.recvBase).toBe(3);
    expect(p.reliable.deliveries).toHaveLength(1);
    expect(p.reliable.deliveries[0].session).toBe(newCode);
  });
});

describe('同刻顺序：到达确认先于超时处理', () => {
  it('超时时刻恰好等于 ACK 到达时刻：确认先生效，数据块不重传', () => {
    // 单块且块体大于握手帧：保证数据块往返时延不小于握手往返时延，
    // 这样把超时设为「数据块 RTT」时握手能先正常完成，实验只考察数据块的同刻裁决。
    const msg1 = 'X'.repeat(200); // blockSize=200 → 恰好 1 块
    const pilot = twoHostProject();
    const pilotEng = engineOf(pilot);
    const pilotCode = openSession(pilotEng, pilot, msg1, { blockSize: 200, timeoutMs: 100000 });
    pilotEng.runUntilIdle();
    const arm = pilot.reliable.events.find((e) => e.session === pilotCode && e.kind === 'timer-arm' && e.blockSeq === 0)!;
    const ack = pilot.reliable.events.find((e) => e.session === pilotCode && e.kind === 'ack-recv' && e.blockSeq === 0)!;
    const rtt = ack.time - arm.time;
    expect(rtt).toBeGreaterThan(0);

    const p = twoHostProject();
    const eng = engineOf(p);
    const code = openSession(eng, p, msg1, { blockSize: 200, timeoutMs: rtt });
    eng.runUntilIdle();
    const st = sessionOf(p, code);
    expect(st.status).toBe('delivered');
    expect(st.dataFrameCount).toBe(1); // 同刻 ACK 先于超时处理，唯一数据块没有被重传
    // 精确到块 0：它的数据计时器一次都没有触发（握手计时器与此无关）
    expect(p.reliable.events.filter((e) => e.kind === 'timer-fire' && e.blockSeq === 0)).toHaveLength(0);
    expect(p.reliable.events.filter((e) => e.kind === 'data-retransmit')).toHaveLength(0);
  });
});

describe('发送窗约束', () => {
  it('窗 2、四块消息：任意时刻未确认且已发出的块数不超过窗容', () => {
    const p = twoHostProject();
    const eng = engineOf(p);
    const code = openSession(eng, p, 'ABCDEFGHIJKLMNOP', { blockSize: 4, windowSize: 2 }); // 4 块
    let maxOutstanding = 0;
    while (eng.nextEventTime() !== null) {
      eng.step();
      const st = sessionOf(p, code);
      if (st.status === 'failed') throw new Error('会话意外失败：' + st.failReason);
      const outstanding = st.sender.filter((b) => !b.acked && b.attempts > 0).length;
      maxOutstanding = Math.max(maxOutstanding, outstanding);
    }
    expect(maxOutstanding).toBeLessThanOrEqual(2);
    expect(sessionOf(p, code).status).toBe('delivered');
  });
});

describe('暂停/刷新：快照即全部状态，不获得额外重试', () => {
  it('中途结构化克隆后新引擎继续，结果与原引擎完全一致，重试次数不增加', () => {
    const p = twoHostProject();
    const eng = engineOf(p);
    addFault(eng, 'data', 2, 'drop');
    const code = openSession(eng, p, MSG3, { timeoutMs: 100 });
    for (let i = 0; i < 5; i++) eng.step(); // 停在传送中途
    const snapshot = structuredClone(p);

    eng.runUntilIdle();
    const restored = engineOf(structuredClone(snapshot));
    restored.runUntilIdle();

    const a = sessionOf(p, code);
    const b = (restored.state.reliable.sessions as Record<string, SessionState>)[code];
    expect(b.dataFrameCount).toBe(a.dataFrameCount);
    expect(b.status).toBe(a.status);
    expect(b.deliveredAt).toBe(a.deliveredAt);
    expect(restored.state.reliable.deliveries).toEqual(p.reliable.deliveries);
    expect(restored.state.reliable.events).toEqual(p.reliable.events);
  });
});

describe('白盒：管理器对坏块与冲突重复的裁决（桩传输）', () => {
  class StubTransport implements ReliableTransport {
    clock = 0;
    sent: ReliableTransportRequest[] = [];
    enqueue(req: ReliableTransportRequest) {
      this.sent.push(req);
      return { ok: true as const, frameNo: this.sent.length, txDoneAt: this.clock, arriveAt: this.clock };
    }
    now() {
      return this.clock;
    }
  }

  function setup() {
    const p = twoHostProject();
    const transport = new StubTransport();
    const mgr = new ReliableManager(p, transport);
    const { h1, h2 } = hosts(p);
    const r = mgr.createSession(h1, h2, MSG3, { blockSize: 4, windowSize: 3, timeoutMs: 60, maxRetries: 3 });
    if (!r.ok) throw new Error(r.error);
    return { p, transport, mgr, code: r.session, h1, h2 };
  }

  /** 取指定类型（可选块号）最近一个 PDU 的完整 meta（含承载文本） */
  function metaFor(transport: StubTransport, kind: string, seq?: number): FrameReliableMeta {
    const req = transport.sent
      .filter((q) => q.meta.pduKind === kind && (seq === undefined || q.meta.seq === seq))
      .pop()!;
    return { ...req.meta, payloadText: req.payloadText };
  }

  /** 完成一次握手，使会话进入 open */
  function completeHandshake(mgr: ReliableManager, transport: StubTransport, h1: string, h2: string) {
    const hello = metaFor(transport, 'hello');
    mgr.onLinkTxDone(hello, 0);
    mgr.onFrameArrival(h2, hello, 0);
    const helloAck = metaFor(transport, 'hello-ack');
    mgr.onFrameArrival(h1, helloAck, 0);
  }

  it('摘要不符的块被拒绝，不进接收缓存', () => {
    const { p, transport, mgr, h1, h2 } = setup();
    completeHandshake(mgr, transport, h1, h2);
    expect(mgr.listSessions()[0].status).toBe('open');

    // 篡改块 0 内容（PDU 内 blockHash 仍为原摘要，内容哈希也对不上清单）
    const data0 = metaFor(transport, 'data', 0);
    const tampered = { ...data0, payloadText: data0.payloadText.replace('ABCD', 'ZZZZ') };
    mgr.onFrameArrival(h2, tampered, 1);
    expect(mgr.listSessions()[0].cache).toHaveLength(0);
    expect(p.reliable.events.some((e) => e.kind === 'data-reject')).toBe(true);
  });

  it('同序号内容冲突的重复块使会话失败', () => {
    const { p, transport, mgr, code, h1, h2 } = setup();
    completeHandshake(mgr, transport, h1, h2);

    const data0 = metaFor(transport, 'data', 0);
    mgr.onLinkTxDone(data0, 0);
    mgr.onFrameArrival(h2, data0, 1); // 合法块 0 入缓存
    const conflict = { ...data0, payloadText: data0.payloadText.replace('ABCD', 'WXYZ') };
    mgr.onFrameArrival(h2, conflict, 2);
    expect(p.reliable.sessions[code].status).toBe('failed');
    expect(p.reliable.events.some((e) => e.kind === 'data-conflict')).toBe(true);
    expect(p.reliable.deliveries).toHaveLength(0);
  });

  it('已确认块的迟到计时器失效，不触发重传', () => {
    const { transport, mgr, code, h1, h2 } = setup();
    completeHandshake(mgr, transport, h1, h2);

    const data0 = metaFor(transport, 'data', 0);
    mgr.onLinkTxDone(data0, 0);
    const before = transport.sent.length;
    mgr.onFrameArrival(h2, data0, 1); // 接收端入缓存并发出 ACK
    const ack0 = metaFor(transport, 'ack', 0);
    mgr.onFrameArrival(h1, ack0, 1); // 发起端登记确认
    // 推进到超时时刻：块 0 已确认，迟到计时器不得重发
    mgr.fireTimeouts(60);
    const st = mgr.listSessions().find((s) => s.session === code)!;
    expect(st.sender[0].acked).toBe(true);
    expect(transport.sent.length).toBe(before + 1); // 仅多出 ACK，没有块 0 重传
  });
});
