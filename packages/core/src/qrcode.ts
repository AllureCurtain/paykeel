import { PaymentError } from "./errors.js";

export type QrErrorCorrectionLevel = "L" | "M";

export interface QrMatrix {
  readonly size: number;
  readonly modules: readonly (readonly boolean[])[];
  readonly version: number;
}

export interface QrSvgOptions {
  readonly size?: number;
  readonly margin?: number;
  readonly darkColor?: string;
  readonly lightColor?: string;
  readonly title?: string;
  readonly ecc?: QrErrorCorrectionLevel;
}

interface VersionEccSpec {
  readonly ecPerBlock: number;
  readonly group1Blocks: number;
  readonly group1DataCodewords: number;
  readonly group2Blocks: number;
  readonly group2DataCodewords: number;
}

// ISO/IEC 18004 Table 9 — Reed-Solomon block definitions for Versions 1–10 (Levels L & M).
const VERSION_SPECS: Record<QrErrorCorrectionLevel, readonly VersionEccSpec[]> = {
  L: [
    {
      ecPerBlock: 7,
      group1Blocks: 1,
      group1DataCodewords: 19,
      group2Blocks: 0,
      group2DataCodewords: 0,
    },
    {
      ecPerBlock: 10,
      group1Blocks: 1,
      group1DataCodewords: 34,
      group2Blocks: 0,
      group2DataCodewords: 0,
    },
    {
      ecPerBlock: 15,
      group1Blocks: 1,
      group1DataCodewords: 55,
      group2Blocks: 0,
      group2DataCodewords: 0,
    },
    {
      ecPerBlock: 20,
      group1Blocks: 1,
      group1DataCodewords: 80,
      group2Blocks: 0,
      group2DataCodewords: 0,
    },
    {
      ecPerBlock: 26,
      group1Blocks: 1,
      group1DataCodewords: 108,
      group2Blocks: 0,
      group2DataCodewords: 0,
    },
    {
      ecPerBlock: 18,
      group1Blocks: 2,
      group1DataCodewords: 68,
      group2Blocks: 0,
      group2DataCodewords: 0,
    },
    {
      ecPerBlock: 20,
      group1Blocks: 2,
      group1DataCodewords: 78,
      group2Blocks: 0,
      group2DataCodewords: 0,
    },
    {
      ecPerBlock: 24,
      group1Blocks: 2,
      group1DataCodewords: 97,
      group2Blocks: 0,
      group2DataCodewords: 0,
    },
    {
      ecPerBlock: 30,
      group1Blocks: 2,
      group1DataCodewords: 116,
      group2Blocks: 0,
      group2DataCodewords: 0,
    },
    {
      ecPerBlock: 18,
      group1Blocks: 2,
      group1DataCodewords: 68,
      group2Blocks: 2,
      group2DataCodewords: 69,
    },
  ],
  M: [
    {
      ecPerBlock: 10,
      group1Blocks: 1,
      group1DataCodewords: 16,
      group2Blocks: 0,
      group2DataCodewords: 0,
    },
    {
      ecPerBlock: 16,
      group1Blocks: 1,
      group1DataCodewords: 28,
      group2Blocks: 0,
      group2DataCodewords: 0,
    },
    {
      ecPerBlock: 26,
      group1Blocks: 1,
      group1DataCodewords: 44,
      group2Blocks: 0,
      group2DataCodewords: 0,
    },
    {
      ecPerBlock: 18,
      group1Blocks: 2,
      group1DataCodewords: 32,
      group2Blocks: 0,
      group2DataCodewords: 0,
    },
    {
      ecPerBlock: 24,
      group1Blocks: 2,
      group1DataCodewords: 43,
      group2Blocks: 0,
      group2DataCodewords: 0,
    },
    {
      ecPerBlock: 16,
      group1Blocks: 4,
      group1DataCodewords: 27,
      group2Blocks: 0,
      group2DataCodewords: 0,
    },
    {
      ecPerBlock: 18,
      group1Blocks: 4,
      group1DataCodewords: 31,
      group2Blocks: 0,
      group2DataCodewords: 0,
    },
    {
      ecPerBlock: 22,
      group1Blocks: 2,
      group1DataCodewords: 38,
      group2Blocks: 2,
      group2DataCodewords: 39,
    },
    {
      ecPerBlock: 22,
      group1Blocks: 3,
      group1DataCodewords: 36,
      group2Blocks: 2,
      group2DataCodewords: 37,
    },
    {
      ecPerBlock: 26,
      group1Blocks: 4,
      group1DataCodewords: 43,
      group2Blocks: 1,
      group2DataCodewords: 44,
    },
  ],
};

