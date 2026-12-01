import {
  Frame,
  HopRecord,
  HostConfig,
  InFlightFrame,
  LinkConfig,
  LogEvent,
  LogKind,
  Project,
  QueuedFrame,
  SwitchConfig,
  SwitchRuntime,
} from './types';
import { isBroadcast, serializationMs, validateFrameInput } from './validation';
import { ReliableManager } from './reliable/manager';
import {
  FrameReliableMeta,
  ReliableTransport,
  ReliableTransportRequest,
} from './reliable/types';
import { utf8Bytes } from './reliable/sha256';

/** 可靠会话帧的转发预算：教学两机经单交换机场景足够，预算逐跳减 1 */
const RELIABLE_BUDGET = 16;

/**
 * 二层转发离散事件模拟引擎。
 *
 * 同刻事件顺序（教学约定）：
 *   1. 发送完成（出口发送器释放）与学习项到期
 *   2. 到达事件，按 帧号 → 设备号 → 端口号 排序处理
 *   3. 启动可发送队列
 *
 * 队列模型（在实验说明中注明）：
 *   - shared（共享 FIFO）：整台交换机一个队列、一个发送器，存在队头阻塞；
 *   - per-port（每出口 FIFO）：各出口独立队列、可并发发送；
 *     洪泛副本在入队前原子计入总缓冲，装不下则整帧丢弃。
 */
export class Engine {
  constructor(public state: Project) {}

  private _reliable: ReliableManager | null = null;

  /** 可靠会话管理器（与 Engine 一样按工程现场临时构造，不持有跨刷新状态） */
  get reliable(): ReliableManager {
    if (!this._reliable) {
      const transport: ReliableTransport = {
        now: () => this.state.now,
        enqueue: (req) => this.sendReliable(req),
      };
      this._reliable = new ReliableManager(this.state, transport);
    }
    return this._reliable;
  }

  private deviceIndex(deviceId: string): number {
    const i = this.state.devices.findIndex((d) => d.id === deviceId);
    return i < 0 ? Number.MAX_SAFE_INTEGER : i;
  }

  private switchCfg(id: string): SwitchConfig | undefined {
    const d = this.state.devices.find((x) => x.id === id);
    return d && d.kind === 'switch' ? d : undefined;
  }

  private hostCfg(id: string): HostConfig | undefined {
    const d = this.state.devices.find((x) => x.id === id);
    return d && d.kind === 'host' ? d : undefined;
  }

  private linkOnPort(deviceId: string, port: number): LinkConfig | undefined {
    return this.state.links.find(
      (l) =>
        l.connected &&
        ((l.a.deviceId === deviceId && l.a.port === port) ||
          (l.b.deviceId === deviceId && l.b.port === port)),
    );
  }

  private peerOf(link: LinkConfig, deviceId: string, port: number) {
    if (link.a.deviceId === deviceId && link.a.port === port) return link.b;
    return link.a;
  }

  private log(kind: LogKind, detail: string, extra?: Partial<LogEvent>): LogEvent {
    const ev: LogEvent = {
      seq: this.state.nextEventSeq++,
      time: this.state.now,
      kind,
      detail,
      ...extra,
    };
    this.state.logs.push(ev);
    return ev;
  }

  private hop(rec: Omit<HopRecord, 'at' | 'frameNo'> & { frameNo: number }): void {
    this.state.hops.push({ ...rec, at: this.state.now });
  }

  private nextCopyId(): string {
    return `c${this.state.nextCopyId++}`;
  }

  /** 网络是否已无帧活动（队列、发送器、在途、主机发送完成事件均空；可靠计时器全部解除） */
  get isIdle(): boolean {
    if (this.state.inFlight.length > 0 || this.state.hostTxDones.length > 0) return false;
    for (const id of Object.keys(this.state.switchRuntime)) {
      const rt = this.state.switchRuntime[id];
      if (rt.sharedQueue.length > 0 || rt.portQueues.some((q) => q.length > 0)) return false;
      if (rt.transmitting.some((t) => t !== null)) return false;
    }
    if (this.reliable.nextTimerTime() !== null) return false;
    return true;
  }

