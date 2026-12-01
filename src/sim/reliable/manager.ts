/**
 * 教学可靠传送会话管理器（选择重传协议，Selective Repeat）。
 *
 * 协议选型（界面实验说明中同步声明）：
 *   - 接收端保留合法乱序块并逐块分别确认（ACK 携带被确认块号）；
 *   - 发送窗只容纳指定数量的未确认块，超时只重传真正缺失的块，不回退已确认部分；
 *   - 代价是接收端需要缓存乱序内容、发送端维护每块独立计时器。
 *   - 对照的累计确认方案（丢弃超前块、超时重传整窗）不实现，仅在说明文档中对比。
 *
 * 全部状态都在 Project.reliable 内，可整体持久化；本类与 Engine 一样按工程现场临时构造，
 * 不持有跨刷新的内存状态，因此暂停/刷新后计时器代号与重试次数原样保留。
 */
import {
  assembleAndVerify,
  buildManifest,
  checkBlockAgainstManifest,
  decodePdu,
  encodePdu,
  nextSessionCode,
  splitIntoChunks,
} from './protocol';
import {
  DeliveryRecord,
  FaultAction,
  FaultDirection,
  FaultEffect,
  FaultRule,
  FrameReliableMeta,
  ReliableEvent,
  ReliableEventKind,
  ReliablePdu,
  ReliableRuntime,
  ReliableTransport,
  SessionState,
} from './types';
import { Project } from '../types';

export interface CreateSessionOptions {
  blockSize: number;
  windowSize: number;
  timeoutMs: number;
  maxRetries: number;
}

export class ReliableManager {
  constructor(
    private project: Project,
    private transport: ReliableTransport,
  ) {}

  private get rt(): ReliableRuntime {
    return this.project.reliable;
  }

  private now(): number {
    return this.transport.now();
  }

  private log(session: string, kind: ReliableEventKind, detail: string, extra?: Partial<ReliableEvent>): void {
    const ev: ReliableEvent = {
      seq: this.rt.nextEventSeq++,
      time: this.now(),
      session,
      kind,
      detail,
      ...extra,
    };
    this.rt.events.push(ev);
  }

  // ---------------------------------------------------------------- 会话建立

  /** 发起方新建会话：分块、生成清单、发出 hello 握手帧 */
  createSession(
    initiatorId: string,
    responderId: string,
    message: string,
    opts: CreateSessionOptions,
  ): { ok: true; session: string } | { ok: false; error: string } {
    if (initiatorId === responderId) return { ok: false, error: '可靠会话需要两台不同主机' };
    if (!Number.isInteger(opts.blockSize) || opts.blockSize <= 0)
      return { ok: false, error: '块长必须为正整数' };
    if (!Number.isInteger(opts.windowSize) || opts.windowSize <= 0)
      return { ok: false, error: '发送窗大小必须为正整数' };
    if (!Number.isInteger(opts.timeoutMs) || opts.timeoutMs <= 0)
      return { ok: false, error: '超时时间必须为正整数毫秒' };
    if (!Number.isInteger(opts.maxRetries) || opts.maxRetries < 0)
      return { ok: false, error: '每块重试上限必须为非负整数（首次发送不计重试）' };
    if (typeof message !== 'string' || message.length === 0)
      return { ok: false, error: '消息必须非空' };

    // 同一对主机上只允许一个进行中的会话，避免游标串扰
    const busy = Object.values(this.rt.sessions).find(
      (s) =>
        s.initiatorId === initiatorId &&
        s.responderId === responderId &&
        (s.status === 'handshake' || s.status === 'open'),
    );
    if (busy) return { ok: false, error: `两机之间已有进行中的会话 ${busy.session}，请先等待结束或取消` };

    const chunks = splitIntoChunks(message, opts.blockSize);
    const manifest = buildManifest(message, chunks);
    const { code, nextSeq } = nextSessionCode(this.rt.nextSessionSeq);
    this.rt.nextSessionSeq = nextSeq;

    const st: SessionState = {
      session: code,
      initiatorId,
      responderId,
      status: 'handshake',
      manifest,
      windowSize: opts.windowSize,
      timeoutMs: opts.timeoutMs,
      maxRetries: opts.maxRetries,
      message,
      chunks,
      sender: chunks.map((_, seq) => ({
        seq,
        attempts: 0,
        lastSentDoneAt: null,
        timeoutAt: null,
        timerGen: 0,
        acked: false,
        sendOrder: 0,
      })),
      nextToSend: 0,
      dataSendOrder: 0,
      ackSendOrder: 0,
      controlSendOrder: 0,
      helloDoneAt: null,
      helloTimeoutAt: null,
      helloTimerGen: 0,
      helloAttempts: 0,
      receiverReady: false,
      receiverDelivered: false,
      recvBase: 0,
      cache: [],
      ackedSeqs: [],
      dataFrameCount: 0,
      ackFrameCount: 0,
      maxOutOfOrder: 0,
      failedUnacked: [],
      failReason: null,
      createdAt: this.now(),
      deliveredAt: null,
      openedAt: null,
    };
    this.rt.sessions[code] = st;
    this.log(code, 'session-create', `新建会话 ${code}：${chunks.length} 块 / ${manifest.totalBytes}B / 窗 ${opts.windowSize} / 超时 ${opts.timeoutMs}ms / 重试上限 ${opts.maxRetries}`);
    this.sendHello(st);
    return { ok: true, session: code };
  }