// ISO/IEC 18004 Annex E Table E.1 — Alignment pattern center coordinates for Versions 1–10.
const ALIGNMENT_CENTERS: readonly (readonly number[])[] = [
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
];

// ISO/IEC 18004 Table 25 — Format information error-correction level indicators.
const ECC_FORMAT_BITS: Record<QrErrorCorrectionLevel, number> = {
  L: 0b01,
  M: 0b00,
};

const MIN_VERSION = 1;
const MAX_VERSION = 10;

// GF(256) multiplication modulo primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11d).
function gfMultiply(a: number, b: number): number {
  let result = 0;
  let x = a;
  let y = b;
  for (let i = 0; i < 8; i++) {
    if ((y & 1) !== 0) {
      result ^= x;
    }
    const carry = (x & 0x80) !== 0;
    x = (x << 1) & 0xff;
    if (carry) {
      x ^= 0x1d;
    }
    y >>>= 1;
  }
  return result;
}

function reedSolomonGenerator(degree: number): Uint8Array {
  const poly = new Uint8Array(degree);
  poly[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < degree; j++) {
      poly[j] = gfMultiply(poly[j] ?? 0, root);
      if (j + 1 < degree) {
        poly[j] = (poly[j] ?? 0) ^ (poly[j + 1] ?? 0);
      }
    }
    root = gfMultiply(root, 0x02);
  }
  return poly;
}

function reedSolomonRemainder(data: Uint8Array, ecLength: number): Uint8Array {
  const generator = reedSolomonGenerator(ecLength);
  const remainder = new Uint8Array(ecLength);
  for (let i = 0; i < data.length; i++) {
    const factor = (data[i] ?? 0) ^ (remainder[0] ?? 0);
    for (let j = 0; j < ecLength - 1; j++) {
      remainder[j] = remainder[j + 1] ?? 0;
    }
    remainder[ecLength - 1] = 0;
    for (let j = 0; j < ecLength; j++) {
      remainder[j] = (remainder[j] ?? 0) ^ gfMultiply(generator[j] ?? 0, factor);
    }
  }
  return remainder;
}

function totalDataCodewords(spec: VersionEccSpec): number {
  return (
    spec.group1Blocks * spec.group1DataCodewords + spec.group2Blocks * spec.group2DataCodewords
  );
}

function byteCapacity(version: number, spec: VersionEccSpec): number {
  const charCountBits = version <= 9 ? 8 : 16;
  const headerBits = 4 + charCountBits;
  return Math.floor((totalDataCodewords(spec) * 8 - headerBits) / 8);
}

function selectVersion(byteLength: number, ecc: QrErrorCorrectionLevel): number {
  const specs = VERSION_SPECS[ecc];
  for (let version = MIN_VERSION; version <= MAX_VERSION; version++) {
    const spec = specs[version - 1]!;
    if (byteLength <= byteCapacity(version, spec)) {
      return version;
    }
  }
  const maxBytes = byteCapacity(MAX_VERSION, specs[MAX_VERSION - 1]!);
  throw new PaymentError({
    code: "validation",
    message: `QR payload (${byteLength} UTF-8 bytes) exceeds Version ${MAX_VERSION} capacity (${maxBytes} bytes at ECC level ${ecc}).`,
  });
}