  /** 下一个事件时刻：主机发送完成、交换机发送完成、在途到达、学习项老化、可靠计时器取最早 */
  nextEventTime(): number | null {
    let t: number | null = null;
    const consider = (x: number) => {
      if (t === null || x < t) t = x;
    };
    for (const ev of this.state.hostTxDones) consider(ev.at);
    for (const sw of this.state.devices.filter((d): d is SwitchConfig => d.kind === 'switch')) {
      const rt = this.state.switchRuntime[sw.id];
      for (const tx of rt.transmitting) if (tx !== null) consider(tx.finishAt);
      for (const e of rt.table) consider(e.learnedAt + sw.agingMs);
    }
    for (const f of this.state.inFlight) consider(f.arriveAt);
    const reliableTimer = this.reliable.nextTimerTime();
    if (reliableTimer !== null) consider(reliableTimer);
    return t;
  }

  /** 主机亲手发一帧（虚构教学帧，仅存在于内存） */
  sendFrame(
    hostId: string,
    dst: string,
    payloadBytes: number,
    budget: number,
  ): { ok: true; frame: Frame } | { ok: false; error: string } {
    const host = this.hostCfg(hostId);
    if (!host) return { ok: false, error: '发送方主机不存在' };
    const checked = validateFrameInput({ src: host.mac, dst, payloadBytes, budget });
    if (!checked.ok) return { ok: false, error: checked.error };
    const link = this.linkOnPort(hostId, 0);
    if (!link) return { ok: false, error: '主机未接线或链路已断开，无法发送' };

    const frame: Frame = { frameNo: this.state.nextFrameNo++, ...checked.frame };
    const r = this.launchFromHost(hostId, frame, link);
    if (!r.ok) return r;
    this.state.sentFrames.push({ frame, at: this.state.now, fromHostId: hostId });
    this.log('send', `${host.name} 发出帧 #${frame.frameNo}：${frame.src} → ${frame.dst}，载荷 ${frame.payloadBytes}B，预算 ${frame.budget}`, {
      deviceId: hostId,
      frameNo: frame.frameNo,
    });
    this.hop({
      frameNo: frame.frameNo,
      copyId: r.copyId,
      deviceId: hostId,
      inPort: null,
      action: 'send',
      outPorts: [],
      note: `序列化 ${r.ser}ms + 传播 ${link.propagationMs}ms，完整帧将于 t=${r.arriveAt}ms 到达；源主机发送完成 t=${r.txDoneAt}ms`,
    });
    return { ok: true, frame };
  }

  /**
   * 可靠会话传输适配器：把 PDU 帧排入主机单网卡 FIFO。
   * 重传帧与普通帧走完全相同的入口，同样进入交换机队列，不享有任何特权通道。
   */
  private sendReliable(
    req: ReliableTransportRequest,
  ): { ok: true; frameNo: number; txDoneAt: number; arriveAt: number } | { ok: false; error: string } {
    const host = this.hostCfg(req.fromHostId);
    if (!host) return { ok: false, error: '发送方主机不存在' };
    const peerHost = this.hostCfg(req.toHostId);
    if (!peerHost) return { ok: false, error: '接收方主机不存在' };
    const link = this.linkOnPort(req.fromHostId, 0);
    if (!link) return { ok: false, error: '主机未接线或链路已断开，无法发送' };
    const checked = validateFrameInput({
      src: host.mac,
      dst: peerHost.mac,
      payloadBytes: req.payloadBytes,
      budget: RELIABLE_BUDGET,
    });
    if (!checked.ok) return { ok: false, error: checked.error };

    const meta: FrameReliableMeta = { ...req.meta, payloadText: req.payloadText };
    const frame: Frame = { frameNo: this.state.nextFrameNo++, ...checked.frame, reliable: meta };
    const r = this.launchFromHost(req.fromHostId, frame, link);
    if (!r.ok) return r;
    this.state.sentFrames.push({ frame, at: this.state.now, fromHostId: req.fromHostId });
    this.log('send', `${host.name} 发出可靠会话帧 #${frame.frameNo}（${meta.session} · ${meta.direction}#${meta.sendOrder} · ${meta.pduKind}${meta.seq >= 0 ? ` 块${meta.seq}` : ''}）`, {
      deviceId: req.fromHostId,
      frameNo: frame.frameNo,
    });
    return { ok: true, frameNo: frame.frameNo, txDoneAt: r.txDoneAt, arriveAt: r.arriveAt };
  }