  /** 取消会话：清掉全部计时器，在途帧迟到后按状态忽略；不影响其他会话与后续新会话 */
  cancelSession(code: string): void {
    const st = this.rt.sessions[code];
    if (!st || st.status === 'cancelled') return;
    for (const b of st.sender) {
      b.timerGen++;
      b.timeoutAt = null;
    }
    st.helloTimerGen++;
    st.helloTimeoutAt = null;
    st.status = 'cancelled';
    this.log(code, 'cancel', `会话 ${code} 已取消：未确认范围 ${this.unackedRange(st)}，旧确认与旧数据不再推进任何游标`);
  }

  // ---------------------------------------------------------------- 链路发送

  private sendHello(st: SessionState): void {
    const m = st.manifest!;
    const pdu: ReliablePdu = {
      kind: 'hello',
      session: st.session,
      seq: -1,
      totalBlocks: m.totalBlocks,
      totalBytes: m.totalBytes,
      messageHash: m.messageHash,
      blocks: m.blocks,
      maxRetries: st.maxRetries,
    };
    st.controlSendOrder++;
    st.helloAttempts++;
    this.dispatchControl(st, pdu, st.initiatorId, st.responderId);
    this.log(st.session, st.helloAttempts > 1 ? 'handshake-retransmit' : 'handshake-send',
      `${st.session} 握手帧 hello 第 ${st.helloAttempts} 次链路发送（序次 ${st.controlSendOrder}），清单 ${m.totalBlocks} 块 / ${m.totalBytes}B / ${m.messageHash.slice(0, 12)}…`);
  }

  private sendHelloAck(st: SessionState): void {
    const pdu: ReliablePdu = {
      kind: 'hello-ack',
      session: st.session,
      seq: -1,
      totalBlocks: st.manifest!.totalBlocks,
      totalBytes: st.manifest!.totalBytes,
      messageHash: st.manifest!.messageHash,
    };
    st.controlSendOrder++;
    this.dispatchControl(st, pdu, st.responderId, st.initiatorId);
    this.log(st.session, 'handshake-ack', `${st.session} 接收端握定清单并回复 hello-ack（控制帧序次 ${st.controlSendOrder}）`);
  }

  private dispatchControl(st: SessionState, pdu: ReliablePdu, from: string, to: string): void {
    const { text, payloadBytes } = encodePdu(pdu);
    this.transport.enqueue({
      fromHostId: from,
      toHostId: to,
      payloadText: text,
      payloadBytes,
      meta: {
        session: st.session,
        direction: 'control',
        sendOrder: st.controlSendOrder,
        pduKind: pdu.kind,
        seq: -1,
      },
    });
  }

  /** 发送窗推进：在窗容内把尚未取得发送资格的块依次发出 */
  private pumpWindow(st: SessionState): void {
    if (st.status !== 'open') return;
    let outstanding = st.sender.filter((b) => !b.acked && b.attempts > 0).length;
    while (outstanding < st.windowSize && st.nextToSend < st.manifest!.totalBlocks) {
      const seq = st.nextToSend++;
      this.sendDataBlock(st, seq, false);
      outstanding++;
    }
  }