function buildDataCodewords(bytes: Uint8Array, version: number, spec: VersionEccSpec): Uint8Array {
  const dataCapacity = totalDataCodewords(spec);
  const totalBits = dataCapacity * 8;
  const bits: number[] = [];

  const pushBits = (value: number, length: number): void => {
    for (let i = length - 1; i >= 0; i--) {
      bits.push((value >>> i) & 1);
    }
  };

  // Byte mode indicator (0100) + character count indicator.
  pushBits(0b0100, 4);
  pushBits(bytes.length, version <= 9 ? 8 : 16);
  for (let i = 0; i < bytes.length; i++) {
    pushBits(bytes[i] ?? 0, 8);
  }

  // Terminator (up to 4 zero bits) and pad to 8-bit boundary.
  const terminatorLen = Math.min(4, totalBits - bits.length);
  for (let i = 0; i < terminatorLen; i++) {
    bits.push(0);
  }
  while (bits.length % 8 !== 0) {
    bits.push(0);
  }

  const codewords = new Uint8Array(dataCapacity);
  const byteCount = bits.length / 8;
  for (let i = 0; i < byteCount; i++) {
    let byte = 0;
    for (let b = 0; b < 8; b++) {
      byte = (byte << 1) | (bits[i * 8 + b] ?? 0);
    }
    codewords[i] = byte;
  }

  // Alternate 0xEC and 0x11 pad bytes until full data capacity is reached.
  let padByte = 0xec;
  for (let i = byteCount; i < dataCapacity; i++) {
    codewords[i] = padByte;
    padByte = padByte === 0xec ? 0x11 : 0xec;
  }

  return codewords;
}

function interleaveCodewords(dataCodewords: Uint8Array, spec: VersionEccSpec): Uint8Array {
  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  let offset = 0;

  for (let i = 0; i < spec.group1Blocks; i++) {
    const block = dataCodewords.subarray(offset, offset + spec.group1DataCodewords);
    dataBlocks.push(block);
    ecBlocks.push(reedSolomonRemainder(block, spec.ecPerBlock));
    offset += spec.group1DataCodewords;
  }
  for (let i = 0; i < spec.group2Blocks; i++) {
    const block = dataCodewords.subarray(offset, offset + spec.group2DataCodewords);
    dataBlocks.push(block);
    ecBlocks.push(reedSolomonRemainder(block, spec.ecPerBlock));
    offset += spec.group2DataCodewords;
  }

  const totalBlocks = spec.group1Blocks + spec.group2Blocks;
  const totalLen = dataCodewords.length + totalBlocks * spec.ecPerBlock;
  const result = new Uint8Array(totalLen);
  let out = 0;

  const maxDataLen = Math.max(spec.group1DataCodewords, spec.group2DataCodewords);
  for (let col = 0; col < maxDataLen; col++) {
    for (const block of dataBlocks) {
      if (col < block.length) {
        result[out++] = block[col] ?? 0;
      }
    }
  }

  for (let col = 0; col < spec.ecPerBlock; col++) {
    for (const ec of ecBlocks) {
      result[out++] = ec[col] ?? 0;
    }
  }

  return result;
}

function createGrid(size: number): boolean[][] {
  return Array.from({ length: size }, () => Array<boolean>(size).fill(false));
}

function setFunctionModule(
  modules: boolean[][],
  isFunction: boolean[][],
  row: number,
  col: number,
  dark: boolean,
): void {
  modules[row]![col] = dark;
  isFunction[row]![col] = true;
}

function drawFinderPattern(
  modules: boolean[][],
  isFunction: boolean[][],
  size: number,
  centerRow: number,
  centerCol: number,
): void {
  for (let dy = -4; dy <= 4; dy++) {
    for (let dx = -4; dx <= 4; dx++) {
      const r = centerRow + dy;
      const c = centerCol + dx;
      if (r < 0 || r >= size || c < 0 || c >= size) continue;
      const dist = Math.max(Math.abs(dx), Math.abs(dy));
      const dark = dist !== 2 && dist !== 4;
      setFunctionModule(modules, isFunction, r, c, dark);
    }
  }
}

function drawAlignmentPattern(
  modules: boolean[][],
  isFunction: boolean[][],
  centerRow: number,
  centerCol: number,
): void {
  for (let dy = -2; dy <= 2; dy++) {
    for (let dx = -2; dx <= 2; dx++) {
      const dist = Math.max(Math.abs(dx), Math.abs(dy));
      setFunctionModule(modules, isFunction, centerRow + dy, centerCol + dx, dist !== 1);
    }
  }
}

