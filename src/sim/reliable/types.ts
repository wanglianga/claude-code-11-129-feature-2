/**
 * 教学可靠传送会话的数据类型。
 *
 * 会话建立在父任务的二层虚构帧之上：每个可靠协议数据单元（PDU）序列化为一段
 * JSON 文本，作为一帧二层帧的有效载荷承载；帧上额外带 meta 标注所属会话与发送序次，
 * 供本地故障面板按「会话 + 方向 + 发送序次」确定性地注入故障。
 * 全程不接任何真实传输服务。
 */

/** 会话状态 */
export type SessionStatus =
  | 'handshake' // 握手进行中（发起方等待握手确认）
  | 'open' // 握定清单，数据传送中
  | 'delivered' // 全部块顺序齐备且摘要一致，应用已交付且仅交付一次
  | 'failed' // 重试耗尽或收到冲突块，会话失败
  | 'cancelled'; // 用户取消，游标与确认全部作废

/** PDU 种类 */
export type PduKind = 'hello' | 'hello-ack' | 'data' | 'ack';

/** 可靠协议数据单元：承载在二层帧 payload 中的虚构教学报文 */
export interface ReliablePdu {
  kind: PduKind;
  /** 会话代号：每次新建会话都不同（项目内唯一，不回绕复用） */
  session: string;
  /** 数据块序号，从 0 开始，不回绕；握手/确认类 PDU 按语义使用 seq 字段 */
  seq: number;
  /** 数据块文本内容（仅 data PDU） */
  content?: string;
  /** 该数据块的 SHA-256 摘要（仅 data PDU），接收端据此拒绝残缺/篡改块 */
  blockHash?: string;
  /** 数据块字节长度（仅 data PDU） */
  length?: number;
  /** 握手清单：总块数 */
  totalBlocks?: number;
  /** 握手清单：总字节数 */
  totalBytes?: number;
  /** 握手清单：整条消息的 SHA-256 摘要 */
  messageHash?: string;
  /** 握手清单：逐块长度与摘要（接收端据此拒绝块号/长度/内容摘要不符的块） */
  blocks?: BlockManifestEntry[];
  /** 每块重试上限（首次发送不计重试） */
  maxRetries?: number;
}

/** 一个顺序块的清单条目（发送端与接收端共同握定） */
export interface BlockManifestEntry {
  seq: number;
  length: number;
  hash: string;
}

/** 握定的会话清单：总块数、总字节数、消息摘要与逐块清单 */
export interface SessionManifest {
  totalBlocks: number;
  totalBytes: number;
  messageHash: string;
  blocks: BlockManifestEntry[];
}

/** 发送端单个块的运行态 */
export interface SenderBlockState {
  seq: number;
  /** 已发送次数（首次发送记 1）；attempts - 1 即已用掉的重试次数 */
  attempts: number;
  /** 最近一次链路发送完成时刻，超时从该时刻起算；未发出为 null */
  lastSentDoneAt: number | null;
  /** 最近一次排定的超时时刻；旧计时器随重传失效，以此值为准 */
  timeoutAt: number | null;
  /** 计时器代号，每次（重）设定自增，迟到计时器凭代号失效 */
  timerGen: number;
  acked: boolean;
  /** 该块在本会话内的发送序次（首次 1，重传 2、3…），故障面板按此匹配 */
  sendOrder: number;
}

/** 接收端缓存的一个合法乱序块 */
export interface ReceiverCacheEntry {
  seq: number;
  content: string;
  length: number;
  hash: string;
  /** 完整到达时刻 */
  at: number;
  /** 第几次到达（重复块只累加计数，不重复交付） */
  arrivals: number;
}

/** 应用交付日志条目：一条消息在一个会话中只允许出现一次 */
export interface DeliveryRecord {
  session: string;
  at: number;
  totalBlocks: number;
  totalBytes: number;
  messageHash: string;
  content: string;
}

/** 故障动作 */
export type FaultAction = 'drop' | 'duplicate' | 'delay';

/** 故障方向（相对会话发起方；control 承载握手帧） */
export type FaultDirection = 'data' | 'ack' | 'control';

/**
 * 本地故障规则：按 会话 + 方向 + 发送序次 确定性匹配。
 * sendOrder 从 1 开始：该方向上该会话第 N 次实际链路发送。
 * session 为空串时匹配任意会话；once=true 只作用一次后自动移除。
 */
export interface FaultRule {
  id: string;
  session: string;
  direction: FaultDirection;
  sendOrder: number;
  action: FaultAction;
  /** delay 动作附加的额外延迟（毫秒，非负整数） */
  delayMs: number;
  once: boolean;
  /** 已命中次数（运行态统计，持久化随工程保存） */
  hits: number;
}

/** 故障注入结果（引擎处理帧发送完成时据此动作） */
export interface FaultEffect {
  ruleId: string;
  action: FaultAction;
  delayMs: number;
}

