/**
 * 可靠传送会话的纯函数协议工具：分块、清单、PDU 编解码、会话代号。
 * 不直接驱动事件循环，所有状态推进由 ReliableManager 完成。
 */
import { sha256Bytes, sha256Text, utf8Bytes } from './sha256';
import {
  BlockManifestEntry,
  ReliablePdu,
  SessionManifest,
} from './types';

/**
 * 规范分块：先按 blockSize 取字节窗口，再把窗口尾部不完整的多字节字符留给下一块，
 * 保证每块都是合法 UTF-8，且块序号严格连续、覆盖全部字节。
 * 除最后一块外，纯 ASCII 消息每块恰好 blockSize 字节；序号从 0 开始，不回绕。
 */
export function splitIntoChunks(message: string, blockSize: number): string[] {
  if (!Number.isInteger(blockSize) || blockSize <= 0) throw new Error('块长必须为正整数');
  const bytes = utf8Bytes(message);
  if (bytes.length === 0) throw new Error('消息必须非空');
  const decoder = new TextDecoder('utf-8', { fatal: false });
  const chunks: string[] = [];
  let off = 0;
  while (off < bytes.length) {
    let end = Math.min(off + blockSize, bytes.length);
    // 若切点落在多字节字符的后续字节（10xxxxxx）上，回退到该字符首字节
    while (end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--;
    chunks.push(decoder.decode(bytes.subarray(off, end)));
    off = end;
  }
  return chunks;
}

/** 依据顺序块生成握定清单（逐块长度与摘要、总字节数、整条消息摘要） */
export function buildManifest(message: string, chunks: string[]): SessionManifest {
  const blocks: BlockManifestEntry[] = chunks.map((content, seq) => {
    const data = utf8Bytes(content);
    return { seq, length: data.length, hash: sha256Bytes(data) };
  });
  const totalBytes = blocks.reduce((sum, b) => sum + b.length, 0);
  return {
    totalBlocks: blocks.length,
    totalBytes,
    messageHash: sha256Text(message),
    blocks,
  };
}

/** 生成项目内唯一的会话代号：每次新建都不同，单调不复用 */
export function nextSessionCode(seq: number): { code: string; nextSeq: number } {
  return { code: `RS${String(seq).padStart(4, '0')}`, nextSeq: seq + 1 };
}

const PDU_MARK = 'RL1'; // Reliable Lab v1：二层帧 payload 文本前缀，供引擎区分会话帧与普通教学帧

/** PDU 序列化为二层帧承载的文本（同时给出对应的载荷字节数） */
export function encodePdu(pdu: ReliablePdu): { text: string; payloadBytes: number } {
  const text = `${PDU_MARK}|${JSON.stringify(pdu)}`;
  return { text, payloadBytes: utf8Bytes(text).length };
}

/** 尝试把二层帧承载文本解析为 PDU；非会话帧返回 null */
export function decodePdu(text: string): ReliablePdu | null {
  if (!text.startsWith(PDU_MARK + '|')) return null;
  try {
    const pdu = JSON.parse(text.slice(PDU_MARK.length + 1)) as ReliablePdu;
    if (!pdu || typeof pdu.kind !== 'string' || typeof pdu.session !== 'string') return null;
    return pdu;
  } catch {
    return null;
  }
}

export function isReliablePayloadText(text: string): boolean {
  return text.startsWith(PDU_MARK + '|');
}

/** 校验到达的数据块是否符合本会话清单：序号范围、长度、内容摘要全部一致 */
export function checkBlockAgainstManifest(
  manifest: SessionManifest,
  entry: { seq: number; content: string; length: number; blockHash?: string },
): { ok: true } | { ok: false; reason: string } {
  if (!Number.isInteger(entry.seq) || entry.seq < 0 || entry.seq >= manifest.totalBlocks) {
    return { ok: false, reason: `块号 ${entry.seq} 不在本会话清单范围 0..${manifest.totalBlocks - 1}` };
  }
  const expected = manifest.blocks[entry.seq];
  const actualBytes = utf8Bytes(entry.content);
  if (actualBytes.length !== expected.length || entry.length !== expected.length) {
    return { ok: false, reason: `块 ${entry.seq} 长度不符：清单 ${expected.length}，收到 ${entry.length ?? actualBytes.length}` };
  }
  const actualHash = sha256Bytes(actualBytes);
  if (actualHash !== expected.hash || (entry.blockHash !== undefined && entry.blockHash !== expected.hash)) {
    return { ok: false, reason: `块 ${entry.seq} 内容摘要与本会话清单不一致` };
  }
  return { ok: true };
}

/** 拼装顺序齐备的块并与消息摘要核对；一致才允许应用交付 */
export function assembleAndVerify(manifest: SessionManifest, orderedChunks: string[]):
  | { ok: true; content: string }
  | { ok: false; reason: string } {
  if (orderedChunks.length !== manifest.totalBlocks) {
    return { ok: false, reason: `块数不齐：${orderedChunks.length}/${manifest.totalBlocks}` };
  }
  const content = orderedChunks.join('');
  if (utf8Bytes(content).length !== manifest.totalBytes) {
    return { ok: false, reason: '总字节数与握定清单不一致' };
  }
  if (sha256Text(content) !== manifest.messageHash) {
    return { ok: false, reason: '整条消息 SHA-256 摘要不一致，拒绝交付' };
  }
  return { ok: true, content };
}
