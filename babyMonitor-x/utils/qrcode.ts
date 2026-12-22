/**
 * 零依赖纯 TS 二维码编码器与 1-bit PNG 生成器（ISO/IEC 18004，Byte 模式，纠错级别 M，Version 1–10）
 *
 * 设计目的（uni-app x 蒸汽模式适配）：
 * - 替代旧版 `uqrcodejs` + 已废弃的 `uni.createCanvasContext` / `uni.canvasToTempFilePath`；
 * - 直接输出 `data:image/png;base64,...` 供 `<image :src>` 原生渲染（零 Canvas 异步时序问题、
 *   全端一致锐利像素），并可输出原始 PNG `Uint8Array` 落盘保存到相册；
 * - Version 1–10 Level M 最高支持 213 UTF-8 字节，完全覆盖家庭共享加入/邀请 JSON payload
 *   （含 <=100 字符服务器地址 + 6 位码 + 称呼，典型长度 75–160 字节）。
 */

interface VersionSpec {
  version: number;
  size: number;
  /** 总数据码字数（不含纠错码字） */
  dataCodewords: number;
  /** 每个 RS 块的纠错码字数 */
  ecPerBlock: number;
  /** [组1块数, 组1每块数据码字, 组2块数, 组2每块数据码字] */
  blocks: readonly [number, number, number, number];
  /** 校正图形中心坐标列表 */
  alignCenters: readonly number[];
  /** Version >= 7 的 18 位版本信息（BCH(18,6)） */
  versionBits: number;
}

/** ISO/IEC 18004 Level M（纠错码字占比 ~15%），Version 1–10 */
const VERSION_SPECS: readonly VersionSpec[] = [
  { version: 1, size: 21, dataCodewords: 16, ecPerBlock: 10, blocks: [1, 16, 0, 0], alignCenters: [], versionBits: 0 },
  { version: 2, size: 25, dataCodewords: 28, ecPerBlock: 16, blocks: [1, 28, 0, 0], alignCenters: [6, 18], versionBits: 0 },
  { version: 3, size: 29, dataCodewords: 44, ecPerBlock: 26, blocks: [1, 44, 0, 0], alignCenters: [6, 22], versionBits: 0 },
  { version: 4, size: 33, dataCodewords: 64, ecPerBlock: 18, blocks: [2, 32, 0, 0], alignCenters: [6, 26], versionBits: 0 },
  { version: 5, size: 37, dataCodewords: 86, ecPerBlock: 24, blocks: [2, 43, 0, 0], alignCenters: [6, 30], versionBits: 0 },
  { version: 6, size: 41, dataCodewords: 108, ecPerBlock: 16, blocks: [4, 27, 0, 0], alignCenters: [6, 34], versionBits: 0 },
  { version: 7, size: 45, dataCodewords: 124, ecPerBlock: 18, blocks: [4, 31, 0, 0], alignCenters: [6, 22, 38], versionBits: 0x07C94 },
  { version: 8, size: 49, dataCodewords: 154, ecPerBlock: 22, blocks: [2, 38, 2, 39], alignCenters: [6, 24, 42], versionBits: 0x085BC },
  { version: 9, size: 53, dataCodewords: 182, ecPerBlock: 22, blocks: [3, 36, 2, 37], alignCenters: [6, 26, 46], versionBits: 0x09A99 },
  { version: 10, size: 57, dataCodewords: 216, ecPerBlock: 26, blocks: [4, 43, 1, 44], alignCenters: [6, 28, 50], versionBits: 0x0A4D3 },
];

/* ------------------------------------------------------------------ */
/*  UTF-8 编码（纯 TS，不依赖 TextEncoder，兼容全端 JS 引擎）              */
/* ------------------------------------------------------------------ */