  /** 把一帧从主机网卡排入在途表，并登记主机链路发送完成事件 */
  private launchFromHost(
    hostId: string,
    frame: Frame,
    link: LinkConfig,
  ): { ok: true; copyId: string; ser: number; txDoneAt: number; arriveAt: number } | { ok: false; error: string } {
    const ser = serializationMs(frame.payloadBytes, link.rateBytesPerMs);
    const hostRt = this.state.hostRuntime[hostId];
    // 主机只有一块网卡：连发帧依次序列化，出口占用期间后续帧排队
    const sentAt = Math.max(this.state.now, hostRt.linkBusyUntil);
    const txDoneAt = sentAt + ser;
    hostRt.linkBusyUntil = txDoneAt;
    const arriveAt = txDoneAt + link.propagationMs;
    const peer = this.peerOf(link, hostId, 0);
    const copyId = this.nextCopyId();
    const inFlight: InFlightFrame = {
      copyId,
      linkId: link.id,
      frame,
      from: { deviceId: hostId, port: 0 },
      to: { deviceId: peer.deviceId, port: peer.port },
      sentAt,
      txDoneAt,
      arriveAt,
    };
    this.state.inFlight.push(inFlight);
    if (frame.reliable) {
      this.state.hostTxDones.push({
        frameNo: frame.frameNo,
        copyId,
        hostId,
        at: txDoneAt,
        reliable: frame.reliable,
      });
    }
    return { ok: true, copyId, ser, txDoneAt, arriveAt };
  }

  /** 源主机链路发送完成事件：确定性故障注入 + 可靠层计时器起算 */
  private handleHostTxDone(ev: NonNullable<Project['hostTxDones']>[number]): void {
    const meta = ev.reliable;
    if (!meta) return;
    const effect = this.reliable.matchFault(meta);
    if (effect) {
      this.reliable.noteFaultApplied(effect.ruleId, meta, ev.at);
      if (effect.action === 'drop') {
        // 丢帧：帧在完成链路发送后消失，发送方对此无感知——计时器照常起算，到期后重传
        this.state.inFlight = this.state.inFlight.filter((f) => f.copyId !== ev.copyId);
        this.log('fault-drop', `本地故障丢弃可靠帧 #${ev.frameNo}（${meta.session} · ${meta.direction}#${meta.sendOrder}），不进入对端接收；发送方计时器照常起算`, {
          deviceId: ev.hostId,
          frameNo: ev.frameNo,
        });
        if (!meta.replay) this.reliable.onLinkTxDone(meta, ev.at);
        return;
      }
      if (effect.action === 'delay') {
        // 延迟：帧保留在链路/队列中，到达时刻整体后移；计时器仍从本次发送完成时刻起算
        const target = this.state.inFlight.find((f) => f.copyId === ev.copyId);
        if (target) {
          target.arriveAt += effect.delayMs;
          meta.delayed = true;
          this.log('fault-delay', `本地故障延迟可靠帧 #${ev.frameNo} +${effect.delayMs}ms，新到达时刻 t=${target.arriveAt}ms`, {
            deviceId: ev.hostId,
            frameNo: ev.frameNo,
          });
        }
        this.reliable.onLinkTxDone(meta, ev.at);
        return;
      }
      // duplicate：原帧照常前进，额外复制一份重放帧重新进入主机网卡 FIFO 与交换机队列
      this.log('fault-duplicate', `本地故障复制可靠帧 #${ev.frameNo}（${meta.session} · ${meta.direction}#${meta.sendOrder}），重放副本重新进入链路`, {
        deviceId: ev.hostId,
        frameNo: ev.frameNo,
      });
      this.launchReplay(ev.hostId, meta);
      this.reliable.onLinkTxDone(meta, ev.at);
      return;
    }
    // 重放副本不重复匹配故障、不重复起算计时器；延迟帧正常起算
    if (!meta.replay) this.reliable.onLinkTxDone(meta, ev.at);
  }

