import { create } from 'zustand';
import { Engine } from '../sim/engine';
import {
  addDevice,
  addLink,
  createProject,
  engineOf,
  makeHost,
  makeLink,
  makeSwitch,
  removeDevice,
  removeLink,
  resizeSwitchPorts,
  resetSimulation,
  uid,
} from '../sim/project';
import { SCENARIOS } from '../sim/presets';
import {
  DeviceConfig,
  Frame,
  LinkConfig,
  MacAddress,
  Project,
  QueueModel,
  SwitchConfig,
} from '../sim/types';
import { macFromIndex, normalizeMac, validateLinkParams, validateTopology } from '../sim/validation';
import {
  clearAutosave,
  deleteProject as dbDelete,
  getAutosave,
  listProjects,
  loadProject as dbLoad,
  ProjectMeta,
  putAutosave,
  projectFromJson,
  saveProject as dbSave,
} from '../db/projectStore';

export type Tool = 'select' | 'host' | 'switch' | 'link' | 'delete';

export type Selection =
  | { type: 'device'; id: string }
  | { type: 'link'; id: string }
  | null;

interface LabState {
  project: Project;
  tool: Tool;
  selection: Selection;
  /** 连线模式下已点选的第一个端口 */
  linkStart: { deviceId: string; port: number } | null;
  running: boolean;
  autoSave: boolean;
  notice: string | null;
  savedProjects: ProjectMeta[];
  /** 逐跳详情中正在追踪的帧号 */
  trackedFrameNo: number | null;
  hostSeq: number;
  switchSeq: number;

  setTool: (t: Tool) => void;
  setSelection: (s: Selection) => void;
  setNotice: (n: string | null) => void;
  setTrackedFrame: (n: number | null) => void;

  loadScenario: (id: string) => void;
  newProject: () => void;
  addHostAt: (x: number, y: number) => void;
  addSwitchAt: (x: number, y: number) => void;
  moveDevice: (id: string, x: number, y: number) => void;
  deleteSelection: () => void;
  removeDeviceById: (id: string) => void;
  removeLinkById: (id: string) => void;

  clickPort: (deviceId: string, port: number) => void;
  cancelLinkStart: () => void;
  toggleLinkConnected: (id: string) => void;
  updateLink: (id: string, patch: Partial<Pick<LinkConfig, 'rateBytesPerMs' | 'propagationMs'>>) => void;
  updateHost: (id: string, patch: { name?: string; mac?: string }) => void;
  updateSwitch: (
    id: string,
    patch: Partial<Pick<SwitchConfig, 'name' | 'portCount' | 'bufferCapacity' | 'agingMs' | 'queueModel'>>,
  ) => void;

  sendFrame: (hostId: string, dst: string, payloadBytes: number, budget: number) => Frame | null;
  createReliable: (
    senderId: string,
    receiverId: string,
    message: string,
    opts: { blockSize: number; windowSize: number; timeoutMs: number; maxRetries: number },
  ) => string | null;
  cancelReliable: (code: string) => void;
  addFaultRule: (rule: {
    session: string;
    direction: 'data' | 'ack' | 'control';
    sendOrder: number;
    action: 'drop' | 'duplicate' | 'delay';
    delayMs: number;
    once: boolean;
  }) => void;
  removeFaultRule: (id: string) => void;
  clearFaultRules: () => void;
  /** 一键编排可靠会话教学实验：重置运行态 → 建三块消息会话 → 注入确定性故障 */
  runReliableExperiment: (kind: 'clean' | 'middle-drop' | 'ack-drop') => void;
  step: () => number;
  runUntil: (target: number) => void;
  runIdle: () => void;
  setRunning: (r: boolean) => void;
  resetSim: () => void;

  refreshSaved: () => Promise<void>;
  saveCurrent: (name?: string) => Promise<void>;
  loadSaved: (id: string) => Promise<void>;
  deleteSaved: (id: string) => Promise<void>;
  restoreAutosave: () => Promise<boolean>;
  persistAutosave: () => Promise<void>;
  exportJson: () => string;
  importJson: (text: string) => void;
}

const DEFAULT_RATE = 10;
const DEFAULT_PROP = 1;