function encodeUtf8(text: string): number[] {
  const out: number[] = [];
  for (let i = 0; i < text.length; i++) {
    let cp = text.charCodeAt(i);
    if (cp >= 0xD800 && cp <= 0xDBFF && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xDC00 && next <= 0xDFFF) {
        cp = ((cp - 0xD800) << 10) + (next - 0xDC00) + 0x10000;
        i++;
      }
    }
    if (cp < 0x80) {
      out.push(cp);
    }
    else if (cp < 0x800) {
      out.push(0xC0 | (cp >> 6), 0x80 | (cp & 0x3F));
    }
    else if (cp < 0x10000) {
      out.push(0xE0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3F), 0x80 | (cp & 0x3F));
    }
    else {
      out.push(
        0xF0 | (cp >> 18),
        0x80 | ((cp >> 12) & 0x3F),
        0x80 | ((cp >> 6) & 0x3F),
        0x80 | (cp & 0x3F),
      );
    }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/*  GF(256) 与 Reed-Solomon 纠错码字生成（本原多项式 0x11D）              */
/* ------------------------------------------------------------------ */

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);

(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100)
      x ^= 0x11D;
  }
  for (let i = 255; i < 512; i++)
    GF_EXP[i] = GF_EXP[i - 255];
})();

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0)
    return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree: number): number[] {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array<number>(poly.length + 1).fill(0);
    const root = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], root);
    }
    poly = next;
  }
  return poly;
}

function rsComputeEcc(data: number[], ecCount: number): number[] {
  const gen = rsGeneratorPoly(ecCount);
  const rem = new Array<number>(ecCount).fill(0);
  for (const b of data) {
    const factor = b ^ rem[0];
    rem.shift();
    rem.push(0);
    if (factor !== 0) {
      for (let i = 0; i < ecCount; i++)
        rem[i] ^= gfMul(gen[i + 1], factor);
    }
  }
  return rem;
}

/* ------------------------------------------------------------------ */
/*  数据码字与交织                                                       */
/* ------------------------------------------------------------------ */

function selectVersion(byteLen: number): VersionSpec {
  for (const spec of VERSION_SPECS) {
    const countBits = spec.version <= 9 ? 8 : 16;
    const capacityBytes = Math.floor((spec.dataCodewords * 8 - 4 - countBits) / 8);
    if (byteLen <= capacityBytes)
      return spec;
  }
  throw new Error(`QR payload too long (${byteLen} bytes, max 213 bytes)`);
}

function buildFinalCodewords(bytes: number[], spec: VersionSpec): number[] {
  const bits: number[] = [];
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i--)
      bits.push((val >> i) & 1);
  };

  // Byte 模式标识 0100 + 字节长度 + 数据
  pushBits(0b0100, 4);
  pushBits(bytes.length, spec.version <= 9 ? 8 : 16);
  for (const b of bytes)
    pushBits(b, 8);

  const maxBits = spec.dataCodewords * 8;
  // 终止符（最多 4 位 0）
  const termLen = Math.min(4, maxBits - bits.length);
  for (let i = 0; i < termLen; i++)
    bits.push(0);
  // 补齐字节边界
  while (bits.length % 8 !== 0)
    bits.push(0);

  const data: number[] = [];
  for (let i = 0; i < bits.length; i += 8) {
    let val = 0;
    for (let j = 0; j < 8; j++)
      val = (val << 1) | bits[i + j];
    data.push(val);
  }

  // 交替填充 0xEC / 0x11
  const padBytes = [0xEC, 0x11];
  let padIdx = 0;
  while (data.length < spec.dataCodewords) {
    data.push(padBytes[padIdx % 2]);
    padIdx++;
  }

  // 分块计算 RS 纠错码字
  const [g1Count, g1Size, g2Count, g2Size] = spec.blocks;
  const dataBlocks: number[][] = [];
  const ecBlocks: number[][] = [];
  let offset = 0;
  for (let i = 0; i < g1Count; i++) {
    const blk = data.slice(offset, offset + g1Size);
    offset += g1Size;
    dataBlocks.push(blk);
    ecBlocks.push(rsComputeEcc(blk, spec.ecPerBlock));
  }
  for (let i = 0; i < g2Count; i++) {
    const blk = data.slice(offset, offset + g2Size);
    offset += g2Size;
    dataBlocks.push(blk);
    ecBlocks.push(rsComputeEcc(blk, spec.ecPerBlock));
  }

  // 交织输出：先数据码字、再纠错码字
  const out: number[] = [];
  const maxBlockLen = Math.max(g1Size, g2Size);
  for (let i = 0; i < maxBlockLen; i++) {
    for (const blk of dataBlocks) {
      if (i < blk.length)
        out.push(blk[i]);
    }
  }
  for (let i = 0; i < spec.ecPerBlock; i++) {
    for (const blk of ecBlocks)
      out.push(blk[i]);
  }
  return out;
}