/** 二层帧上挂载的可靠会话元数据（随帧持久化，刷新后仍可驱动会话） */
export interface FrameReliableMeta {
  session: string;
  direction: FaultDirection;
  /** 该会话该方向上的发送序次（从 1 起），故障面板据此确定性匹配 */
  sendOrder: number;
  pduKind: PduKind;
  /** PDU 中的块序号（控制帧为 -1） */
  seq: number;
  /** 是否为故障 duplicate 产生的重放副本（重放副本不再二次命中故障规则） */
  replay?: boolean;
  /** 是否被 delay 故障推迟过到达时刻（仅展示用） */
  delayed?: boolean;
  /** PDU 承载文本（引擎不解读，到达主机后交回会话层解析） */
  payloadText: string;
}

/** 会话层使用的链路发送抽象，由二层引擎实现（重传帧与普通帧一样进交换机队列） */
export interface ReliableTransportRequest {
  fromHostId: string;
  toHostId: string;
  payloadText: string;
  payloadBytes: number;
  meta: Omit<FrameReliableMeta, 'payloadText'>;
}

export interface ReliableTransport {
  /** 排入主机单网卡 FIFO；返回本次实验帧号与预计链路发送完成/到达时刻 */
  enqueue(
    req: ReliableTransportRequest,
  ): { ok: true; frameNo: number; txDoneAt: number; arriveAt: number } | { ok: false; error: string };
  now(): number;
}

/** 一个会话的完整可持久化运行态 */
export interface SessionState {
  session: string;
  initiatorId: string;
  responderId: string;
  status: SessionStatus;
  manifest: SessionManifest | null;
  /** 发送窗最多容纳的未确认块数 */
  windowSize: number;
  /** 每块发送超时（毫秒） */
  timeoutMs: number;
  /** 每块重试上限（首次发送不计） */
  maxRetries: number;
  /** 原始消息文本 */
  message: string;
  /** 块文本 */
  chunks: string[];
  // ---- 发送端 ----
  sender: SenderBlockState[];
  /** 已取得发送资格的最大块序号（滑窗推进用） */
  nextToSend: number;
  /** 数据方向下一块的发送序次（故障匹配用） */
  dataSendOrder: number;
  /** 确认方向下一帧的发送序次（故障匹配用） */
  ackSendOrder: number;
  /** 握手机底的发送序次（hello/hello-ack 控制帧也走链路，可被故障作用） */
  controlSendOrder: number;
  /** 握手帧最近一次链路发送完成时刻与超时时刻（hello 丢失时重发握手） */
  helloDoneAt: number | null;
  helloTimeoutAt: number | null;
  helloTimerGen: number;
  helloAttempts: number;
  // ---- 接收端 ----
  /** 接收端是否已握定清单（收到合法 hello）；与发起端 status 独立，避免单状态混淆两端 */
  receiverReady: boolean;
  /** 接收端是否已完成顺序拼装并向应用交付一次（之后重复块只去重补发 ACK） */
  receiverDelivered: boolean;
  /** 期望的下一个顺序块序号 */
  recvBase: number;
  cache: ReceiverCacheEntry[];
  /** 已确认过的块序号集合（迟到重复块据此去重） */
  ackedSeqs: number[];
  // ---- 统计与归档 ----
  /** 数据块实际链路发送总次数（含重传，用于实验对比重传数） */
  dataFrameCount: number;
  /** 确认帧实际链路发送总次数 */
  ackFrameCount: number;
  /** 接收端缓存过的乱序块峰值（选择重传的乱序占用） */
  maxOutOfOrder: number;
  /** 失败时仍未确认的块序号范围（保留，不能宣布成功） */
  failedUnacked: number[];
  /** 失败原因 */
  failReason: string | null;
  createdAt: number;
  /** 交付时刻（仅 delivered） */
  deliveredAt: number | null;
  /** 握手完成时刻 */
  openedAt: number | null;
}

/** 可靠会话层整体运行态（随 Project 持久化，刷新不重置计时器与重试计数） */
export interface ReliableRuntime {
  /** 会话代号分配计数，保证每次新建都不同 */
  nextSessionSeq: number;
  /** 会话事件序号分配计数 */
  nextEventSeq: number;
  /** 故障规则 id 分配计数 */
  nextFaultSeq: number;
  sessions: Record<string, SessionState>;
  /** 故障规则（本地面板配置，不涉及任何真实网络） */
  faults: FaultRule[];
  /** 应用交付日志（跨会话，每条消息仅一次） */
  deliveries: DeliveryRecord[];
  /** 会话事件日志（独立于二层引擎日志，便于面板过滤展示） */
  events: ReliableEvent[];
}

/** 可靠会话事件种类 */
export type ReliableEventKind =
  | 'session-create'
  | 'handshake-send'
  | 'handshake-retransmit'
  | 'handshake-ack'
  | 'session-open'
  | 'data-send'
  | 'data-retransmit'
  | 'data-recv'
  | 'data-duplicate'
  | 'data-reject'
  | 'data-conflict'
  | 'ack-send'
  | 'ack-recv'
  | 'timer-arm'
  | 'timer-fire'
  | 'timer-cancel'
  | 'window-slide'
  | 'deliver'
  | 'fail'
  | 'cancel'
  | 'fault-drop'
  | 'fault-duplicate'
  | 'fault-delay';

export interface ReliableEvent {
  seq: number;
  time: number;
  session: string;
  kind: ReliableEventKind;
  detail: string;
  blockSeq?: number;
  frameNo?: number;
}