  private sendDataBlock(st: SessionState, seq: number, retransmit: boolean): void {
    const block = st.sender[seq];
    block.attempts++;
    st.dataSendOrder++;
    block.sendOrder = st.dataSendOrder;
    st.dataFrameCount++;
    const chunk = st.chunks[seq];
    const entry = st.manifest!.blocks[seq];
    const pdu: ReliablePdu = {
      kind: 'data',
      session: st.session,
      seq,
      content: chunk,
      length: entry.length,
      blockHash: entry.hash,
    };
    const { text, payloadBytes } = encodePdu(pdu);
    const r = this.transport.enqueue({
      fromHostId: st.initiatorId,
      toHostId: st.responderId,
      payloadText: text,
      payloadBytes,
      meta: {
        session: st.session,
        direction: 'data',
        sendOrder: st.dataSendOrder,
        pduKind: 'data',
        seq,
      },
    });
    if (!r.ok) {
      this.fail(st, `块 ${seq} 无法进入链路：${r.error}`);
      return;
    }
    this.log(st.session, retransmit ? 'data-retransmit' : 'data-send',
      `${st.session} 块 ${seq} 第 ${block.attempts} 次链路发送（数据序次 ${st.dataSendOrder}，${entry.length}B），帧 #${r.frameNo}，发送完成时刻 t=${r.txDoneAt}ms`,
      { blockSeq: seq, frameNo: r.frameNo });
  }

  private sendAck(st: SessionState, seq: number): void {
    st.ackSendOrder++;
    st.ackFrameCount++;
    const pdu: ReliablePdu = { kind: 'ack', session: st.session, seq };
    const { text, payloadBytes } = encodePdu(pdu);
    const r = this.transport.enqueue({
      fromHostId: st.responderId,
      toHostId: st.initiatorId,
      payloadText: text,
      payloadBytes,
      meta: {
        session: st.session,
        direction: 'ack',
        sendOrder: st.ackSendOrder,
        pduKind: 'ack',
        seq,
      },
    });
    if (r.ok) {
      this.log(st.session, 'ack-send', `${st.session} 接收端逐块确认块 ${seq}（确认序次 ${st.ackSendOrder}），帧 #${r.frameNo}`,
        { blockSeq: seq, frameNo: r.frameNo });
    }
  }

  // ---------------------------------------------------------------- 引擎回调

  /** 二层引擎在源主机完成一次链路发送时回调：从该时刻起算计时器 */
  onLinkTxDone(meta: FrameReliableMeta, at: number): void {
    const st = this.rt.sessions[meta.session];
    if (!st) return;
    if (st.status !== 'handshake' && st.status !== 'open') return; // 失败/取消/交付后的迟到发送完成
    if (meta.direction === 'control' && meta.pduKind === 'hello') {
      st.helloDoneAt = at;
      st.helloTimerGen++;
      st.helloTimeoutAt = at + st.timeoutMs;
      this.log(st.session, 'timer-arm', `握手计时器自 t=${at}ms 起算，超时时刻 t=${st.helloTimeoutAt}ms（代号 ${st.helloTimerGen}）`);
      return;
    }
    if (meta.direction === 'data') {
      const block = st.sender[meta.seq];
      if (!block) return;
      if (block.acked) {
        this.log(st.session, 'timer-cancel', `块 ${meta.seq} 已确认，迟到的链路发送完成不再启动计时器`, { blockSeq: meta.seq });
        return;
      }
      block.lastSentDoneAt = at;
      block.timerGen++;
      block.timeoutAt = at + st.timeoutMs;
      this.log(st.session, 'timer-arm', `块 ${meta.seq} 计时器自链路发送完成 t=${at}ms 起算，超时时刻 t=${block.timeoutAt}ms（代号 ${block.timerGen}）`,
        { blockSeq: meta.seq });
    }
  }