/* ------------------------------------------------------------------ */
/*  矩阵布置、掩码评估与格式/版本信息写入                                   */
/* ------------------------------------------------------------------ */

function formatInfoBitsLevelM(mask: number): number {
  // Level M 标识 = 00（高两位 0，低三位为掩码 0..7）
  const data = mask & 0b111;
  let rem = data << 10;
  for (let i = 14; i >= 10; i--) {
    if ((rem >> i) & 1)
      rem ^= 0x537 << (i - 10);
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function maskBit(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    default: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
  }
}

function penaltyScore(modules: boolean[][]): number {
  const n = modules.length;
  let score = 0;

  // Rule 1: 同色连续 >= 5
  for (let r = 0; r < n; r++) {
    let run = 1;
    for (let c = 1; c < n; c++) {
      if (modules[r][c] === modules[r][c - 1]) {
        run++;
        if (run === 5)
          score += 3;
        else if (run > 5)
          score += 1;
      }
      else {
        run = 1;
      }
    }
  }
  for (let c = 0; c < n; c++) {
    let run = 1;
    for (let r = 1; r < n; r++) {
      if (modules[r][c] === modules[r - 1][c]) {
        run++;
        if (run === 5)
          score += 3;
        else if (run > 5)
          score += 1;
      }
      else {
        run = 1;
      }
    }
  }

  // Rule 2: 2x2 同色块
  for (let r = 0; r < n - 1; r++) {
    for (let c = 0; c < n - 1; c++) {
      const v = modules[r][c];
      if (v === modules[r][c + 1] && v === modules[r + 1][c] && v === modules[r + 1][c + 1])
        score += 3;
    }
  }

  // Rule 3: 类定位符图案 1011101 + 4 白
  const checkPattern = (line: boolean[]): number => {
    let hits = 0;
    for (let i = 0; i <= line.length - 11; i++) {
      const p1 = line[i] && !line[i + 1] && line[i + 2] && line[i + 3] && line[i + 4]
        && !line[i + 5] && line[i + 6] && !line[i + 7] && !line[i + 8] && !line[i + 9] && !line[i + 10];
      const p2 = !line[i] && !line[i + 1] && !line[i + 2] && !line[i + 3] && line[i + 4]
        && !line[i + 5] && line[i + 6] && line[i + 7] && line[i + 8] && !line[i + 9] && line[i + 10];
      if (p1 || p2)
        hits += 40;
    }
    return hits;
  };
  for (let r = 0; r < n; r++)
    score += checkPattern(modules[r]);
  for (let c = 0; c < n; c++) {
    const col: boolean[] = [];
    for (let r = 0; r < n; r++)
      col.push(modules[r][c]);
    score += checkPattern(col);
  }

  // Rule 4: 黑白比例偏离 50%
  let dark = 0;
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (modules[r][c])
        dark++;
    }
  }
  const pct = (dark * 100) / (n * n);
  const k = Math.floor(Math.abs(pct - 50) / 5);
  score += k * 10;

  return score;
}

/**
 * 将 UTF-8 字符串编码为标准 QR Code 布尔矩阵（true = 黑色模块，不含静区白边）
 */
