import { zstdDecompressSync } from "node:zlib";

const ZSTD_MAGIC = 0xfd2fb528;

/**
 * 按 zstd 帧结构切分多帧文件（不解压块数据，只走头部 + 块头）。
 * DSH 的 session.v4.jsonl.zstd 是「每个写入批次一个 zstd 帧」的拼接文件。
 */
export function locateZstdFrames(buffer) {
  const frames = [];
  let offset = 0;
  while (offset + 4 <= buffer.length) {
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) {
      throw new Error(`invalid zstd frame magic at byte ${offset}`);
    }
    const start = offset;
    offset += 4;

    const descriptor = buffer.readUInt8(offset);
    offset += 1;
    const contentSizeFlag = descriptor >>> 6;
    const singleSegment = (descriptor & 32) !== 0;
    const hasChecksum = (descriptor & 4) !== 0;
    const dictFlag = descriptor & 3;

    if (!singleSegment) offset += 1; // Window_Descriptor
    offset += [0, 1, 2, 4][dictFlag]; // Dictionary_ID
    // RFC 8878：fcs=0 且非 single-segment 时字段缺失；single-segment 时占 1 字节
    offset += [singleSegment ? 1 : 0, 2, 4, 8][contentSizeFlag]; // Frame_Content_Size

    // 走块头直到 last block（RLE 块内容固定 1 字节，其余类型为声明大小）
    for (;;) {
      const blockHeader = buffer.readUIntLE(offset, 3);
      offset += 3;
      const isLast = (blockHeader & 1) !== 0;
      const blockType = (blockHeader >>> 1) & 3;
      const blockSize = blockHeader >>> 3;
      offset += blockType === 1 ? 1 : blockSize;
      if (isLast) break;
    }
    if (hasChecksum) offset += 4;
    frames.push(buffer.subarray(start, offset));
  }
  return frames;
}

/** 解码 DSH 会话日志：返回所有事件行（JSON 字符串数组） */
export function decodeDshSessionLog(buffer) {
  const lines = [];
  for (const frame of locateZstdFrames(buffer)) {
    const text = zstdDecompressSync(frame).toString("utf8");
    for (const line of text.split("\n")) {
      if (line.trim()) lines.push(line);
    }
  }
  return lines;
}
