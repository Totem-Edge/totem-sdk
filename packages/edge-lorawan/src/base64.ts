/**
 * Minimal standard base64, independent of Buffer/atob.
 *
 * ChirpStack carries FRMPayload as base64 in JSON. The SDK runs on Node,
 * browsers and React Native, so the codec lives here rather than reaching for a
 * platform global.
 */
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

const REVERSE: Record<string, number> = (() => {
  const table: Record<string, number> = {};
  for (let i = 0; i < ALPHABET.length; i++) table[ALPHABET[i]] = i;
  return table;
})();

export function encodeBase64(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i];
    const b = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2] : 0;
    const triple = (a << 16) | (b << 8) | c;
    out += ALPHABET[(triple >> 18) & 0x3f];
    out += ALPHABET[(triple >> 12) & 0x3f];
    out += i + 1 < bytes.length ? ALPHABET[(triple >> 6) & 0x3f] : '=';
    out += i + 2 < bytes.length ? ALPHABET[triple & 0x3f] : '=';
  }
  return out;
}

export function decodeBase64(text: string): Uint8Array {
  const clean = text.replace(/[\s]/g, '');
  if (clean.length % 4 !== 0) throw new Error('base64 length must be a multiple of four');
  const padding = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
  const out = new Uint8Array((clean.length / 4) * 3 - padding);
  let offset = 0;
  for (let i = 0; i < clean.length; i += 4) {
    const chunk = clean.slice(i, i + 4);
    let triple = 0;
    for (let j = 0; j < 4; j++) {
      const char = chunk[j];
      const value = char === '=' ? 0 : REVERSE[char];
      if (value === undefined) throw new Error(`invalid base64 character ${JSON.stringify(char)}`);
      triple = (triple << 6) | value;
    }
    if (offset < out.length) out[offset++] = (triple >> 16) & 0xff;
    if (offset < out.length) out[offset++] = (triple >> 8) & 0xff;
    if (offset < out.length) out[offset++] = triple & 0xff;
  }
  return out;
}
