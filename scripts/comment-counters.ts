const STRING = /"(?:[^"\\\n]|\\.)*"/g;
const COMMENT_START = /\\\*|\(\*/g;
const MODULE_START = /^-{4,}\s*MODULE\s/m;
const MODULE_END = /^={4,}[ \t]*$/gm;

export const cfgComments = (source: string): number =>
  source.replace(STRING, '""').match(COMMENT_START)?.length ?? 0;

export const tlaComments = (source: string): number => {
  const start = MODULE_START.exec(source)?.index;
  const end = [...source.matchAll(MODULE_END)].at(-1);
  if (start === undefined || end === undefined) {
    throw new Error("no ---- MODULE header or closing ==== line");
  }
  const close = end.index + end[0].length;
  const outside = [source.slice(0, start), source.slice(close)].filter(
    (text) => text.trim() !== "",
  ).length;
  return outside + cfgComments(source.slice(start, close));
};

export const lineComments = (source: string): number =>
  source.split("\n").filter((line) => line.startsWith("#")).length;

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const PNG_TEXT_CHUNKS = new Set(["tEXt", "zTXt", "iTXt"]);

const readChunkType = (view: DataView, offset: number): string =>
  String.fromCharCode(
    view.getUint8(offset + 4),
    view.getUint8(offset + 5),
    view.getUint8(offset + 6),
    view.getUint8(offset + 7),
  );

const readChunkEnd = (view: DataView, bytes: Uint8Array, offset: number): number => {
  if (offset + 12 > bytes.length) {
    throw new Error("truncated PNG chunk header");
  }
  const next = offset + 12 + view.getUint32(offset);
  if (next > bytes.length) {
    throw new Error("truncated PNG chunk payload");
  }
  return next;
};

export const pngComments = (bytes: Uint8Array): number => {
  if (bytes.length < 8 || PNG_SIGNATURE.some((value, index) => bytes.at(index) !== value)) {
    throw new Error("invalid PNG signature");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 8;
  let count = 0;
  let sawEnd = false;
  while (offset < bytes.length) {
    const next = readChunkEnd(view, bytes, offset);
    const type = readChunkType(view, offset);
    count += PNG_TEXT_CHUNKS.has(type) ? 1 : 0;
    offset = next;
    if (type === "IEND") {
      sawEnd = true;
      break;
    }
  }
  if (!sawEnd || offset !== bytes.length) {
    throw new Error("missing IEND or trailing PNG bytes");
  }
  return count;
};

export const rcComments = (source: string): number =>
  source.split("\n").filter((line) => line.includes("#")).length;