  /** 故障重复：构造同内容重放帧（新帧号），重新排队经过交换机 */
  private launchReplay(hostId: string, meta: FrameReliableMeta): void {
    const link = this.linkOnPort(hostId, 0);
    if (!link) return;
    const host = this.hostCfg(hostId)!;
    const session = this.state.reliable.sessions[meta.session];
    const dstMac =
      meta.direction === 'ack' || meta.pduKind === 'hello-ack'
        ? this.hostCfg(session?.initiatorId ?? '')?.mac
        : this.hostCfg(session?.responderId ?? '')?.mac;
    if (!dstMac) return;
    const replayMeta: FrameReliableMeta = { ...meta, replay: true };
    const frame: Frame = {
      frameNo: this.state.nextFrameNo++,
      src: host.mac,
      dst: dstMac,
      payloadBytes: utf8Bytes(meta.payloadText).length,
      budget: RELIABLE_BUDGET,
      reliable: replayMeta,
    };
    const r = this.launchFromHost(hostId, frame, link);
    if (r.ok) {
      this.state.sentFrames.push({ frame, at: this.state.now, fromHostId: hostId });
      this.log('send', `${host.name} 发出故障重放帧 #${frame.frameNo}（${meta.session} · ${meta.direction}#${meta.sendOrder} 副本）`, {
        deviceId: hostId,
        frameNo: frame.frameNo,
      });
    }
  }

  /** 拔线 / 重插。拔线丢弃在途帧与该端口排队副本，重插不复活任何帧 */
  setLinkConnected(linkId: string, connected: boolean): void {
    const link = this.state.links.find((l) => l.id === linkId);
    if (!link || link.connected === connected) return;
    link.connected = connected;
    if (!connected) {
      // 在途帧：两个方向凡经过该链路的一律丢弃
      const dropped = this.state.inFlight.filter((f) => f.linkId === linkId);
      this.state.inFlight = this.state.inFlight.filter((f) => f.linkId !== linkId);
      for (const f of dropped) {
        this.log('link-down', `拔线丢弃在途副本 ${f.copyId}（帧 #${f.frame.frameNo}）`, {
          frameNo: f.frame.frameNo,
        });
      }
      // 排队副本：两端设备上目标出口为该端口的副本立即释放缓冲并丢弃
      for (const ep of [link.a, link.b]) {
        const rt = this.state.switchRuntime[ep.deviceId];
        if (!rt) continue;
        const purge = (q: QueuedFrame[]): QueuedFrame[] =>
          q.filter((qf) => {
            if (qf.outPort !== ep.port) return true;
            rt.bufferUsed--;
            this.log('link-down', `拔线丢弃排队副本 ${qf.copyId}（帧 #${qf.frame.frameNo}）`, {
              deviceId: ep.deviceId,
              port: ep.port,
              frameNo: qf.frame.frameNo,
            });
            return false;
          });
        rt.sharedQueue = purge(rt.sharedQueue);
        rt.portQueues = rt.portQueues.map(purge);
      }
      this.log('link-down', `链路 ${link.id} 已断开`);
    } else {
      this.log('link-up', `链路 ${link.id} 已重新接通（此前在途/排队帧不复活）`);
    }
  }

  /** 推进一个事件时刻 */
  step(): LogEvent[] {
    const t = this.nextEventTime();
    if (t === null || t < this.state.now) return [];
    this.state.now = t;
    const before = this.state.logs.length;

    // 1a. 源主机链路发送完成：先做确定性故障注入，再把完成时刻交给可靠层起算计时器
    const txDones = this.state.hostTxDones
      .filter((e) => e.at === t)
      .sort((a, b) => a.frameNo - b.frameNo);
    this.state.hostTxDones = this.state.hostTxDones.filter((e) => e.at !== t);
    for (const ev of txDones) this.handleHostTxDone(ev);

    // 1b. 交换机发送完成：释放出口发送器
    for (const [id, rt] of Object.entries(this.state.switchRuntime)) {
      rt.transmitting.forEach((tx, port) => {
        if (tx && tx.finishAt === t) {
          rt.transmitting[port] = null;
          this.log('tx-done', `出口 ${port} 完成帧 #${tx.frame.frameNo} 副本 ${tx.copyId} 的序列化，发送器释放`, {
            deviceId: id,
            port,
            frameNo: tx.frame.frameNo,
          });
        }
      });
    }

    // 1c. 学习项到期（按最后一次收到该源的模拟时刻老化）
    for (const [id, rt] of Object.entries(this.state.switchRuntime)) {
      const sw = this.switchCfg(id);
      if (!sw) continue;
      const expired = rt.table.filter((e) => e.learnedAt + sw.agingMs <= t);
      rt.table = rt.table.filter((e) => e.learnedAt + sw.agingMs > t);
      for (const e of expired) {
        this.log('age', `${sw.name} 学习项 ${e.mac} → 端口 ${e.port} 老化`, {
          deviceId: id,
          port: e.port,
        });
      }
    }

    // 2. 到达：按 帧号 → 设备号 → 端口号 排序（可靠 ACK 在此阶段先于同刻超时处理）
    const arrivals = this.state.inFlight
      .filter((f) => f.arriveAt === t)
      .sort((x, y) => {
        if (x.frame.frameNo !== y.frame.frameNo) return x.frame.frameNo - y.frame.frameNo;
        const dx = this.deviceIndex(x.to.deviceId) - this.deviceIndex(y.to.deviceId);
        if (dx !== 0) return dx;
        return x.to.port - y.to.port;
      });
    this.state.inFlight = this.state.inFlight.filter((f) => f.arriveAt !== t);
    for (const f of arrivals) this.handleArrival(f);

    // 3. 可靠会话计时器到期：同刻到达的确认已在上一步处理，已确认块的迟到计时器自然失效
    this.reliable.fireTimeouts(t);

    // 4. 启动可发送队列
    this.startQueues(t);

    return this.state.logs.slice(before);
  }

