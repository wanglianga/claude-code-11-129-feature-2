import { useMemo, useState } from 'react';
import { useLab } from '../state/labStore';
import { FaultAction, FaultDirection, SessionState } from '../sim/reliable/types';

const STATUS_LABEL: Record<SessionState['status'], { text: string; cls: string }> = {
  handshake: { text: '握手中', cls: 'tag-busy' },
  open: { text: '传送中', cls: 'tag-ok' },
  delivered: { text: '已交付', cls: 'tag-ok' },
  failed: { text: '失败', cls: 'tag-bad' },
  cancelled: { text: '已取消', cls: 'tag-bad' },
};

function shortHash(h: string): string {
  return h ? `${h.slice(0, 10)}…` : '';
}

/** 可靠传送会话面板：建会话、发送窗/链路帧/接收缓存/交付日志/恢复存档 + 本地故障面板 */
export function ReliablePanel() {
  const project = useLab((s) => s.project);
  const reliable = project.reliable;
  const hosts = project.devices.filter((d) => d.kind === 'host');
  const sessions = useMemo(
    () => Object.values(reliable.sessions).sort((a, b) => a.createdAt - b.createdAt),
    [reliable.sessions],
  );
  const [selected, setSelected] = useState<string>(sessions[sessions.length - 1]?.session ?? '');
  const current = reliable.sessions[selected] ?? sessions[sessions.length - 1];
  const { createReliable, cancelReliable, addFaultRule, removeFaultRule, clearFaultRules, runReliableExperiment, runIdle } =
    useLab.getState();

  const [form, setForm] = useState({
    sender: hosts[0]?.id ?? '',
    receiver: hosts[1]?.id ?? '',
    message: 'ABCDEFGHIJ',
    blockSize: 4,
    windowSize: 3,
    timeoutMs: 120,
    maxRetries: 3,
  });
  // 切换场景后表单里的主机 id 可能失效：回退到当前工程实际存在的主机
  const effectiveForm = {
    ...form,
    sender: hosts.some((h) => h.id === form.sender) ? form.sender : hosts[0]?.id ?? '',
    receiver: hosts.some((h) => h.id === form.receiver) ? form.receiver : hosts[1]?.id ?? hosts[0]?.id ?? '',
  };
  const [fault, setFault] = useState<{
    session: string;
    direction: FaultDirection;
    sendOrder: number;
    action: FaultAction;
    delayMs: number;
    once: boolean;
  }>({ session: '', direction: 'data', sendOrder: 2, action: 'drop', delayMs: 20, once: true });

  const inflightReliable = project.inFlight.filter((f) => f.frame.reliable);

  return (
    <div className="reliable-panel">
      <div className="panel-head">
        <span className="panel-title">可靠传送会话（选择重传 · 二层帧承载 · 本地确定性故障）</span>
        <div className="filter-row">
          <button className="btn btn-small" onClick={() => runReliableExperiment('clean')}>实验：无故障基准</button>
          <button className="btn btn-small" onClick={() => runReliableExperiment('middle-drop')}>实验：三块窗口丢首次中间块</button>
          <button className="btn btn-small" onClick={() => runReliableExperiment('ack-drop')}>实验：再丢确认帧</button>
          <button className="btn btn-small" onClick={runIdle}>跑到静止</button>
        </div>
      </div>

      <div className="reliable-grid">
        {/* 左列：建会话 + 会话/发送窗/接收缓存 */}
        <div className="rel-col">
          <div className="section-title">新建可靠会话</div>
          <form
            className="rel-form"
            onSubmit={(e) => {
              e.preventDefault();
              const code = createReliable(effectiveForm.sender, effectiveForm.receiver, effectiveForm.message, {
                blockSize: Number(effectiveForm.blockSize),
                windowSize: Number(effectiveForm.windowSize),
                timeoutMs: Number(effectiveForm.timeoutMs),
                maxRetries: Number(effectiveForm.maxRetries),
              });
              if (code) setSelected(code);
            }}
          >
            <div className="field-row">
              <label className="field">
                <span className="field-label">发送方</span>
                <select className="select" value={effectiveForm.sender} onChange={(e) => setForm({ ...form, sender: e.target.value })}>
                  {hosts.map((h) => <option key={h.id} value={h.id}>{h.name}</option>)}
                </select>
              </label>
              <label className="field">
                <span className="field-label">接收方</span>
                <select className="select" value={effectiveForm.receiver} onChange={(e) => setForm({ ...form, receiver: e.target.value })}>
                  {hosts.map((h) => <option key={h.id} value={h.id}>{h.name}</option>)}
                </select>
              </label>
            </div>
            <label className="field">
              <span className="field-label">非空消息文本（按 UTF-8 字节切块）</span>
              <textarea className="input" rows={2} value={form.message} onChange={(e) => setForm({ ...form, message: e.target.value })} />
            </label>
            <div className="field-row">
              <label className="field"><span className="field-label">块长(字节)</span>
                <input className="input" type="number" min={1} value={form.blockSize} onChange={(e) => setForm({ ...form, blockSize: Number(e.target.value) })} /></label>
              <label className="field"><span className="field-label">发送窗</span>
                <input className="input" type="number" min={1} value={form.windowSize} onChange={(e) => setForm({ ...form, windowSize: Number(e.target.value) })} /></label>
            </div>
            <div className="field-row">
              <label className="field"><span className="field-label">超时(ms)</span>
                <input className="input" type="number" min={1} value={form.timeoutMs} onChange={(e) => setForm({ ...form, timeoutMs: Number(e.target.value) })} /></label>
              <label className="field"><span className="field-label">每块重试上限</span>
                <input className="input" type="number" min={0} value={form.maxRetries} onChange={(e) => setForm({ ...form, maxRetries: Number(e.target.value) })} /></label>
            </div>
            <button className="btn btn-primary btn-block" type="submit">握手并传送</button>
          </form>

          <div className="section-title">会话与发送窗（{sessions.length}）</div>
          <div className="rel-session-list">
            {sessions.map((s) => {
              const meta = STATUS_LABEL[s.status];
              const unacked = s.sender.filter((b) => !b.acked).length;
              return (
                <div key={s.session} className={`rel-session ${current?.session === s.session ? 'rel-session-on' : ''}`} onClick={() => setSelected(s.session)}>
                  <div className="rel-session-head">
                    <b className="mono">{s.session}</b>
                    <span className={`tag ${meta.cls}`}>{meta.text}</span>
                    {(s.status === 'handshake' || s.status === 'open') && (
                      <button className="btn btn-small btn-danger" onClick={(e) => { e.stopPropagation(); cancelReliable(s.session); }}>取消</button>
                    )}
                  </div>
                  <div className="rel-session-sub mono">
                    {s.manifest?.totalBlocks ?? 0} 块 · {s.manifest?.totalBytes ?? 0}B · 窗 {s.windowSize} · 未确认 {unacked} · 数据帧 {s.dataFrameCount} · 乱序峰 {s.maxOutOfOrder}
                  </div>
                  {s.status === 'failed' && <div className="rel-fail">失败原因：{s.failReason}；未确认 {JSON.stringify(s.failedUnacked)}</div>}
                  <div className="rel-block-row">
                    {s.sender.map((b) => (
                      <span key={b.seq} className={`block-chip ${b.acked ? 'block-acked' : b.attempts > 1 ? 'block-retx' : b.attempts > 0 ? 'block-sent' : 'block-idle'}`}
                        title={`块 ${b.seq}：发送 ${b.attempts} 次（重试 ${b.attempts - 1}），序次 ${b.sendOrder}，超时 ${b.timeoutAt ?? '-'}ms`}>
                        {b.seq}{b.acked ? '✓' : b.attempts > 1 ? `↺${b.attempts - 1}` : ''}
                      </span>
                    ))}
                  </div>
                </div>
              );
            })}
            {sessions.length === 0 && <div className="empty">尚未建立会话，点上方按钮或实验快捷键开始</div>}
          </div>
        </div>

        {/* 中列：链路帧 + 接收缓存 */}
        <div className="rel-col">
          <div className="section-title">链路帧（可靠 PDU，在途 {inflightReliable.length}）</div>
          <div className="rel-frame-list">
            {inflightReliable.map((f) => (
              <div key={f.copyId} className="rel-frame mono">
                #{f.frame.frameNo} {f.frame.reliable!.session} · {f.frame.reliable!.direction}#{f.frame.reliable!.sendOrder}
                {f.frame.reliable!.replay ? ' ·重放' : ''}{f.frame.reliable!.delayed ? ' ·延迟' : ''}
                {f.frame.reliable!.seq >= 0 ? ` ·块${f.frame.reliable!.seq}` : ''} → t={f.arriveAt}ms
              </div>
            ))}
            {inflightReliable.length === 0 && <div className="empty">当前无可靠帧在链路/交换机队列中</div>}
          </div>

          <div className="section-title">接收缓存{current ? `（${current.session}，顺序游标 ${current.recvBase}/${current.manifest?.totalBlocks ?? 0}）` : ''}</div>
          <div className="rel-cache">
            {current?.cache.slice().sort((a, b) => a.seq - b.seq).map((c) => (
              <div key={c.seq} className="rel-cache-item">
                <span className="mono">块 {c.seq}</span>
                <span className="mono">{c.length}B</span>
                <span>到达 {c.arrivals} 次</span>
                <span className="mono" title={c.hash}>{shortHash(c.hash)}</span>
              </div>
            ))}
            {(!current || current.cache.length === 0) && <div className="empty">接收端尚无缓存块（选择重传会保留合法乱序块）</div>}
          </div>

          <div className="section-title">会话事件（最近 12 条）</div>
          <div className="rel-event-list">
            {reliable.events.slice(-12).reverse().map((e) => (
              <div key={e.seq} className="rel-event mono">
                <span className="rel-event-time">{e.time}ms</span>
                <span className={`rel-event-kind rel-kind-${e.kind}`}>{e.kind}</span>
                <span>{e.detail}</span>
              </div>
            ))}
            {reliable.events.length === 0 && <div className="empty">暂无会话事件</div>}
          </div>
        </div>

        {/* 右列：交付日志 + 恢复存档 + 故障面板 */}
        <div className="rel-col">
          <div className="section-title">应用交付日志（每会话仅一次）</div>
          <div className="rel-delivery">
            {reliable.deliveries.map((d) => (
              <div key={`${d.session}-${d.at}`} className="rel-delivery-item">
                <b className="mono">{d.session}</b>
                <span className="mono">t={d.at}ms · {d.totalBlocks}块/{d.totalBytes}B</span>
                <span title={d.messageHash}>摘要 {shortHash(d.messageHash)}</span>
                <code>{d.content}</code>
              </div>
            ))}
            {reliable.deliveries.length === 0 && <div className="empty">尚未向应用交付完整消息（残缺文本不会交付）</div>}
          </div>

          <div className="section-title">恢复存档（随工程持久化，刷新不重置计时/重试）</div>
          <div className="hint">
            会话代号、发送窗逐块计时器代号、已用重试次数、接收缓存、故障命中计数与未确认范围都保存在工程内，
            暂停或刷新后从同一时刻继续，不会因刷新获得额外重试。
          </div>

          <div className="section-title">本地故障面板（按 会话/方向/发送序次 确定性匹配）</div>
          <div className="rel-fault-form">
            <div className="field-row">
              <label className="field"><span className="field-label">会话（空=任意）</span>
                <select className="select" value={fault.session} onChange={(e) => setFault({ ...fault, session: e.target.value })}>
                  <option value="">任意会话</option>
                  {sessions.map((s) => <option key={s.session} value={s.session}>{s.session}</option>)}
                </select></label>
              <label className="field"><span className="field-label">方向</span>
                <select className="select" value={fault.direction} onChange={(e) => setFault({ ...fault, direction: e.target.value as FaultDirection })}>
                  <option value="data">data 数据块</option>
                  <option value="ack">ack 确认</option>
                  <option value="control">control 握手</option>
                </select></label>
            </div>
            <div className="field-row">
              <label className="field"><span className="field-label">发送序次(从1)</span>
                <input className="input" type="number" min={1} value={fault.sendOrder} onChange={(e) => setFault({ ...fault, sendOrder: Number(e.target.value) })} /></label>
              <label className="field"><span className="field-label">动作</span>
                <select className="select" value={fault.action} onChange={(e) => setFault({ ...fault, action: e.target.value as FaultAction })}>
                  <option value="drop">drop 丢帧</option>
                  <option value="duplicate">duplicate 重复</option>
                  <option value="delay">delay 延迟</option>
                </select></label>
            </div>
            <div className="field-row">
              <label className="field"><span className="field-label">延迟量(ms,仅delay)</span>
                <input className="input" type="number" min={0} value={fault.delayMs} onChange={(e) => setFault({ ...fault, delayMs: Number(e.target.value) })} /></label>
              <label className="field field-check"><span className="field-label">仅作用一次</span>
                <input type="checkbox" checked={fault.once} onChange={(e) => setFault({ ...fault, once: e.target.checked })} /></label>
            </div>
            <button className="btn btn-primary btn-block" onClick={() => addFaultRule(fault)}>加入故障规则</button>
          </div>
          <div className="rel-fault-list">
            {reliable.faults.map((r) => (
              <div key={r.id} className="rel-fault-item">
                <span className="mono">{r.session || '任意'} · {r.direction}#{r.sendOrder} → {r.action}{r.action === 'delay' ? ` +${r.delayMs}ms` : ''}{r.once ? ' ·一次性' : ''} ·命中{r.hits}</span>
                <button className="btn btn-small btn-danger" onClick={() => removeFaultRule(r.id)}>删</button>
              </div>
            ))}
            {reliable.faults.length === 0 && <div className="empty">无故障规则（规则只作用于规则加入之后的发送，不追溯历史帧）</div>}
            {reliable.faults.length > 0 && <button className="btn btn-block" onClick={clearFaultRules}>清空全部规则</button>}
          </div>
        </div>
      </div>
    </div>
  );
}