export function encodeQrMatrix(text: string): boolean[][] {
  const bytes = encodeUtf8(text);
  const spec = selectVersion(bytes.length);
  const n = spec.size;
  const codewords = buildFinalCodewords(bytes, spec);

  const base: boolean[][] = Array.from({ length: n }, () => new Array<boolean>(n).fill(false));
  const isFunc: boolean[][] = Array.from({ length: n }, () => new Array<boolean>(n).fill(false));

  const setFunc = (r: number, c: number, dark: boolean) => {
    if (r >= 0 && r < n && c >= 0 && c < n) {
      base[r][c] = dark;
      isFunc[r][c] = true;
    }
  };

  // 1. 三个 7×7 定位图案 + 1 模块分隔白边
  const placeFinder = (row: number, col: number) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = row + dr;
        const c = col + dc;
        if (r < 0 || r >= n || c < 0 || c >= n)
          continue;
        const inBorder = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6
          && (dr === 0 || dr === 6 || dc === 0 || dc === 6);
        const inCore = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
        setFunc(r, c, inBorder || inCore);
      }
    }
  };
  placeFinder(0, 0);
  placeFinder(0, n - 7);
  placeFinder(n - 7, 0);

  // 2. 定时图案（第 6 行与第 6 列）
  for (let i = 8; i < n - 8; i++) {
    setFunc(6, i, i % 2 === 0);
    setFunc(i, 6, i % 2 === 0);
  }

  // 3. 校正图形（5×5）
  const centers = spec.alignCenters;
  for (let i = 0; i < centers.length; i++) {
    for (let j = 0; j < centers.length; j++) {
      const cr = centers[i];
      const cc = centers[j];
      // 跳过与三个定位图案重叠的角
      if ((i === 0 && j === 0) || (i === 0 && j === centers.length - 1) || (i === centers.length - 1 && j === 0))
        continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dist = Math.max(Math.abs(dr), Math.abs(dc));
          setFunc(cr + dr, cc + dc, dist !== 1);
        }
      }
    }
  }

  // 4. 预留格式信息区 + 固定暗模块 (n-8, 8)
  for (let i = 0; i <= 8; i++) {
    if (!isFunc[8][i])
      setFunc(8, i, false);
    if (!isFunc[i][8])
      setFunc(i, 8, false);
  }
  for (let i = n - 8; i < n; i++) {
    setFunc(8, i, false);
    setFunc(i, 8, false);
  }
  setFunc(n - 8, 8, true);

  // 5. Version >= 7 的 18 位版本信息区
  if (spec.version >= 7) {
    const vb = spec.versionBits;
    for (let i = 0; i < 18; i++) {
      const bit = ((vb >> i) & 1) === 1;
      const a = Math.floor(i / 3);
      const b = n - 11 + (i % 3);
      setFunc(a, b, bit);
      setFunc(b, a, bit);
    }
  }

  // 6. 之字形填充数据与纠错比特
  let bitIdx = 0;
  const totalBits = codewords.length * 8;
  for (let right = n - 1; right >= 1; right -= 2) {
    if (right === 6)
      right = 5;
    const upward = ((right + 1) & 2) === 0;
    for (let vert = 0; vert < n; vert++) {
      const r = upward ? n - 1 - vert : vert;
      for (let j = 0; j < 2; j++) {
        const c = right - j;
        if (isFunc[r][c])
          continue;
        let dark = false;
        if (bitIdx < totalBits) {
          dark = ((codewords[bitIdx >> 3] >> (7 - (bitIdx & 7))) & 1) === 1;
          bitIdx++;
        }
        base[r][c] = dark;
      }
    }
  }

  // 7. 尝试 8 种掩码并择优（最低罚分）
  let bestMask = 0;
  let bestScore = Number.POSITIVE_INFINITY;
  let bestMatrix: boolean[][] = base;

  for (let mask = 0; mask < 8; mask++) {
    const candidate: boolean[][] = base.map((row, r) =>
      row.map((val, c) => (isFunc[r][c] ? val : (maskBit(mask, r, c) ? !val : val))),
    );
    // 写入格式信息
    const fmt = formatInfoBitsLevelM(mask);
    // 左上定位符周围
    for (let i = 0; i <= 5; i++)
      candidate[8][i] = ((fmt >> (14 - i)) & 1) === 1;
    candidate[8][7] = ((fmt >> 8) & 1) === 1;
    candidate[8][8] = ((fmt >> 7) & 1) === 1;
    candidate[7][8] = ((fmt >> 6) & 1) === 1;
    for (let i = 0; i <= 5; i++)
      candidate[5 - i][8] = ((fmt >> (5 - i)) & 1) === 1;
    // 右上与左下副本
    for (let i = 0; i <= 7; i++)
      candidate[8][n - 1 - i] = ((fmt >> i) & 1) === 1;
    for (let i = 0; i <= 6; i++)
      candidate[n - 1 - i][8] = ((fmt >> (14 - i)) & 1) === 1;
    candidate[n - 8][8] = true;

    const sc = penaltyScore(candidate);
    if (sc < bestScore) {
      bestScore = sc;
      bestMask = mask;
      bestMatrix = candidate;
    }
  }

  void bestMask;
  return bestMatrix;
}