function drawFormatBits(
  modules: boolean[][],
  isFunction: boolean[][],
  size: number,
  ecc: QrErrorCorrectionLevel,
  mask: number,
): void {
  const data = (ECC_FORMAT_BITS[ecc] << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i++) {
    rem = (rem << 1) ^ (((rem >>> 9) & 1) * 0x537);
  }
  const bits = ((data << 10) | rem) ^ 0x5412;

  // First copy around top-left finder pattern.
  for (let i = 0; i <= 5; i++) {
    setFunctionModule(modules, isFunction, i, 8, ((bits >>> i) & 1) !== 0);
  }
  setFunctionModule(modules, isFunction, 7, 8, ((bits >>> 6) & 1) !== 0);
  setFunctionModule(modules, isFunction, 8, 8, ((bits >>> 7) & 1) !== 0);
  setFunctionModule(modules, isFunction, 8, 7, ((bits >>> 8) & 1) !== 0);
  for (let i = 9; i < 15; i++) {
    setFunctionModule(modules, isFunction, 8, 14 - i, ((bits >>> i) & 1) !== 0);
  }

  // Second copy adjacent to top-right and bottom-left finder patterns.
  for (let i = 0; i < 8; i++) {
    setFunctionModule(modules, isFunction, 8, size - 1 - i, ((bits >>> i) & 1) !== 0);
  }
  for (let i = 8; i < 15; i++) {
    setFunctionModule(modules, isFunction, size - 15 + i, 8, ((bits >>> i) & 1) !== 0);
  }

  // Fixed dark module.
  setFunctionModule(modules, isFunction, size - 8, 8, true);
}

function drawVersionBits(
  modules: boolean[][],
  isFunction: boolean[][],
  size: number,
  version: number,
): void {
  if (version < 7) return;
  let rem = version;
  for (let i = 0; i < 12; i++) {
    rem = (rem << 1) ^ (((rem >>> 11) & 1) * 0x1f25);
  }
  const bits = (version << 12) | rem;
  for (let i = 0; i < 18; i++) {
    const dark = ((bits >>> i) & 1) !== 0;
    const a = size - 11 + (i % 3);
    const b = Math.floor(i / 3);
    setFunctionModule(modules, isFunction, a, b, dark);
    setFunctionModule(modules, isFunction, b, a, dark);
  }
}

function drawFunctionPatterns(
  modules: boolean[][],
  isFunction: boolean[][],
  size: number,
  version: number,
  ecc: QrErrorCorrectionLevel,
): void {
  // Timing patterns along row 6 and column 6.
  for (let i = 0; i < size; i++) {
    setFunctionModule(modules, isFunction, 6, i, i % 2 === 0);
    setFunctionModule(modules, isFunction, i, 6, i % 2 === 0);
  }

  // Three finder patterns + white separators.
  drawFinderPattern(modules, isFunction, size, 3, 3);
  drawFinderPattern(modules, isFunction, size, 3, size - 4);
  drawFinderPattern(modules, isFunction, size, size - 4, 3);

  // Alignment patterns (skipping corners occupied by finder patterns).
  const centers = ALIGNMENT_CENTERS[version - 1] ?? [];
  const lastIdx = centers.length - 1;
  for (let i = 0; i < centers.length; i++) {
    for (let j = 0; j < centers.length; j++) {
      if ((i === 0 && j === 0) || (i === 0 && j === lastIdx) || (i === lastIdx && j === 0)) {
        continue;
      }
      drawAlignmentPattern(modules, isFunction, centers[i]!, centers[j]!);
    }
  }

  // Reserve format and version info modules before placing data codewords.
  drawFormatBits(modules, isFunction, size, ecc, 0);
  drawVersionBits(modules, isFunction, size, version);
}

function placeCodewords(
  modules: boolean[][],
  isFunction: boolean[][],
  size: number,
  codewords: Uint8Array,
): void {
  let bitIndex = 0;
  const totalBits = codewords.length * 8;
  let upward = true;

  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) {
      right = 5;
    }
    for (let step = 0; step < size; step++) {
      const row = upward ? size - 1 - step : step;
      for (let dx = 0; dx < 2; dx++) {
        const col = right - dx;
        if (isFunction[row]![col]) continue;
        let dark = false;
        if (bitIndex < totalBits) {
          const byte = codewords[bitIndex >>> 3] ?? 0;
          dark = ((byte >>> (7 - (bitIndex & 7))) & 1) !== 0;
          bitIndex++;
        }
        modules[row]![col] = dark;
      }
    }
    upward = !upward;
  }
}