  /** 二层引擎把完整到达主机的可靠帧交回本层 */
  onFrameArrival(hostId: string, meta: FrameReliableMeta, at: number): void {
    const st = this.rt.sessions[meta.session];
    if (!st) {
      this.log(meta.session, 'data-reject', `收到未知会话 ${meta.session} 的帧，拒绝`);
      return;
    }
    if (st.status === 'cancelled' || st.status === 'failed') {
      this.log(st.session, 'data-duplicate', `会话已${st.status === 'cancelled' ? '取消' : '失败'}，到达帧不再推进任何游标`, { blockSeq: meta.seq });
      return;
    }
    const pdu = decodePdu(meta.payloadText);
    if (!pdu) {
      this.log(st.session, 'data-reject', '帧承载文本无法解析为可靠 PDU，拒绝');
      return;
    }
    switch (pdu.kind) {
      case 'hello':
        if (hostId !== st.responderId) return;
        this.onHello(st, pdu, at);
        break;
      case 'hello-ack':
        if (hostId !== st.initiatorId) return;
        this.onHelloAck(st, at);
        break;
      case 'data':
        this.onData(st, pdu, hostId, at);
        break;
      case 'ack':
        if (hostId !== st.initiatorId) return;
        this.onAck(st, pdu, at);
        break;
    }
  }

  private onHello(st: SessionState, pdu: ReliablePdu, at: number): void {
    if (!st.receiverReady) {
      // 接收端首次见到会话：依据 hello 握定完整清单（含逐块长度与摘要），只置接收端标志
      st.receiverReady = true;
      st.manifest = {
        totalBlocks: pdu.totalBlocks!,
        totalBytes: pdu.totalBytes!,
        messageHash: pdu.messageHash!,
        blocks: (pdu.blocks ?? []).map((b) => ({ seq: b.seq, length: b.length, hash: b.hash })),
      };
      st.openedAt = at;
      this.log(st.session, 'session-open', `接收端握定清单：${pdu.totalBlocks} 块 / ${pdu.totalBytes}B / 摘要 ${pdu.messageHash!.slice(0, 12)}…`);
    }
    // hello 重传到达：清单不变，重新回复 hello-ack（幂等，不重复建清单）
    this.sendHelloAck(st);
  }

  private onHelloAck(st: SessionState, at: number): void {
    if (st.status !== 'handshake') return; // 迟到的 hello-ack
    st.helloTimerGen++;
    st.helloTimeoutAt = null;
    st.status = 'open';
    st.openedAt = at;
    this.log(st.session, 'session-open', `发起端收到握手确认，会话 ${st.session} 进入数据传送，旧握手计时器（代号 ${st.helloTimerGen}）失效`);
    this.pumpWindow(st);
  }

  private onData(st: SessionState, pdu: ReliablePdu, hostId: string, at: number): void {
    if (hostId !== st.responderId) return; // 数据帧只在接收端处理
    if (!st.receiverReady || st.status === 'failed' || st.status === 'cancelled') return;
    const seq = pdu.seq;
    const content = pdu.content ?? '';

    // 冲突重复：同序号曾收到过，但本次内容与已存内容不同 → 会话失败
    const existed = st.cache.find((c) => c.seq === seq);
    if (existed && existed.content !== content) {
      this.log(st.session, 'data-conflict', `块 ${seq} 出现内容冲突的重复副本，会话失败`, { blockSeq: seq });
      this.fail(st, `块 ${seq} 冲突重复块`);
      return;
    }

    const check = checkBlockAgainstManifest(st.manifest!, {
      seq,
      content,
      length: pdu.length ?? -1,
      blockHash: pdu.blockHash,
    });
    if (!check.ok) {
      this.log(st.session, 'data-reject', check.reason, { blockSeq: seq });
      return;
    }

    // 重复块（内容一致，含交付后的迟到重传）：不重复交付、不重复入缓存，但补发 ACK
    // —— 应对「确认帧丢失 → 发送端超时重传」，帮助发送端收齐确认，应用交付仍只有一次
    if (st.ackedSeqs.includes(seq)) {
      this.log(st.session, 'data-duplicate',
        st.receiverDelivered
          ? `块 ${seq} 在接收端交付后重复到达，去重不重复交付，补发确认以解除发送端重传`
          : `块 ${seq} 重复到达，去重不重复交付，补发确认`,
        { blockSeq: seq });
      const entry = st.cache.find((c) => c.seq === seq);
      if (entry) entry.arrivals++;
      this.sendAck(st, seq);
      return;
    }

    if (st.receiverDelivered) return; // 交付后才出现的未见过块号不符合清单语义，防御性忽略

    st.cache.push({ seq, content, length: pdu.length!, hash: pdu.blockHash!, at, arrivals: 1 });
    st.ackedSeqs.push(seq);
    this.log(st.session, 'data-recv', `块 ${seq} 完整到达并通过清单校验，进入接收缓存`, { blockSeq: seq });

    // 顺序消费：从 recvBase 起连续的块立即交给顺序流
    let consumed = false;
    while (st.cache.some((c) => c.seq === st.recvBase)) {
      st.recvBase++;
      consumed = true;
    }
    const ooo = st.cache.filter((c) => c.seq >= st.recvBase).length;
    if (ooo > st.maxOutOfOrder) st.maxOutOfOrder = ooo;
    if (consumed) this.log(st.session, 'window-slide', `接收顺序游标推进到 ${st.recvBase}/${st.manifest!.totalBlocks}，当前乱序缓存 ${ooo} 块（峰值 ${st.maxOutOfOrder}）`);

    this.sendAck(st, seq);

    // 全部块顺序齐备且摘要一致：接收端向应用交付且仅交付一次（发起端 status 不受影响）
    if (st.recvBase === st.manifest!.totalBlocks && !st.receiverDelivered) {
      const ordered = st.cache
        .slice()
        .sort((a, b) => a.seq - b.seq)
        .map((c) => c.content);
      const assembled = assembleAndVerify(st.manifest!, ordered);
      if (!assembled.ok) {
        this.fail(st, assembled.reason);
        return;
      }
      st.receiverDelivered = true;
      st.deliveredAt = at;
      const record: DeliveryRecord = {
        session: st.session,
        at,
        totalBlocks: st.manifest!.totalBlocks,
        totalBytes: st.manifest!.totalBytes,
        messageHash: st.manifest!.messageHash,
        content: assembled.content,
      };
      this.rt.deliveries.push(record);
      this.log(st.session, 'deliver', `全部 ${st.manifest!.totalBlocks} 块顺序齐备且 SHA-256 摘要一致，接收端向应用交付一次（t=${at}ms）`);
    }
  }