  /** 连续模拟直到网络无帧活动 */
  runUntilIdle(maxTicks = 100000): LogEvent[] {
    const out: LogEvent[] = [];
    let guard = 0;
    while (!this.isIdle && guard++ < maxTicks) {
      const evs = this.step();
      out.push(...evs);
    }
    return out;
  }

  /** 推进到不晚于 target 的所有事件（用于精确观察老化等时刻） */
  runUntil(target: number, maxTicks = 100000): LogEvent[] {
    const out: LogEvent[] = [];
    let guard = 0;
    while (guard++ < maxTicks) {
      const t = this.nextEventTime();
      if (t === null || t > target) break;
      out.push(...this.step());
    }
    return out;
  }

  private handleArrival(f: InFlightFrame): void {
    const target = this.state.devices.find((d) => d.id === f.to.deviceId);
    if (!target) return;
    if (target.kind === 'host') {
      const rt = this.state.hostRuntime[target.id];
      rt.received.push({ frame: f.frame, at: this.state.now, fromPort: f.to.port });
      this.log('deliver', `${target.name} 完整收到帧 #${f.frame.frameNo}（${f.frame.src} → ${f.frame.dst}，载荷 ${f.frame.payloadBytes}B）`, {
        deviceId: target.id,
        port: f.to.port,
        frameNo: f.frame.frameNo,
      });
      this.hop({
        frameNo: f.frame.frameNo,
        copyId: f.copyId,
        deviceId: target.id,
        inPort: f.to.port,
        action: 'deliver',
        outPorts: [],
        note: f.frame.reliable
          ? '主机完整收帧，上交可靠会话层处理（去重、确认与按序交付）'
          : '主机完整收帧，上交协议栈（教学模型中记入接收档案）',
      });
      if (f.frame.reliable) {
        this.reliable.onFrameArrival(target.id, f.frame.reliable, this.state.now);
      }
      return;
    }

    // 交换机：完整帧到达才处理
    const sw = target;
    const rt = this.state.switchRuntime[sw.id];
    const inPort = f.to.port;
    const link = this.linkOnPort(sw.id, inPort);
    if (!link) {
      this.log('drop-input', `帧 #${f.frame.frameNo} 从已断开端口 ${inPort} 到达，丢弃`, {
        deviceId: sw.id,
        port: inPort,
        frameNo: f.frame.frameNo,
      });
      return;
    }

    // 预算为零即丢弃（教学字段，非标准以太帧字段）
    if (f.frame.budget <= 0) {
      this.log('drop-budget', `帧 #${f.frame.frameNo} 副本 ${f.copyId} 转发预算为 0，丢弃以终止环路洪泛`, {
        deviceId: sw.id,
        port: inPort,
        frameNo: f.frame.frameNo,
      });
      this.hop({
        frameNo: f.frame.frameNo,
        copyId: f.copyId,
        deviceId: sw.id,
        inPort,
        action: 'drop-budget',
        outPorts: [],
        note: '收到预算为 0 的帧即丢弃，不学习、不转发',
      });
      return;
    }

    // 学习源地址所在入口（按最后一次收到该源的模拟时刻刷新；地址移动覆盖旧端口）
    this.learn(sw, rt, f.frame.src, inPort, f.frame.frameNo, f.copyId);

    // 转发决策
    let outPorts: number[];
    let action: LogKind;
    let note: string;
    if (isBroadcast(f.frame.dst)) {
      outPorts = this.connectedOtherPorts(sw, inPort);
      action = 'flood';
      note = '广播帧：复制到所有其他已连接端口';
    } else {
      const entry = rt.table.find((e) => e.mac === f.frame.dst);
      if (!entry) {
        outPorts = this.connectedOtherPorts(sw, inPort);
        action = 'flood';
        note = `目的 ${f.frame.dst} 未知：洪泛到所有其他已连接端口`;
      } else if (entry.port === inPort) {
        outPorts = [];
        action = 'drop-same-port';
        note = `目的 ${f.frame.dst} 的学习项正指向入口 ${inPort}，不向来源回发，丢弃`;
      } else if (!this.linkOnPort(sw.id, entry.port)) {
        outPorts = [];
        action = 'drop-nolink';
        note = `目的端口 ${entry.port} 链路未接通，丢弃`;
      } else {
        outPorts = [entry.port];
        action = 'unicast';
        note = `目的已知：仅转发到端口 ${entry.port}`;
      }
    }

    if (action === 'drop-same-port' || action === 'drop-nolink') {
      this.log(action, note, { deviceId: sw.id, port: inPort, frameNo: f.frame.frameNo });
      this.hop({
        frameNo: f.frame.frameNo,
        copyId: f.copyId,
        deviceId: sw.id,
        inPort,
        action,
        outPorts: [],
        note,
      });
      return;
    }

    if (outPorts.length === 0) {
      this.log('drop-nolink', '没有任何其他已连接出口，帧无处可去，丢弃', {
        deviceId: sw.id,
        port: inPort,
        frameNo: f.frame.frameNo,
      });
      this.hop({
        frameNo: f.frame.frameNo,
        copyId: f.copyId,
        deviceId: sw.id,
        inPort,
        action: 'drop-nolink',
        outPorts: [],
        note: '唯一链路即入口，无其他出口',
      });
      return;
    }

    // 洪泛全部副本原子计入缓冲：装不下就整帧丢弃
    const need = outPorts.length;
    if (rt.bufferUsed + need > sw.bufferCapacity) {
      this.log(
        'drop-buffer',
        `帧 #${f.frame.frameNo} 需要 ${need} 个副本缓冲，已用 ${rt.bufferUsed}/${sw.bufferCapacity}，整帧丢弃`,
        { deviceId: sw.id, port: inPort, frameNo: f.frame.frameNo },
      );
      this.hop({
        frameNo: f.frame.frameNo,
        copyId: f.copyId,
        deviceId: sw.id,
        inPort,
        action: 'drop-buffer',
        outPorts: [],
        note: `缓冲不足（需要 ${need}，剩余 ${sw.bufferCapacity - rt.bufferUsed}），洪泛整帧丢弃，不部分入队`,
      });
      return;
    }

    // 所有转发副本预算统一减 1
    const forwarded: Frame = { ...f.frame, budget: f.frame.budget - 1 };
    const copies: QueuedFrame[] = outPorts.map((p) => ({
      copyId: this.nextCopyId(),
      frame: forwarded,
      enqueuedAt: this.state.now,
      outPort: p,
    }));
    rt.bufferUsed += copies.length;
    if (sw.queueModel === 'shared') {
      rt.sharedQueue.push(...copies);
    } else {
      for (const c of copies) rt.portQueues[c.outPort].push(c);
    }
    this.log(
      action,
      `${action === 'flood' ? '洪泛' : '单播'}帧 #${f.frame.frameNo}，${copies.length} 个副本入缓冲（预算 ${f.frame.budget}→${forwarded.budget}），出口 ${outPorts.join(', ')}`,
      { deviceId: sw.id, port: inPort, frameNo: f.frame.frameNo },
    );
    this.hop({
      frameNo: f.frame.frameNo,
      copyId: f.copyId,
      deviceId: sw.id,
      inPort,
      action,
      outPorts,
      note: `${note}；副本 ${copies.map((c) => c.copyId).join(', ')} 预算统一减 1`,
    });
  }