function shouldMask(mask: number, row: number, col: number): boolean {
  switch (mask) {
    case 0:
      return (row + col) % 2 === 0;
    case 1:
      return row % 2 === 0;
    case 2:
      return col % 3 === 0;
    case 3:
      return (row + col) % 3 === 0;
    case 4:
      return (Math.floor(row / 2) + Math.floor(col / 3)) % 2 === 0;
    case 5:
      return ((row * col) % 2) + ((row * col) % 3) === 0;
    case 6:
      return (((row * col) % 2) + ((row * col) % 3)) % 2 === 0;
    case 7:
      return (((row + col) % 2) + ((row * col) % 3)) % 2 === 0;
    default:
      return false;
  }
}

function applyMask(
  modules: boolean[][],
  isFunction: boolean[][],
  size: number,
  mask: number,
): void {
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (!isFunction[r]![c] && shouldMask(mask, r, c)) {
        modules[r]![c] = !modules[r]![c];
      }
    }
  }
}

function finderPatternPenalty(runLengths: readonly number[]): number {
  const n = runLengths[1] ?? 0;
  if (n <= 0) return 0;
  const core =
    runLengths[0] === n && runLengths[2] === 3 * n && runLengths[3] === n && runLengths[4] === n;
  if (!core) return 0;
  const before = runLengths[5] ?? 0;
  const after = runLengths[6] ?? 0;
  return (before >= 4 * n ? 1 : 0) + (after >= 4 * n ? 1 : 0);
}

function evaluatePenalty(modules: boolean[][], size: number): number {
  let penalty = 0;

  // Rule 1 & Rule 3 — Horizontal runs and finder-like 1:1:3:1:1 patterns.
  for (let r = 0; r < size; r++) {
    let runColor = false;
    let runX = 0;
    const history = [0, 0, 0, 0, 0, 0, 0];
    for (let c = 0; c < size; c++) {
      const dark = modules[r]![c]!;
      if (dark === runColor) {
        runX++;
        if (runX === 5) {
          penalty += 3;
        } else if (runX > 5) {
          penalty += 1;
        }
      } else {
        history.pop();
        history.unshift(runX);
        if (!runColor) {
          penalty += finderPatternPenalty(history) * 40;
        }
        runColor = dark;
        runX = 1;
      }
    }
    history.pop();
    history.unshift(runX);
    if (!runColor) {
      penalty += finderPatternPenalty(history) * 40;
    }
  }

  // Rule 1 & Rule 3 — Vertical runs and finder-like 1:1:3:1:1 patterns.
  for (let c = 0; c < size; c++) {
    let runColor = false;
    let runY = 0;
    const history = [0, 0, 0, 0, 0, 0, 0];
    for (let r = 0; r < size; r++) {
      const dark = modules[r]![c]!;
      if (dark === runColor) {
        runY++;
        if (runY === 5) {
          penalty += 3;
        } else if (runY > 5) {
          penalty += 1;
        }
      } else {
        history.pop();
        history.unshift(runY);
        if (!runColor) {
          penalty += finderPatternPenalty(history) * 40;
        }
        runColor = dark;
        runY = 1;
      }
    }
    history.pop();
    history.unshift(runY);
    if (!runColor) {
      penalty += finderPatternPenalty(history) * 40;
    }
  }

  // Rule 2 — 2x2 blocks of same-colored modules.
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const color = modules[r]![c]!;
      if (
        color === modules[r]![c + 1] &&
        color === modules[r + 1]![c] &&
        color === modules[r + 1]![c + 1]
      ) {
        penalty += 3;
      }
    }
  }

  // Rule 4 — Balance of dark vs. light modules.
  let darkCount = 0;
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (modules[r]![c]) darkCount++;
    }
  }
  const total = size * size;
  const k = Math.ceil(Math.abs(darkCount * 20 - total * 10) / total) - 1;
  penalty += Math.max(0, k) * 10;

  return penalty;
}

function validateEcc(ecc: QrErrorCorrectionLevel | undefined): QrErrorCorrectionLevel {
  if (ecc === undefined) return "M";
  if (ecc === "L" || ecc === "M") return ecc;
  throw new PaymentError({
    code: "validation",
    message: `Unsupported QR error correction level "${String(ecc)}". Expected "L" or "M".`,
  });
}