  private onAck(st: SessionState, pdu: ReliablePdu, at: number): void {
    // ACK 只在发起端生效；发起端生命周期 status 与接收端标志相互独立
    if (st.status !== 'open' && st.status !== 'delivered') return;
    const seq = pdu.seq;
    if (!Number.isInteger(seq) || seq < 0 || seq >= st.sender.length) {
      this.log(st.session, 'data-reject', `确认块号 ${seq} 超出会话清单，拒绝`);
      return;
    }
    const block = st.sender[seq];
    if (block.acked) {
      this.log(st.session, 'ack-recv', `块 ${seq} 的确认重复到达，忽略（计时器早已失效）`, { blockSeq: seq });
      return;
    }
    block.acked = true;
    block.timerGen++; // 显式作废尚未触发的计时器
    block.timeoutAt = null;
    this.log(st.session, 'ack-recv', `块 ${seq} 获确认，计时器代号 ${block.timerGen} 失效；未确认范围 ${this.unackedRange(st)}`,
      { blockSeq: seq });
    if (st.sender.every((b) => b.acked)) {
      st.status = 'delivered';
      st.deliveredAt = st.deliveredAt ?? at;
      this.log(st.session, 'deliver', `发起端全部块获确认，会话 ${st.session} 传送完成`);
    }
    this.pumpWindow(st);
  }

  // ---------------------------------------------------------------- 超时

  /** 最近一个待触发的可靠层计时器时刻（握手 + 每块计时器），无则 null */
  nextTimerTime(): number | null {
    let t: number | null = null;
    const consider = (x: number | null) => {
      if (x !== null && (t === null || x < t)) t = x;
    };
    for (const st of Object.values(this.rt.sessions)) {
      if (st.status !== 'open' && st.status !== 'handshake') continue;
      consider(st.helloTimeoutAt);
      for (const b of st.sender) consider(b.timeoutAt);
    }
    return t;
  }

