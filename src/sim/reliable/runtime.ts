/** 可靠会话运行态工厂与轻量迁移（随 Project 整体持久化） */
import { ReliableRuntime, SessionState } from './types';

export function createReliableRuntime(): ReliableRuntime {
  return {
    nextSessionSeq: 1,
    nextEventSeq: 1,
    nextFaultSeq: 1,
    sessions: {},
    faults: [],
    deliveries: [],
    events: [],
  };
}

/** 引擎/存档恢复时补齐可靠层字段，保证旧工程与历史自动存档可继续运行 */
export function migrateReliableRuntime(raw: Partial<ReliableRuntime> | undefined): ReliableRuntime {
  const rt = createReliableRuntime();
  if (!raw || typeof raw !== 'object') return rt;
  rt.nextSessionSeq = raw.nextSessionSeq ?? 1;
  rt.nextEventSeq = raw.nextEventSeq ?? 1;
  rt.nextFaultSeq = raw.nextFaultSeq ?? 1;
  rt.faults = Array.isArray(raw.faults) ? raw.faults : [];
  rt.deliveries = Array.isArray(raw.deliveries) ? raw.deliveries : [];
  rt.events = Array.isArray(raw.events) ? raw.events : [];
  rt.sessions = {};
  for (const [code, s] of Object.entries(raw.sessions ?? {})) {
    rt.sessions[code] = migrateSession(s);
  }
  return rt;
}

function migrateSession(s: Partial<SessionState>): SessionState {
  return {
    session: s.session!,
    initiatorId: s.initiatorId!,
    responderId: s.responderId!,
    status: s.status ?? 'handshake',
    manifest: s.manifest ?? null,
    windowSize: s.windowSize ?? 3,
    timeoutMs: s.timeoutMs ?? 100,
    maxRetries: s.maxRetries ?? 3,
    message: s.message ?? '',
    chunks: Array.isArray(s.chunks) ? s.chunks : [],
    sender: Array.isArray(s.sender)
      ? s.sender.map((b) => ({
          seq: b.seq,
          attempts: b.attempts ?? 1,
          lastSentDoneAt: b.lastSentDoneAt ?? null,
          timeoutAt: b.timeoutAt ?? null,
          timerGen: b.timerGen ?? 0,
          acked: b.acked ?? false,
          sendOrder: b.sendOrder ?? 0,
        }))
      : [],
    nextToSend: s.nextToSend ?? 0,
    dataSendOrder: s.dataSendOrder ?? 0,
    ackSendOrder: s.ackSendOrder ?? 0,
    controlSendOrder: s.controlSendOrder ?? 0,
    helloDoneAt: s.helloDoneAt ?? null,
    helloTimeoutAt: s.helloTimeoutAt ?? null,
    helloTimerGen: s.helloTimerGen ?? 0,
    helloAttempts: s.helloAttempts ?? 0,
    receiverReady: s.receiverReady ?? false,
    receiverDelivered: s.receiverDelivered ?? false,
    recvBase: s.recvBase ?? 0,
    cache: Array.isArray(s.cache) ? s.cache : [],
    ackedSeqs: Array.isArray(s.ackedSeqs) ? s.ackedSeqs : [],
    dataFrameCount: s.dataFrameCount ?? 0,
    ackFrameCount: s.ackFrameCount ?? 0,
    maxOutOfOrder: s.maxOutOfOrder ?? 0,
    failedUnacked: Array.isArray(s.failedUnacked) ? s.failedUnacked : [],
    failReason: s.failReason ?? null,
    createdAt: s.createdAt ?? 0,
    deliveredAt: s.deliveredAt ?? null,
    openedAt: s.openedAt ?? null,
  };
}
