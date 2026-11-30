/**
 * Tests only: a synthetic PNG of the given size with a valid chunk structure (IHDR, IDAT, IEND, real CRCs), as the
 * signature page checks before upload. The IDAT bytes are filler (`padding` bytes): jsdom never decodes them.
 */
export function testPng(width: number, height: number, padding = 0): Uint8Array<ArrayBuffer> {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const u32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
  const chunk = (type: string, data: number[]) => {
    const body = [...type].map((ch) => ch.charCodeAt(0)).concat(data);
    let c = 0xffffffff;
    for (const byte of body) c = crcTable[(c ^ byte) & 255]! ^ (c >>> 8);
    return [...u32(data.length), ...body, ...u32((c ^ 0xffffffff) >>> 0)];
  };
  return new Uint8Array([
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a,
    ...chunk('IHDR', [...u32(width), ...u32(height), 8, 6, 0, 0, 0]),
    ...chunk('IDAT', new Array<number>(Math.max(1, padding)).fill(0)),
    ...chunk('IEND', []),
  ]);
}
