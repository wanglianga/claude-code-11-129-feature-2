// 实验台核心数据类型定义。
// 所有帧均为内存中的虚构教学帧，不读取或发送任何真实网卡流量。

import type { FrameReliableMeta, ReliableRuntime } from './reliable/types';

/** 设备类型：主机或交换机 */
export type DeviceKind = 'host' | 'switch';

/** 交换机队列模型：共享 FIFO（存在队头阻塞）或每出口独立 FIFO（可并发） */
export type QueueModel = 'shared' | 'per-port';

/** 48 位 MAC 地址，统一存为小写、冒号分隔十六进制，如 0a:1b:2c:3d:4e:5f */
export type MacAddress = string;

export const BROADCAST_MAC: MacAddress = 'ff:ff:ff:ff:ff:ff';

export interface HostConfig {
  kind: 'host';
  id: string;
  name: string;
  mac: MacAddress;
  x: number;
  y: number;
}

export interface SwitchConfig {
  kind: 'switch';
  id: string;
  name: string;
  x: number;
  y: number;
  /** 交换机端口数（编号 0..portCount-1） */
  portCount: number;
  /** 总缓冲容量，按帧副本数计 */
  bufferCapacity: number;
  /** 队列模型：共享 FIFO 或每出口 FIFO */
  queueModel: QueueModel;
  /** 学习项寿命（毫秒），到点未刷新即老化 */
  agingMs: number;
}

export type DeviceConfig = HostConfig | SwitchConfig;

/**
 * 点对点全双工链路。
 * 每个方向独立计时：序列化耗时 = ceil(载荷字节数 / 每毫秒速率) 毫秒，
 * 再加整数毫秒传播延迟；本教学模型忽略帧头序列化开销。
 */
export interface LinkConfig {
  id: string;
  a: { deviceId: string; port: number };
  b: { deviceId: string; port: number };
  /** 每毫秒可序列化的字节数（正数） */
  rateBytesPerMs: number;
  /** 传播延迟（非负整数毫秒） */
  propagationMs: number;
  /** 是否处于接通状态；拔线后在途帧丢弃，重插不复活 */
  connected: boolean;
}

/** 教学帧（虚构，非标准以太帧的完整实现，仅保留二层教学所需字段） */
export interface Frame {
  /** 本次实验唯一编号 */
  frameNo: number;
  src: MacAddress;
  dst: MacAddress;
  /** 有效载荷字节数，必须为正整数 */
  payloadBytes: number;
  /**
   * 转发预算：教学专用字段，标准以太帧中不存在。
   * 交换机收到预算为 0 的帧即丢弃；否则所有转发副本统一减 1。
   */
  budget: number;
  /** 可靠会话帧元数据；普通手工教学帧不带此字段 */
  reliable?: FrameReliableMeta;
}

/** 源主机网卡完成一次链路发送的事件（可靠会话计时器从该时刻起算） */
export interface HostTxDoneEvent {
  frameNo: number;
  copyId: string;
  hostId: string;
  /** 序列化完成、网卡释放的模拟时刻 */
  at: number;
  reliable?: FrameReliableMeta;
}

/** 一条学习表项 */
export interface LearningEntry {
  mac: MacAddress;
  port: number;
  /** 最后一次收到该源地址帧的模拟时刻（毫秒），老化以此为基准 */
  learnedAt: number;
}

/** 队列中缓冲的一个帧副本 */
export interface QueuedFrame {
  /** 同一原始帧在同一交换机内的副本标识 */
  copyId: string;
  frame: Frame;
  /** 进入缓冲的时刻 */
  enqueuedAt: number;
  /** 目标出口端口 */
  outPort: number;
}

/** 链路上正在传输的帧（某一方向） */
export interface InFlightFrame {
  copyId: string;
  /** 所在链路 id，拔线时据此丢弃在途帧 */
  linkId: string;
  frame: Frame;
  /** 发送方设备与端口 */
  from: { deviceId: string; port: number };
  /** 接收方设备与端口 */
  to: { deviceId: string; port: number };
  /** 帧完整到达（可被处理）的模拟时刻 */
  arriveAt: number;
  /** 开始发送的时刻（副本开始发送即释放缓冲） */
  sentAt: number;
  /** 源主机网卡完成序列化的时刻（可靠会话计时器从该时刻起算；交换机副本等于 sentAt） */
  txDoneAt: number;
}

