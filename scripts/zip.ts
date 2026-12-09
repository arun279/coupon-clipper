import { crc32, deflateRawSync } from "node:zlib";

export interface ZipEntry {
  readonly name: string;
  readonly data: Uint8Array;
}

const DOS_TIME = 0;
const DOS_DATE = 0x5c21;
const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;

const writeU16 = (buf: Buffer, offset: number, value: number) => {
  buf.writeUInt16LE(value, offset);
};

const writeU32 = (buf: Buffer, offset: number, value: number) => {
  buf.writeUInt32LE(value >>> 0, offset);
};

export const buildZip = (entries: readonly ZipEntry[]): Buffer => {
  const prepared = entries
    .map((entry) => ({ nameBytes: Buffer.from(entry.name, "utf8"), data: entry.data }))
    .sort((a, b) => Buffer.compare(a.nameBytes, b.nameBytes));
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of prepared) {
    const { nameBytes } = entry;
    const raw = Buffer.from(entry.data);
    const deflated = deflateRawSync(raw, { level: 9 });
    const useDeflate = deflated.length < raw.length;
    const payload = useDeflate ? deflated : raw;
    const method = useDeflate ? METHOD_DEFLATE : METHOD_STORE;
    const sum = crc32(raw);

    const local = Buffer.alloc(30 + nameBytes.length);
    writeU32(local, 0, 0x04034b50);
    writeU16(local, 4, 20);
    writeU16(local, 6, 0x0800);
    writeU16(local, 8, method);
    writeU16(local, 10, DOS_TIME);
    writeU16(local, 12, DOS_DATE);
    writeU32(local, 14, sum);
    writeU32(local, 18, payload.length);
    writeU32(local, 22, raw.length);
    writeU16(local, 26, nameBytes.length);
    nameBytes.copy(local, 30);

    localParts.push(local, payload);

    const central = Buffer.alloc(46 + nameBytes.length);
    writeU32(central, 0, 0x02014b50);
    writeU16(central, 4, 20);
    writeU16(central, 6, 20);
    writeU16(central, 8, 0x0800);
    writeU16(central, 10, method);
    writeU16(central, 12, DOS_TIME);
    writeU16(central, 14, DOS_DATE);
    writeU32(central, 16, sum);
    writeU32(central, 20, payload.length);
    writeU32(central, 24, raw.length);
    writeU16(central, 28, nameBytes.length);
    writeU32(central, 42, offset);
    nameBytes.copy(central, 46);

    centralParts.push(central);
    offset += local.length + payload.length;
  }

  const centralSize = centralParts.reduce((total, part) => total + part.length, 0);
  const eocd = Buffer.alloc(22);
  writeU32(eocd, 0, 0x06054b50);
  writeU16(eocd, 8, prepared.length);
  writeU16(eocd, 10, prepared.length);
  writeU32(eocd, 12, centralSize);
  writeU32(eocd, 16, offset);

  return Buffer.concat([...localParts, ...centralParts, eocd]);
};