  /** 触发 now 时刻全部到期计时器；同刻 ACK 已由引擎在更早阶段处理，故这里只处理仍未确认者 */
  fireTimeouts(now: number): void {
    const codes = Object.keys(this.rt.sessions).sort();
    for (const code of codes) {
      const st = this.rt.sessions[code];
      if (st.status !== 'open' && st.status !== 'handshake') continue;
      if (st.helloTimeoutAt !== null && st.helloTimeoutAt <= now) {
        const gen = st.helloTimerGen;
        st.helloTimeoutAt = null;
        this.log(st.session, 'timer-fire', `握手计时器到期（代号 ${gen}）`);
        if (st.helloAttempts - 1 >= st.maxRetries) {
          this.fail(st, '握手帧重试用尽');
          continue;
        }
        st.helloTimerGen++; // 旧计时器先失效
        this.sendHello(st); // 新计时器随实际链路发送完成重设
      }
      if (st.status !== 'open') continue;
      for (const block of st.sender) {
        if (block.timeoutAt === null || block.timeoutAt > now) continue;
        const gen = block.timerGen;
        block.timeoutAt = null; // 批量重传：先使这批块的旧计时器失效
        this.log(st.session, 'timer-fire', `块 ${block.seq} 计时器到期（代号 ${gen}）`, { blockSeq: block.seq });
        if (block.acked) {
          this.log(st.session, 'timer-cancel', `块 ${block.seq} 已确认，迟到计时器失效，不重传`, { blockSeq: block.seq });
          continue;
        }
        if (block.attempts - 1 >= st.maxRetries) {
          this.fail(st, `块 ${block.seq} 已用尽 ${st.maxRetries} 次重试`);
          break;
        }
        block.timerGen++;
        this.sendDataBlock(st, block.seq, true); // 重传帧同样进交换机队列，新计时器随本次发送完成重设
      }
    }
  }

  // ---------------------------------------------------------------- 故障

  /** 按 会话 + 方向 + 发送序次 确定性匹配故障规则（replay 副本不再二次命中） */
  matchFault(meta: FrameReliableMeta): FaultEffect | null {
    if (meta.replay) return null;
    const rule = this.rt.faults.find(
      (r) =>
        (r.session === '' || r.session === meta.session) &&
        r.direction === meta.direction &&
        r.sendOrder === meta.sendOrder,
    );
    return rule ? { ruleId: rule.id, action: rule.action, delayMs: rule.delayMs } : null;
  }

  /** 引擎应用故障后回调登记命中计数与一次性规则 */
  noteFaultApplied(ruleId: string, meta: FrameReliableMeta, at: number): void {
    const rule = this.rt.faults.find((r) => r.id === ruleId);
    if (!rule) return;
    rule.hits++;
    const kindMap: Record<FaultAction, ReliableEventKind> = {
      drop: 'fault-drop',
      duplicate: 'fault-duplicate',
      delay: 'fault-delay',
    };
    this.log(meta.session, kindMap[rule.action],
      `故障规则 ${ruleId} 命中：${rule.direction} 方向序次 ${rule.sendOrder} → ${rule.action}${rule.action === 'delay' ? ` +${rule.delayMs}ms` : ''}（t=${at}ms）`,
      { blockSeq: meta.seq });
    if (rule.once) this.rt.faults = this.rt.faults.filter((r) => r.id !== ruleId);
  }

  // ---------------------------------------------------------------- 辅助

  private fail(st: SessionState, reason: string): void {
    if (st.status === 'failed' || st.status === 'delivered') return;
    st.status = 'failed';
    st.failReason = reason;
    st.failedUnacked = st.sender.filter((b) => !b.acked).map((b) => b.seq);
    for (const b of st.sender) {
      b.timeoutAt = null;
      b.timerGen++;
    }
    st.helloTimeoutAt = null;
    st.helloTimerGen++;
    this.log(st.session, 'fail',
      `会话 ${st.session} 失败：${reason}；保留未确认块范围 ${this.unackedRange(st)}，不宣布成功`);
  }

  private unackedRange(st: SessionState): string {
    const seqs = st.sender.filter((b) => !b.acked).map((b) => b.seq);
    if (seqs.length === 0) return '（无）';
    return `[${seqs[0]}..${seqs[seqs.length - 1]}] 共 ${seqs.length} 块`;
  }

  // ---------------------------------------------------------------- 查询

  listSessions(): SessionState[] {
    return Object.values(this.rt.sessions).sort((a, b) => a.createdAt - b.createdAt);
  }

  /** 新增故障规则（面板用） */
  addFault(rule: Omit<FaultRule, 'id' | 'hits'>): FaultRule {
    const full: FaultRule = { ...rule, id: `flt_${this.rt.nextFaultSeq++}`, hits: 0 };
    this.rt.faults.push(full);
    return full;
  }

  removeFault(id: string): void {
    this.rt.faults = this.rt.faults.filter((r) => r.id !== id);
  }

  clearFaults(): void {
    this.rt.faults = [];
  }
}

export type { FaultDirection };