export const useLab = create<LabState>((set, get) => {
  /** 变更后触发 React 更新（引擎原地修改工程，这里换 project 引用） */
  const bump = (patch?: Partial<LabState>) => set({ project: { ...get().project }, ...patch });

  const eng = (): Engine => engineOf(get().project);

  return {
    project: SCENARIOS[0].build(),
    tool: 'select',
    selection: null,
    linkStart: null,
    running: false,
    autoSave: true,
    notice: null,
    savedProjects: [],
    trackedFrameNo: null,
    hostSeq: 4,
    switchSeq: 2,

    setTool: (t) => set({ tool: t, linkStart: null }),
    setSelection: (s) => set({ selection: s }),
    setNotice: (n) => set({ notice: n }),
    setTrackedFrame: (n) => set({ trackedFrameNo: n }),

    loadScenario: (id) => {
      const def = SCENARIOS.find((s) => s.id === id);
      if (!def) return;
      set({
        project: def.build(),
        selection: null,
        linkStart: null,
        running: false,
        trackedFrameNo: null,
        notice: `已载入场景：${def.title}`,
        hostSeq: 4,
        switchSeq: 2,
      });
    },

    newProject: () =>
      set({
        project: createProject('我的实验工程'),
        selection: null,
        linkStart: null,
        running: false,
        trackedFrameNo: null,
        notice: '已新建空白工程',
        hostSeq: 1,
        switchSeq: 1,
      }),

    addHostAt: (x, y) => {
      const n = get().hostSeq;
      const h = makeHost(`H${n}`, x, y, n);
      addDevice(get().project, h);
      bump({ hostSeq: n + 1, selection: { type: 'device', id: h.id }, tool: 'select' });
    },

    addSwitchAt: (x, y) => {
      const n = get().switchSeq;
      const s = makeSwitch(`SW${n}`, x, y);
      addDevice(get().project, s);
      bump({ switchSeq: n + 1, selection: { type: 'device', id: s.id }, tool: 'select' });
    },

    moveDevice: (id, x, y) => {
      const d = get().project.devices.find((v) => v.id === id);
      if (!d) return;
      d.x = Math.max(20, x);
      d.y = Math.max(20, y);
      bump();
    },

    deleteSelection: () => {
      const sel = get().selection;
      if (!sel) return;
      if (sel.type === 'device') get().removeDeviceById(sel.id);
      else get().removeLinkById(sel.id);
    },

    removeDeviceById: (id) => {
      removeDevice(get().project, id);
      bump({ selection: null });
    },

    removeLinkById: (id) => {
      removeLink(get().project, id);
      bump({ selection: null });
    },

    clickPort: (deviceId, port) => {
      const start = get().linkStart;
      if (!start) {
        set({ linkStart: { deviceId, port } });
        return;
      }
      if (start.deviceId === deviceId && start.port === port) {
        set({ linkStart: null });
        return;
      }
      const link = makeLink({ ...start }, { deviceId, port }, DEFAULT_RATE, DEFAULT_PROP);
      const err = addLink(get().project, link);
      if (err) {
        set({ notice: err, linkStart: null });
        return;
      }
      const topoErr = validateTopology(get().project.devices, get().project.links);
      if (topoErr) {
        removeLink(get().project, link.id);
        set({ notice: topoErr, linkStart: null });
        return;
      }
      bump({ linkStart: null, notice: '链路已建立，可在右侧检视器调整速率与传播延迟' });
    },

    cancelLinkStart: () => set({ linkStart: null }),

    toggleLinkConnected: (id) => {
      const link = get().project.links.find((l) => l.id === id);
      if (!link) return;
      eng().setLinkConnected(id, !link.connected);
      bump();
    },

    updateLink: (id, patch) => {
      const link = get().project.links.find((l) => l.id === id);
      if (!link) return;
      if (patch.rateBytesPerMs !== undefined) {
        const err = validateLinkParams(patch.rateBytesPerMs, link.propagationMs);
        if (err) return set({ notice: err });
        link.rateBytesPerMs = patch.rateBytesPerMs;
      }
      if (patch.propagationMs !== undefined) {
        const err = validateLinkParams(link.rateBytesPerMs, patch.propagationMs);
        if (err) return set({ notice: err });
        link.propagationMs = patch.propagationMs;
      }
      bump();
    },

    updateHost: (id, patch) => {
      const d = get().project.devices.find((v): v is Extract<DeviceConfig, { kind: 'host' }> => v.id === id && v.kind === 'host');
      if (!d) return;
      if (patch.name !== undefined) d.name = patch.name;
      if (patch.mac !== undefined) {
        const r = normalizeMac(patch.mac);
        if (!r.ok) return set({ notice: r.error });
        const dup = get().project.devices.some((v) => v.kind === 'host' && v.id !== id && v.mac === r.mac);
        if (dup) return set({ notice: 'MAC 地址与其他主机冲突' });
        d.mac = r.mac as MacAddress;
      }
      bump();
    },

    updateSwitch: (id, patch) => {
      const d = get().project.devices.find((v): v is Extract<DeviceConfig, { kind: 'switch' }> => v.id === id && v.kind === 'switch');
      if (!d) return;
      if (patch.name !== undefined) d.name = patch.name;
      if (patch.queueModel !== undefined) d.queueModel = patch.queueModel as QueueModel;
      if (patch.bufferCapacity !== undefined) {
        if (!Number.isInteger(patch.bufferCapacity) || patch.bufferCapacity <= 0)
          return set({ notice: '缓冲容量必须为正整数' });
        d.bufferCapacity = patch.bufferCapacity;
      }
      if (patch.agingMs !== undefined) {
        if (!Number.isInteger(patch.agingMs) || patch.agingMs <= 0)
          return set({ notice: '学习寿命必须为正整数毫秒' });
        d.agingMs = patch.agingMs;
      }
      if (patch.portCount !== undefined) {
        const usedPorts = new Set<number>();
        for (const l of get().project.links) {
          if (l.a.deviceId === id) usedPorts.add(l.a.port);
          if (l.b.deviceId === id) usedPorts.add(l.b.port);
        }
        if (Math.max(...usedPorts, -1) >= patch.portCount)
          return set({ notice: '仍有链路接在待删除端口上，请先拔线' });
        resizeSwitchPorts(get().project, d, patch.portCount);
      }
      bump();
    },

    sendFrame: (hostId, dst, payloadBytes, budget) => {
      const r = eng().sendFrame(hostId, dst, payloadBytes, budget);
      if (!r.ok) {
        set({ notice: r.error });
        return null;
      }
      bump({ notice: `帧 #${r.frame.frameNo} 已进入发送网卡`, trackedFrameNo: r.frame.frameNo });
      return r.frame;
    },

    createReliable: (senderId, receiverId, message, opts) => {
      const r = eng().reliable.createSession(senderId, receiverId, message, opts);
      if (!r.ok) {
        set({ notice: r.error });
        return null;
      }
      bump({ notice: `可靠会话 ${r.session} 已建立，正在握手传送` });
      return r.session;
    },

    cancelReliable: (code) => {
      eng().reliable.cancelSession(code);
      bump({ notice: `会话 ${code} 已取消，旧确认与旧数据不再推进新游标` });
    },

    addFaultRule: (rule) => {
      eng().reliable.addFault(rule);
      bump({ notice: `故障规则已加入：${rule.direction} 方向序次 ${rule.sendOrder} → ${rule.action}` });
    },

    removeFaultRule: (id) => {
      eng().reliable.removeFault(id);
      bump();
    },

    clearFaultRules: () => {
      eng().reliable.clearFaults();
      bump({ notice: '故障规则已清空' });
    },

    runReliableExperiment: (kind) => {
      const p = get().project;
      const hosts = p.devices.filter((d) => d.kind === 'host');
      if (hosts.length < 2) {
        set({ notice: '可靠会话实验需要至少两台主机，请先载入「可靠传送会话」场景' });
        return;
      }
      resetSimulation(p); // 保留拓扑；故障规则随后重建
      const e = eng();
      e.reliable.clearFaults();
      const [h1, h2] = hosts;
      // 10 字节消息按 4 字节切块 → 3 块（4/4/2），窗口 3，正好覆盖题面三块窗口实验
      const opts = { blockSize: 4, windowSize: 3, timeoutMs: 120, maxRetries: 3 };
      const r = e.reliable.createSession(h1.id, h2.id, 'ABCDEFGHIJ', opts);
      if (!r.ok) {
        set({ notice: r.error });
        bump();
        return;
      }
      if (kind === 'middle-drop') {
        // 数据方向序次 2 恰为块 1 的首次发送（序次 1=块0、序次 2=块1、序次 3=块2）
        e.reliable.addFault({ session: '', direction: 'data', sendOrder: 2, action: 'drop', delayMs: 0, once: true });
      } else if (kind === 'ack-drop') {
        // 确认方向序次 1 即块 0 的首个 ACK，丢失后触发块 0 重传与接收端去重
        e.reliable.addFault({ session: '', direction: 'ack', sendOrder: 1, action: 'drop', delayMs: 0, once: true });
      }
      bump({
        notice:
          kind === 'clean'
            ? `无故障基准会话 ${r.session} 已建立`
            : `实验会话 ${r.session} 已建立并注入「${kind === 'middle-drop' ? '丢首次中间块' : '丢首个确认帧'}」故障`,
        running: true,
      });
    },

    step: () => {
      const e = eng();
      const t = e.nextEventTime();
      if (t === null) {
        set({ running: false, notice: '网络已静止：没有在途帧、排队副本或待老化表项' });
        return get().project.now;
      }
      e.step();
      if (e.isIdle) set({ running: false });
      bump();
      return get().project.now;
    },

    runUntil: (target) => {
      eng().runUntil(target);
      bump();
    },

    /** 跑到帧活动静止：不把未来的学习项老化时刻快进掉 */
    runIdle: () => {
      eng().runUntilIdle();
      bump();
    },

    setRunning: (r) => set({ running: r }),

    resetSim: () => {
      resetSimulation(get().project);
      set({ running: false, trackedFrameNo: null, notice: '模拟运行态已清空，拓扑与参数保留' });
      bump();
    },

    refreshSaved: async () => {
      set({ savedProjects: await listProjects() });
    },

    saveCurrent: async (name) => {
      const p = get().project;
      if (name) p.name = name;
      const rec = { id: uid('prj'), name: p.name, updatedAt: Date.now(), data: structuredClone(p) };
      await dbSave(rec);
      set({ notice: `工程「${p.name}」已保存到浏览器 IndexedDB`, savedProjects: await listProjects() });
    },

    loadSaved: async (id) => {
      const data = await dbLoad(id);
      if (!data) return set({ notice: '未找到该工程存档' });
      set({ project: data, selection: null, linkStart: null, running: false, notice: '工程已恢复（含队列、学习表、时钟与事件序号）' });
    },

    deleteSaved: async (id) => {
      await dbDelete(id);
      set({ savedProjects: await listProjects(), notice: '存档已删除' });
    },

    restoreAutosave: async () => {
      const v = await getAutosave();
      if (!v) return false;
      set({ project: v.data, notice: '已恢复上次自动保存的工程现场' });
      return true;
    },

    persistAutosave: async () => {
      if (!get().autoSave) return;
      await putAutosave(structuredClone(get().project));
    },

    exportJson: () => JSON.stringify(get().project, null, 2),

    importJson: (text) => {
      const data = projectFromJson(text);
      set({ project: data, selection: null, linkStart: null, running: false, notice: '工程文件已导入' });
    },
  };
});

/** 开机时尝试恢复自动保存现场 */
export async function bootstrapAutosave(): Promise<boolean> {
  const v = await getAutosave();
  if (!v) return false;
  useLab.setState({ project: v.data, notice: '已自动恢复上次未关闭的工程现场' });
  return true;
}

export async function wipeAutosave(): Promise<void> {
  await clearAutosave();
}

/** 供界面快速生成一个不冲突的建议 MAC */
export function suggestMac(used: MacAddress[]): MacAddress {
  let i = 1;
  const set = new Set(used);
  while (set.has(macFromIndex(i))) i++;
  return macFromIndex(i);
}