  private learn(
    sw: SwitchConfig,
    rt: SwitchRuntime,
    src: string,
    port: number,
    frameNo: number,
    copyId: string,
  ): void {
    const existing = rt.table.find((e) => e.mac === src);
    if (!existing) {
      rt.table.push({ mac: src, port, learnedAt: this.state.now });
      this.log('learn', `${sw.name} 学习 ${src} → 端口 ${port}`, { deviceId: sw.id, port, frameNo });
      this.hop({
        frameNo,
        copyId,
        deviceId: sw.id,
        inPort: port,
        action: 'learn',
        outPorts: [],
        note: `新学习项，老化时刻 t=${this.state.now + sw.agingMs}ms`,
      });
    } else if (existing.port !== port) {
      const old = existing.port;
      existing.port = port;
      existing.learnedAt = this.state.now;
      this.log('move', `${sw.name} 地址移动：${src} 端口 ${old} → ${port}，旧学习项被覆盖`, {
        deviceId: sw.id,
        port,
        frameNo,
      });
      this.hop({
        frameNo,
        copyId,
        deviceId: sw.id,
        inPort: port,
        action: 'move',
        outPorts: [],
        note: `地址移动覆盖旧端口 ${old}，老化时刻刷新为 t=${this.state.now + sw.agingMs}ms`,
      });
    } else {
      existing.learnedAt = this.state.now;
      this.log('learn', `${sw.name} 刷新 ${src} → 端口 ${port} 的学习时刻`, {
        deviceId: sw.id,
        port,
        frameNo,
      });
    }
  }