/* ------------------------------------------------------------------ */
/*  1-bit 灰度 PNG 编码器（无损未压缩 Zlib 块，零外部依赖，~5 KB）          */
/* ------------------------------------------------------------------ */

const CRC_TABLE = new Uint32Array(256);
(() => {
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++)
      c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    CRC_TABLE[n] = c >>> 0;
  }
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < bytes.length; i++)
    c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

function adler32(bytes: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; i++) {
    a = (a + bytes[i]) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

function u32be(n: number): number[] {
  return [(n >>> 24) & 0xFF, (n >>> 16) & 0xFF, (n >>> 8) & 0xFF, n & 0xFF];
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const len = u32be(data.length);
  out[0] = len[0];
  out[1] = len[1];
  out[2] = len[2];
  out[3] = len[3];
  for (let i = 0; i < 4; i++)
    out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  const crc = crc32(out.subarray(4, 8 + data.length));
  const crcBytes = u32be(crc);
  out[8 + data.length] = crcBytes[0];
  out[9 + data.length] = crcBytes[1];
  out[10 + data.length] = crcBytes[2];
  out[11 + data.length] = crcBytes[3];
  return out;
}

function zlibStore(raw: Uint8Array): Uint8Array {
  const MAX_BLOCK = 65535;
  const blocks = Math.max(1, Math.ceil(raw.length / MAX_BLOCK));
  const out = new Uint8Array(2 + raw.length + blocks * 5 + 4);
  // Zlib header: CMF=0x78 (deflate, 32K window), FLG=0x01 (no dict, FCHECK ok)
  out[0] = 0x78;
  out[1] = 0x01;
  let pos = 2;
  let offset = 0;
  for (let b = 0; b < blocks; b++) {
    const chunkLen = Math.min(MAX_BLOCK, raw.length - offset);
    const isFinal = b === blocks - 1 ? 1 : 0;
    const nlen = (~chunkLen) & 0xFFFF;
    out[pos++] = isFinal;
    out[pos++] = chunkLen & 0xFF;
    out[pos++] = (chunkLen >>> 8) & 0xFF;
    out[pos++] = nlen & 0xFF;
    out[pos++] = (nlen >>> 8) & 0xFF;
    out.set(raw.subarray(offset, offset + chunkLen), pos);
    pos += chunkLen;
    offset += chunkLen;
  }
  const adler = u32be(adler32(raw));
  out[pos++] = adler[0];
  out[pos++] = adler[1];
  out[pos++] = adler[2];
  out[pos++] = adler[3];
  return out;
}

export interface QrPngOptions {
  /** 每个二维码模块渲染像素（默认 6px，Version 6 约 270×270px，清晰锐利） */
  modulePx?: number;
  /** 四周静区模块数（默认 2；保存相册可传 4） */
  quietModules?: number;
}

/**
 * 将文本渲染为 1-bit 灰度 PNG 二进制（黑=0、白=1，体积极小且全平台原生可解）
 */
export function encodeQrPngBytes(text: string, opts: QrPngOptions = {}): Uint8Array {
  const matrix = encodeQrMatrix(text);
  const modulePx = Math.max(1, Math.floor(opts.modulePx ?? 6));
  const quiet = Math.max(0, Math.floor(opts.quietModules ?? 2));
  const n = matrix.length;
  const totalModules = n + quiet * 2;
  const imgSize = totalModules * modulePx;
  const rowBytes = Math.ceil(imgSize / 8);

  // 每行前导 1 字节过滤类型 0（None）
  const raw = new Uint8Array(imgSize * (1 + rowBytes));
  // 预填白行（全 1）用于静区
  const whiteRow = new Uint8Array(rowBytes).fill(0xFF);

  for (let mr = 0; mr < totalModules; mr++) {
    const srcR = mr - quiet;
    let packedRow: Uint8Array;
    if (srcR < 0 || srcR >= n) {
      packedRow = whiteRow;
    }
    else {
      packedRow = new Uint8Array(rowBytes).fill(0xFF);
      for (let mc = 0; mc < n; mc++) {
        if (!matrix[srcR][mc])
          continue;
        const xStart = (mc + quiet) * modulePx;
        for (let dx = 0; dx < modulePx; dx++) {
          const x = xStart + dx;
          packedRow[x >> 3] &= ~(0x80 >> (x & 7));
        }
      }
    }
    const yStart = mr * modulePx;
    for (let dy = 0; dy < modulePx; dy++) {
      const rowOffset = (yStart + dy) * (1 + rowBytes);
      raw[rowOffset] = 0; // PNG Filter: None
      raw.set(packedRow, rowOffset + 1);
    }
  }

  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdrData = new Uint8Array(13);
  ihdrData.set(u32be(imgSize), 0);
  ihdrData.set(u32be(imgSize), 4);
  ihdrData[8] = 1; // bit depth = 1
  ihdrData[9] = 0; // color type = grayscale
  ihdrData[10] = 0; // compression = deflate
  ihdrData[11] = 0; // filter = standard
  ihdrData[12] = 0; // interlace = none

  const ihdr = pngChunk('IHDR', ihdrData);
  const idat = pngChunk('IDAT', zlibStore(raw));
  const iend = pngChunk('IEND', new Uint8Array(0));

  const out = new Uint8Array(sig.length + ihdr.length + idat.length + iend.length);
  let p = 0;
  out.set(sig, p);
  p += sig.length;
  out.set(ihdr, p);
  p += ihdr.length;
  out.set(idat, p);
  p += idat.length;
  out.set(iend, p);
  return out;
}

const B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** 纯 TS Base64 编码（无 btoa / Buffer 依赖，全端一致） */
export function bytesToBase64(bytes: Uint8Array): string {
  let out = '';
  const len = bytes.length;
  for (let i = 0; i < len; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < len ? bytes[i + 1] : 0;
    const b2 = i + 2 < len ? bytes[i + 2] : 0;
    const triple = (b0 << 16) | (b1 << 8) | b2;
    out += B64_CHARS[(triple >>> 18) & 0x3F];
    out += B64_CHARS[(triple >>> 12) & 0x3F];
    out += i + 1 < len ? B64_CHARS[(triple >>> 6) & 0x3F] : '=';
    out += i + 2 < len ? B64_CHARS[triple & 0x3F] : '=';
  }
  return out;
}

/** 生成 `<image :src>` 可直显的 `data:image/png;base64,...` */
export function encodeQrPngDataUri(text: string, opts: QrPngOptions = {}): string {
  return `data:image/png;base64,${bytesToBase64(encodeQrPngBytes(text, opts))}`;
}
