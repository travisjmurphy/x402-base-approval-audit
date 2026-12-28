// Multicall3 (aggregate3) ABI encoder/decoder. Pure TS, no dependencies.
// aggregate3((address,bool,bytes)[]) selector = 0x82ad56cb

export const AGGREGATE3_SELECTOR = '0x82ad56cb';
export interface Multicall3Call { target: string; allowFailure: boolean; callData: string }
export interface Multicall3Result { success: boolean; returnData: string }

const word = (n: bigint | number) => BigInt(n).toString(16).padStart(64, '0');
const padAddr = (a: string) => a.toLowerCase().replace(/^0x/, '').padStart(64, '0');

function encodeBytes(hex: string): string {
  const h = hex.replace(/^0x/, '');
  const len = h.length / 2;
  return word(len) + h.padEnd(Math.ceil(len / 32) * 64, '0');
}

export function encodeAggregate3(calls: Multicall3Call[]): string {
  const elems = calls.map((c) => padAddr(c.target) + word(c.allowFailure ? 1 : 0) + word(0x60) + encodeBytes(c.callData));
  let offsets = '';
  let cursor = calls.length * 32;
  for (const e of elems) { offsets += word(cursor); cursor += e.length / 2; }
  return AGGREGATE3_SELECTOR + word(0x20) + word(calls.length) + offsets + elems.join('');
}

export function decodeAggregate3(hex: unknown, expected: number): Multicall3Result[] | null {
  if (typeof hex !== 'string' || !/^0x[0-9a-fA-F]*$/.test(hex) || hex.length < 2 + 128) return null;
  const h = hex.slice(2);
  const rd = (byteOff: number): bigint | null => {
    const w = h.slice(byteOff * 2, byteOff * 2 + 64);
    return w.length === 64 ? BigInt('0x' + w) : null;
  };
  try {
    const arrOffB = rd(0); if (arrOffB === null) return null;
    const arrOff = Number(arrOffB);
    const nB = rd(arrOff); if (nB === null) return null;
    const n = Number(nB);
    if (n !== expected) return null;
    const base = arrOff + 32;
    const out: Multicall3Result[] = [];
    for (let i = 0; i < n; i++) {
      const offB = rd(base + i * 32); if (offB === null) return null;
      const eo = base + Number(offB);
      const successB = rd(eo); if (successB === null) return null;
      const boB = rd(eo + 32); if (boB === null) return null;
      const bo = eo + Number(boB);
      const lenB = rd(bo); if (lenB === null) return null;
      const len = Number(lenB);
      const data = h.slice((bo + 32) * 2, (bo + 32 + len) * 2);
      if (data.length !== len * 2) return null;
      out.push({ success: successB !== 0n, returnData: '0x' + data });
    }
    return out;
  } catch { return null; }
}
