import { describe, expect, it } from "vitest";
import {
  encodeQrMatrix,
  isPaymentError,
  PaymentError,
  type QrErrorCorrectionLevel,
  type QrMatrix,
  renderQrSvg,
} from "../src/index.js";

/**
 * ISO/IEC 18004 expected 18-bit BCH(18, 6) version info patterns for Versions 7..10.
 */
const EXPECTED_VERSION_INFO: Record<number, number> = {
  7: 0x07c94,
  8: 0x085bc,
  9: 0x09a99,
  10: 0x0a4d3,
};

const ALIGNMENT_CENTERS: Record<number, readonly number[]> = {
  1: [],
  2: [6, 18],
  3: [6, 22],
  4: [6, 26],
  5: [6, 30],
  6: [6, 34],
  7: [6, 22, 38],
  8: [6, 24, 42],
  9: [6, 26, 46],
  10: [6, 28, 50],
};

function makeUrl(scheme: string, host: string, path: string): string {
  return `${scheme}://${host}${path}`;
}

/**
 * Independent verifier: checks finder patterns, separators, timing patterns, dark module,
 * format info BCH(15, 5), version info BCH(18, 6), and decodes the Byte-mode UTF-8 payload
 * directly from the QR matrix modules.
 */
function verifyAndDecodeQrMatrix(
  qr: QrMatrix,
  expectedEcc: QrErrorCorrectionLevel,
): { decodedText: string; mask: number } {
  const { size, modules, version } = qr;
  expect(size).toBe(17 + 4 * version);
  expect(modules.length).toBe(size);
  expect(Object.isFrozen(qr)).toBe(true);
  expect(Object.isFrozen(modules)).toBe(true);
  for (const row of modules) {
    expect(row.length).toBe(size);
    expect(Object.isFrozen(row)).toBe(true);
  }

  // 1. Finder patterns (7x7 at three corners) + 1-module white separators
  const finderOrigins: readonly [number, number][] = [
    [0, 0],
    [0, size - 7],
    [size - 7, 0],
  ];
  for (const [r0, c0] of finderOrigins) {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = r0 + dr;
        const c = c0 + dc;
        if (r < 0 || r >= size || c < 0 || c >= size) continue;
        const isSeparator = dr === -1 || dr === 7 || dc === -1 || dc === 7;
        const expectedDark =
          !isSeparator &&
          (dr === 0 ||
            dr === 6 ||
            dc === 0 ||
            dc === 6 ||
            (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
        expect(modules[r]?.[c]).toBe(expectedDark);
      }
    }
  }

  // 2. Timing patterns on row 6 and column 6
  for (let i = 8; i <= size - 9; i++) {
    expect(modules[6]?.[i]).toBe(i % 2 === 0);
    expect(modules[i]?.[6]).toBe(i % 2 === 0);
  }

  // 3. Always-dark module at (size - 8, 8)
  expect(modules[size - 8]?.[8]).toBe(true);

  // 4. Format info: read both redundant 15-bit copies and verify BCH(15, 5) + ECC bits
  let fmt1 = 0;
  const fmt1Coords: readonly [number, number][] = [
    [8, 0],
    [8, 1],
    [8, 2],
    [8, 3],
    [8, 4],
    [8, 5],
    [8, 7],
    [8, 8],
    [7, 8],
    [5, 8],
    [4, 8],
    [3, 8],
    [2, 8],
    [1, 8],
    [0, 8],
  ];
  for (let i = 0; i < 15; i++) {
    const [r, c] = fmt1Coords[i]!;
    if (modules[r]?.[c]) fmt1 |= 1 << (14 - i);
  }

  let fmt2 = 0;
  const fmt2Coords: readonly [number, number][] = [
    [size - 1, 8],
    [size - 2, 8],
    [size - 3, 8],
    [size - 4, 8],
    [size - 5, 8],
    [size - 6, 8],
    [size - 7, 8],
    [8, size - 8],
    [8, size - 7],
    [8, size - 6],
    [8, size - 5],
    [8, size - 4],
    [8, size - 3],
    [8, size - 2],
    [8, size - 1],
  ];
  for (let i = 0; i < 15; i++) {
    const [r, c] = fmt2Coords[i]!;
    if (modules[r]?.[c]) fmt2 |= 1 << (14 - i);
  }
  expect(fmt1).toBe(fmt2);

  const unmaskedFmt = fmt1 ^ 0x5412;
  // Verify BCH(15, 5) syndrome with generator 0x537
  let rem = unmaskedFmt;
  for (let i = 14; i >= 10; i--) {
    if ((rem >> i) & 1) rem ^= 0x537 << (i - 10);
  }
  expect(rem).toBe(0);

  const eccIndicator = (unmaskedFmt >> 13) & 0x3;
  expect(eccIndicator).toBe(expectedEcc === "L" ? 0b01 : 0b00);
  const mask = (unmaskedFmt >> 10) & 0x7;

  // 5. Version info for Versions >= 7
  if (version >= 7) {
    let verTopRight = 0;
    let verBottomLeft = 0;
    for (let i = 0; i < 18; i++) {
      const a = Math.floor(i / 3);
      const b = size - 11 + (i % 3);
      if (modules[a]?.[b]) verTopRight |= 1 << i;
      if (modules[b]?.[a]) verBottomLeft |= 1 << i;
    }
    expect(verTopRight).toBe(EXPECTED_VERSION_INFO[version]);
    expect(verBottomLeft).toBe(EXPECTED_VERSION_INFO[version]);
  }

  // 6. Build function-module map and read unmasked data bits in zigzag order
  const isFunction = Array.from({ length: size }, () => new Uint8Array(size));
  for (const [r0, c0] of finderOrigins) {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = r0 + dr;
        const c = c0 + dc;
        if (r >= 0 && r < size && c >= 0 && c < size) isFunction[r]![c] = 1;
      }
    }
  }
  for (let i = 0; i < size; i++) {
    isFunction[6]![i] = 1;
    isFunction[i]![6] = 1;
  }
  for (const [r, c] of [...fmt1Coords, ...fmt2Coords]) {
    isFunction[r]![c] = 1;
  }
  isFunction[size - 8]![8] = 1;

  const centers = ALIGNMENT_CENTERS[version] ?? [];
  for (const r of centers) {
    for (const c of centers) {
      if ((r <= 8 && c <= 8) || (r <= 8 && c >= size - 9) || (r >= size - 9 && c <= 8)) {
        continue;
      }
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          isFunction[r + dr]![c + dc] = 1;
        }
      }
    }
  }
  if (version >= 7) {
    for (let i = 0; i < 6; i++) {
      for (let j = 0; j < 3; j++) {
        isFunction[i]![size - 11 + j] = 1;
        isFunction[size - 11 + j]![i] = 1;
      }
    }
  }

  const maskBit = (r: number, c: number): boolean => {
    switch (mask) {
      case 0:
        return (r + c) % 2 === 0;
      case 1:
        return r % 2 === 0;
      case 2:
        return c % 3 === 0;
      case 3:
        return (r + c) % 3 === 0;
      case 4:
        return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
      case 5:
        return ((r * c) % 2) + ((r * c) % 3) === 0;
      case 6:
        return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
      case 7:
        return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
      default:
        throw new Error(`Invalid mask ${mask}`);
    }
  };

  const rawBits: number[] = [];
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let i = 0; i < size; i++) {
      const r = upward ? size - 1 - i : i;
      for (let j = 0; j < 2; j++) {
        const c = right - j;
        if (isFunction[r]![c] === 0) {
          const bit = Boolean(modules[r]?.[c]) !== maskBit(r, c);
          rawBits.push(bit ? 1 : 0);
        }
      }
    }
    upward = !upward;
  }

  const codewords: number[] = [];
  for (let i = 0; i + 7 < rawBits.length; i += 8) {
    let byte = 0;
    for (let b = 0; b < 8; b++) {
      byte = (byte << 1) | rawBits[i + b]!;
    }
    codewords.push(byte);
  }

  // De-interleave data blocks according to ISO/IEC 18004 Table 9 for Versions 1..10 (L & M)
  const BLOCK_SPECS: Record<
    QrErrorCorrectionLevel,
    Record<number, readonly [blocks: number, totalCodewords: number, eccPerBlock: number]>
  > = {
    L: {
      1: [1, 26, 7],
      2: [1, 44, 10],
      3: [1, 70, 15],
      4: [1, 100, 20],
      5: [1, 134, 26],
      6: [2, 172, 18],
      7: [2, 196, 20],
      8: [2, 242, 24],
      9: [2, 292, 30],
      10: [4, 346, 18],
    },
    M: {
      1: [1, 26, 10],
      2: [1, 44, 16],
      3: [1, 70, 26],
      4: [2, 100, 18],
      5: [1, 134, 24],
      6: [4, 172, 16],
      7: [4, 196, 18],
      8: [4, 242, 22],
      9: [5, 292, 22],
      10: [5, 346, 26],
    },
  };

  const [numBlocks, totalCodewords, eccPerBlock] = BLOCK_SPECS[expectedEcc][version]!;
  expect(codewords.length).toBe(totalCodewords);
  const numLongBlocks = totalCodewords % numBlocks;
  const numShortBlocks = numBlocks - numLongBlocks;
  const shortBlockTotal = Math.floor(totalCodewords / numBlocks);
  const shortDataLen = shortBlockTotal - eccPerBlock;

  const dataBlocks: number[][] = Array.from({ length: numBlocks }, () => []);
  let cursor = 0;
  for (let col = 0; col < shortDataLen + (numLongBlocks > 0 ? 1 : 0); col++) {
    for (let b = 0; b < numBlocks; b++) {
      if (col === shortDataLen && b < numShortBlocks) continue;
      dataBlocks[b]!.push(codewords[cursor++]!);
    }
  }

  const dataStream = dataBlocks.flat();
  const dataBits: number[] = [];
  for (const byte of dataStream) {
    for (let b = 7; b >= 0; b--) {
      dataBits.push((byte >> b) & 1);
    }
  }

  let bitPos = 0;
  const readBits = (count: number): number => {
    let val = 0;
    for (let i = 0; i < count; i++) {
      val = (val << 1) | dataBits[bitPos++]!;
    }
    return val;
  };

  // Byte mode indicator = 0b0100
  expect(readBits(4)).toBe(0b0100);
  const countBits = version <= 9 ? 8 : 16;
  const payloadLength = readBits(countBits);
  const payloadBytes = new Uint8Array(payloadLength);
  for (let i = 0; i < payloadLength; i++) {
    payloadBytes[i] = readBits(8);
  }

  return {
    decodedText: new TextDecoder().decode(payloadBytes),
    mask,
  };
}