  private connectedOtherPorts(sw: SwitchConfig, inPort: number): number[] {
    const out: number[] = [];
    for (let p = 0; p < sw.portCount; p++) {
      if (p === inPort) continue;
      if (this.linkOnPort(sw.id, p)) out.push(p);
    }
    return out;
  }

  private startQueues(t: number): void {
    for (const sw of this.state.devices.filter((d): d is SwitchConfig => d.kind === 'switch')) {
      const rt = this.state.switchRuntime[sw.id];
      if (sw.queueModel === 'shared') {
        // 单一发送器：队头不出队，后续帧不能绕过 —— 队头阻塞由此产生
        // 发送器状态记录在队头帧目标出口对应的 transmitting 槽位上
        if (!rt.transmitting.some((tx) => tx !== null)) {
          while (rt.sharedQueue.length > 0) {
            const qf = rt.sharedQueue.shift()!;
            const link = this.linkOnPort(sw.id, qf.outPort);
            rt.bufferUsed--;
            if (!link) {
              this.log('drop-nolink', `排队副本 ${qf.copyId} 的出口 ${qf.outPort} 已断开，丢弃`, {
                deviceId: sw.id,
                port: qf.outPort,
                frameNo: qf.frame.frameNo,
              });
              continue;
            }
            this.startTransmit(sw.id, rt, qf, link, t);
            break; // 同一时刻共享发送器只启动一帧
          }
        }
      } else {
        // 每出口独立：各出口可并发，各自保持 FIFO
        for (let p = 0; p < sw.portCount; p++) {
          if (rt.transmitting[p] !== null) continue;
          const q = rt.portQueues[p];
          while (q.length > 0) {
            const qf = q.shift()!;
            const link = this.linkOnPort(sw.id, qf.outPort);
            rt.bufferUsed--;
            if (!link) {
              this.log('drop-nolink', `排队副本 ${qf.copyId} 的出口 ${qf.outPort} 已断开，丢弃`, {
                deviceId: sw.id,
                port: qf.outPort,
                frameNo: qf.frame.frameNo,
              });
              continue;
            }
            this.startTransmit(sw.id, rt, qf, link, t);
            break;
          }
        }
      }
    }
  }

  private startTransmit(
    switchId: string,
    rt: SwitchRuntime,
    qf: QueuedFrame,
    link: LinkConfig,
    t: number,
  ): void {
    const ser = serializationMs(qf.frame.payloadBytes, link.rateBytesPerMs);
    const finishAt = t + ser; // 副本开始发送即释放缓冲；出口占用序列化整数毫秒
    const peer = this.peerOf(link, switchId, qf.outPort);
    rt.transmitting[qf.outPort] = { copyId: qf.copyId, frame: qf.frame, outPort: qf.outPort, finishAt };
    this.state.inFlight.push({
      copyId: qf.copyId,
      linkId: link.id,
      frame: qf.frame,
      from: { deviceId: switchId, port: qf.outPort },
      to: { deviceId: peer.deviceId, port: peer.port },
      sentAt: t,
      txDoneAt: finishAt,
      arriveAt: finishAt + link.propagationMs, // 完整帧到达才处理
    });
  }
}