/** 交换机内部可变运行态 */
export interface SwitchRuntime {
  /** MAC 学习表 */
  table: LearningEntry[];
  /** 共享 FIFO（queueModel = 'shared' 时使用） */
  sharedQueue: QueuedFrame[];
  /** 每出口 FIFO（queueModel = 'per-port' 时使用） */
  portQueues: QueuedFrame[][];
  /** 当前已占用缓冲（副本数） */
  bufferUsed: number;
  /** 各出口正在发送的副本及完成时刻；共享模型下整台交换机同时只发一帧 */
  transmitting: ({ copyId: string; frame: Frame; outPort: number; finishAt: number } | null)[];
}

export interface HostRuntime {
  /** 主机已完整收到的帧记录（用于界面展示与测试断言） */
  received: { frame: Frame; at: number; fromPort: number }[];
  /** 主机网卡出口占用到的时刻：单网卡 FIFO，同主机连发帧依次序列化 */
  linkBusyUntil: number;
}

/** 日志事件种类 */
export type LogKind =
  | 'send'        // 主机发出帧
  | 'tx-done'     // 出口完成序列化（发送器释放）
  | 'arrive'      // 帧完整到达某设备
  | 'learn'       // 学习 / 刷新学习项
  | 'move'        // 地址移动，覆盖旧端口
  | 'unicast'     // 已知单播转发
  | 'flood'       // 未知 / 广播洪泛
  | 'drop-budget' // 预算耗尽丢弃
  | 'drop-buffer' // 缓冲不足整帧丢弃
  | 'drop-same-port' // 目的学习项指向入口，丢弃
  | 'drop-nolink' // 目标出口无可用链路，丢弃
  | 'drop-input'  // 从断开端口到达（理论上不会出现，留作防御）
  | 'age'         // 学习项老化
  | 'deliver'     // 帧交付主机
  | 'link-down'   // 拔线，在途帧丢弃
  | 'link-up'     // 重插（不复活在途帧）
  | 'fault-drop'      // 本地故障：确定性丢帧
  | 'fault-duplicate' // 本地故障：确定性重复
  | 'fault-delay';    // 本地故障：确定性延迟

export interface LogEvent {
  /** 事件序号（暂停/恢复后保持连续） */
  seq: number;
  /** 模拟时刻（毫秒） */
  time: number;
  kind: LogKind;
  deviceId?: string;
  port?: number;
  frameNo?: number;
  detail: string;
}

/** 一帧从发出到交付/丢弃的逐跳记录 */
export interface HopRecord {
  frameNo: number;
  /** 网络范围内的副本序号，便于区分洪泛出的多个副本 */
  copyId: string;
  at: number;
  deviceId: string;
  inPort: number | null; // 主机发出时为 null
  action: LogKind;
  outPorts: number[];
  note: string;
}

/** 可整体持久化的工程（拓扑 + 运行态 + 时钟） */
export interface Project {
  version: 1;
  name: string;
  devices: DeviceConfig[];
  links: LinkConfig[];
  /** 学习寿命等链路参数均随工程保存 —— 学习寿命位于交换机配置内 */
  nextFrameNo: number;
  nextEventSeq: number;
  /** 副本 id 分配计数器，保证网络范围内 copyId 唯一 */
  nextCopyId: number;
  now: number;
  switchRuntime: Record<string, SwitchRuntime>;
  hostRuntime: Record<string, HostRuntime>;
  inFlight: InFlightFrame[];
  /** 待处理的源主机链路发送完成事件（可靠层计时器起算与故障注入点） */
  hostTxDones: HostTxDoneEvent[];
  logs: LogEvent[];
  hops: HopRecord[];
  /** 已发帧档案（发帧面板历史） */
  sentFrames: { frame: Frame; at: number; fromHostId: string }[];
  /** 可靠传送会话层运行态（会话、发送窗、接收缓存、故障规则、交付日志） */
  reliable: ReliableRuntime;
}