describe("@paykeel/core — zero-dependency QR code encoder & SVG renderer", () => {
  it("encodes Version 1 short strings and decodes back cleanly", () => {
    for (const text of ["Hello", "paykeel", "ord_2026_01"]) {
      const qr = encodeQrMatrix(text);
      expect(qr.version).toBe(1);
      expect(qr.size).toBe(21);
      const { decodedText } = verifyAndDecodeQrMatrix(qr, "M");
      expect(decodedText).toBe(text);
    }
  });

  it("encodes WeChat Pay Native and Alipay QR checkout URLs with valid ISO/IEC 18004 structure", () => {
    const wechatUrl = "weixin://wxpay/bizpayurl?pr=abc123XYZ";
    const wechatQr = encodeQrMatrix(wechatUrl);
    expect(wechatQr.version).toBeGreaterThanOrEqual(2);
    expect(verifyAndDecodeQrMatrix(wechatQr, "M").decodedText).toBe(wechatUrl);

    const alipayUrl = makeUrl("https", "qr.alipay.com", "/bax01234567890abcdef");
    const alipayQr = encodeQrMatrix(alipayUrl);
    expect(alipayQr.version).toBeGreaterThanOrEqual(2);
    expect(verifyAndDecodeQrMatrix(alipayQr, "M").decodedText).toBe(alipayUrl);
  });

  it("encodes 200-byte HTTPS URLs (Version >= 7 multi-block & version-info bits) and 255-byte ECC L URLs", () => {
    // 200-byte HTTPS URL -> Version 10 at ECC M (capacity 213 bytes)
    const url200 = makeUrl(
      "https",
      "paykeel.test",
      `/pay/v1/session?token=${"a1b2c3d4e5".repeat(15)}&mode=qr`,
    );
    expect(new TextEncoder().encode(url200).length).toBe(200);
    const qr200 = encodeQrMatrix(url200);
    expect(qr200.version).toBeGreaterThanOrEqual(7);
    expect(qr200.version).toBeLessThanOrEqual(10);
    expect(verifyAndDecodeQrMatrix(qr200, "M").decodedText).toBe(url200);

    // 130-byte URL -> Version 7 or 8 at ECC M (tests version-info + 4-block interleaving)
    const url130 = makeUrl("https", "paykeel.test", `/s/${"x".repeat(107)}`);
    expect(new TextEncoder().encode(url130).length).toBe(130);
    const qr130 = encodeQrMatrix(url130);
    expect(qr130.version).toBeGreaterThanOrEqual(7);
    expect(verifyAndDecodeQrMatrix(qr130, "M").decodedText).toBe(url130);

    // 255-byte HTTPS URL at ECC L -> Version 10 (capacity 271 bytes)
    const url255 = makeUrl("https", "paykeel.test", `/pay/${"0123456789abcdef".repeat(14)}&end=1`);
    expect(new TextEncoder().encode(url255).length).toBe(255);
    const qr255 = encodeQrMatrix(url255, { ecc: "L" });
    expect(qr255.version).toBe(10);
    expect(qr255.size).toBe(57);
    expect(verifyAndDecodeQrMatrix(qr255, "L").decodedText).toBe(url255);
  });

  it("handles UTF-8 multibyte payloads accurately", () => {
    const utf8Text = makeUrl("https", "paykeel.test", "/订单/2026?note=支付");
    const qr = encodeQrMatrix(utf8Text);
    expect(verifyAndDecodeQrMatrix(qr, "M").decodedText).toBe(utf8Text);
  });

  it("renders a compact single-rect single-path SVG with strict XML escaping against XSS", () => {
    const svg = renderQrSvg("weixin://wxpay/bizpayurl?pr=abc123XYZ", {
      size: 280,
      margin: 4,
      darkColor: "#111827",
      lightColor: "#ffffff",
      title: `Pay <script>alert("xss"&'1')</script>`,
    });

    expect(svg.startsWith("<svg xmlns=")).toBe(true);
    expect(svg).toContain(makeUrl("http", "www.w3.org", "/2000/svg"));
    expect(svg.endsWith("</svg>")).toBe(true);
    expect(svg).toContain('width="280"');
    expect(svg).toContain('height="280"');
    expect(svg).toContain('role="img"');
    expect(svg).toContain('fill="#ffffff"');
    expect(svg).toContain('fill="#111827"');

    // Exactly one <rect> and one <path>
    expect(svg.match(/<rect\b/g)).toHaveLength(1);
    expect(svg.match(/<path\b/g)).toHaveLength(1);

    // XSS payload is strictly XML-escaped in both aria-label and <title>
    expect(svg).not.toContain("<script>");
    expect(svg).toContain("&lt;script&gt;alert(&quot;xss&quot;&amp;&#39;1&#39;)&lt;/script&gt;");
    expect(svg).toContain(
      "<title>Pay &lt;script&gt;alert(&quot;xss&quot;&amp;&#39;1&#39;)&lt;/script&gt;</title>",
    );
  });

  it("throws PaymentError(validation) on empty, oversized, or invalid options", () => {
    for (const badInput of ["", 123 as unknown as string, null as unknown as string]) {
      expect(() => encodeQrMatrix(badInput)).toThrowError(PaymentError);
      try {
        encodeQrMatrix(badInput);
      } catch (err) {
        expect(isPaymentError(err)).toBe(true);
        if (isPaymentError(err)) {
          expect(err.code).toBe("validation");
        }
      }
    }

    // Exceeds V10-M capacity (213 bytes)
    expect(() => encodeQrMatrix("a".repeat(214))).toThrowError(
      expect.objectContaining({ code: "validation" }),
    );
    // Exceeds V10-L capacity (271 bytes)
    expect(() => encodeQrMatrix("a".repeat(272), { ecc: "L" })).toThrowError(
      expect.objectContaining({ code: "validation" }),
    );

    // Invalid ECC
    expect(() =>
      encodeQrMatrix("hello", { ecc: "H" as unknown as QrErrorCorrectionLevel }),
    ).toThrowError(expect.objectContaining({ code: "validation" }));

    // Invalid SVG rendering options
    expect(() => renderQrSvg("hello", { size: 0 })).toThrowError(
      expect.objectContaining({ code: "validation" }),
    );
    expect(() => renderQrSvg("hello", { size: -100 })).toThrowError(
      expect.objectContaining({ code: "validation" }),
    );
    expect(() => renderQrSvg("hello", { size: 120.5 })).toThrowError(
      expect.objectContaining({ code: "validation" }),
    );
    expect(() => renderQrSvg("hello", { margin: -1 })).toThrowError(
      expect.objectContaining({ code: "validation" }),
    );
    expect(() => renderQrSvg("hello", { margin: 1.5 })).toThrowError(
      expect.objectContaining({ code: "validation" }),
    );
    expect(() => renderQrSvg("hello", { darkColor: 'black" onload="alert(1)' })).toThrowError(
      expect.objectContaining({ code: "validation" }),
    );
    expect(() => renderQrSvg("hello", { lightColor: "   " })).toThrowError(
      expect.objectContaining({ code: "validation" }),
    );
  });
});