/**
 * Encodes a UTF-8 string into an ISO/IEC 18004 Byte-mode QR Code matrix (Versions 1–10).
 * Uses only Web Standard APIs (`TextEncoder`) with zero Node.js or external dependencies.
 */
export function encodeQrMatrix(
  data: string,
  options: { readonly ecc?: QrErrorCorrectionLevel } = {},
): QrMatrix {
  if (typeof data !== "string" || data.length === 0) {
    throw new PaymentError({
      code: "validation",
      message: "QR payload must be a non-empty string.",
    });
  }

  const ecc = validateEcc(options.ecc);
  const bytes = new TextEncoder().encode(data);
  const version = selectVersion(bytes.length, ecc);
  const spec = VERSION_SPECS[ecc][version - 1]!;
  const size = 17 + version * 4;

  const dataCodewords = buildDataCodewords(bytes, version, spec);
  const finalCodewords = interleaveCodewords(dataCodewords, spec);

  const modules = createGrid(size);
  const isFunction = createGrid(size);

  drawFunctionPatterns(modules, isFunction, size, version, ecc);
  placeCodewords(modules, isFunction, size, finalCodewords);

  // Evaluate all 8 mask patterns and select the lowest-penalty mask.
  let bestMask = 0;
  let bestPenalty = Number.POSITIVE_INFINITY;
  for (let mask = 0; mask < 8; mask++) {
    applyMask(modules, isFunction, size, mask);
    drawFormatBits(modules, isFunction, size, ecc, mask);
    const penalty = evaluatePenalty(modules, size);
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      bestMask = mask;
    }
    applyMask(modules, isFunction, size, mask);
  }

  applyMask(modules, isFunction, size, bestMask);
  drawFormatBits(modules, isFunction, size, ecc, bestMask);

  const frozenModules = Object.freeze(modules.map((row) => Object.freeze([...row])));
  return Object.freeze({
    size,
    modules: frozenModules,
    version,
  });
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function validateSvgColor(value: string, label: string): string {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (trimmed.length === 0 || !/^[#A-Za-z0-9(),.%\s-]+$/.test(trimmed)) {
    throw new PaymentError({
      code: "validation",
      message: `${label} must be a valid CSS color value.`,
    });
  }
  return trimmed;
}

/**
 * Encodes a UTF-8 string (such as a WeChat Pay or Alipay `qrCodeUrl`) into a compact,
 * self-contained `<svg>` string using a single background `<rect>` and a single `<path>`.
 */
export function renderQrSvg(data: string, options: QrSvgOptions = {}): string {
  const size = options.size ?? 256;
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size <= 0) {
    throw new PaymentError({
      code: "validation",
      message: "QR SVG size must be a positive integer.",
    });
  }

  const margin = options.margin ?? 4;
  if (typeof margin !== "number" || !Number.isSafeInteger(margin) || margin < 0) {
    throw new PaymentError({
      code: "validation",
      message: "QR SVG margin must be a non-negative integer.",
    });
  }

  const darkColor = validateSvgColor(options.darkColor ?? "#000000", "darkColor");
  const lightColor = validateSvgColor(options.lightColor ?? "#ffffff", "lightColor");

  const matrix = encodeQrMatrix(data, { ecc: options.ecc });
  const viewSize = matrix.size + margin * 2;

  const segments: string[] = [];
  for (let r = 0; r < matrix.size; r++) {
    const row = matrix.modules[r]!;
    let c = 0;
    while (c < matrix.size) {
      if (!row[c]) {
        c++;
        continue;
      }
      const start = c;
      while (c < matrix.size && row[c]) {
        c++;
      }
      const runLen = c - start;
      segments.push(`M${start + margin} ${r + margin}h${runLen}v1h-${runLen}z`);
    }
  }

  const escapedTitle =
    typeof options.title === "string" && options.title.length > 0
      ? escapeXml(options.title)
      : undefined;
  const ariaAttr = escapedTitle ? ` aria-label="${escapedTitle}"` : "";
  const titleNode = escapedTitle ? `<title>${escapedTitle}</title>` : "";

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${viewSize} ${viewSize}" width="${size}" height="${size}" role="img"${ariaAttr} shape-rendering="crispEdges">${titleNode}<rect width="${viewSize}" height="${viewSize}" fill="${lightColor}"/><path d="${segments.join("")}" fill="${darkColor}"/></svg>`;
}
