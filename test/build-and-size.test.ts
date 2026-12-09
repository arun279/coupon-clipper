import { readFileSync } from "node:fs";
import { crc32, inflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { evaluateSizeBudgets, parseSizeBudgets } from "../scripts/size-budget.ts";
import { buildZip } from "../scripts/zip.ts";

interface ExtractedEntry {
  readonly name: string;
  readonly method: number;
  readonly data: Buffer;
}

const EXPECTED_DOS_DATE = (46 << 9) | (1 << 5) | 1;

const parseZip = (buf: Buffer): ExtractedEntry[] => {
  const endOffset = buf.length - 22;
  expect(buf.readUInt32LE(endOffset)).toBe(0x06054b50);
  expect(buf.readUInt16LE(endOffset + 4)).toBe(0);
  expect(buf.readUInt16LE(endOffset + 6)).toBe(0);
  const count = buf.readUInt16LE(endOffset + 8);
  expect(buf.readUInt16LE(endOffset + 10)).toBe(count);
  const cdSize = buf.readUInt32LE(endOffset + 12);
  const cdOffset = buf.readUInt32LE(endOffset + 16);
  expect(buf.readUInt16LE(endOffset + 20)).toBe(0);
  expect(cdOffset + cdSize).toBe(endOffset);

  const entries: ExtractedEntry[] = [];
  let cursor = cdOffset;
  for (let i = 0; i < count; i += 1) {
    expect(buf.readUInt32LE(cursor)).toBe(0x02014b50);
    expect(buf.readUInt16LE(cursor + 4)).toBe(20);
    expect(buf.readUInt16LE(cursor + 6)).toBe(20);
    expect(buf.readUInt16LE(cursor + 8)).toBe(0x0800);
    const method = buf.readUInt16LE(cursor + 10);
    expect(buf.readUInt16LE(cursor + 12)).toBe(0);
    expect(buf.readUInt16LE(cursor + 14)).toBe(EXPECTED_DOS_DATE);
    const expectedCrc = buf.readUInt32LE(cursor + 16);
    const compSize = buf.readUInt32LE(cursor + 20);
    const rawSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const localOffset = buf.readUInt32LE(cursor + 42);
    const nameBytes = buf.subarray(cursor + 46, cursor + 46 + nameLen);
    const name = nameBytes.toString("utf8");
    cursor += 46 + nameLen;

    expect(buf.readUInt32LE(localOffset)).toBe(0x04034b50);
    expect(buf.readUInt16LE(localOffset + 4)).toBe(20);
    expect(buf.readUInt16LE(localOffset + 6)).toBe(0x0800);
    expect(buf.readUInt16LE(localOffset + 8)).toBe(method);
    expect(buf.readUInt16LE(localOffset + 10)).toBe(0);
    expect(buf.readUInt16LE(localOffset + 12)).toBe(EXPECTED_DOS_DATE);
    expect(buf.readUInt32LE(localOffset + 14)).toBe(expectedCrc);
    expect(buf.readUInt32LE(localOffset + 18)).toBe(compSize);
    expect(buf.readUInt32LE(localOffset + 22)).toBe(rawSize);
    const localNameLen = buf.readUInt16LE(localOffset + 26);
    expect(localNameLen).toBe(nameLen);
    expect(buf.subarray(localOffset + 30, localOffset + 30 + localNameLen).equals(nameBytes)).toBe(
      true,
    );
    const dataStart = localOffset + 30 + localNameLen;
    const payload = buf.subarray(dataStart, dataStart + compSize);
    const data = method === 8 ? inflateRawSync(payload) : Buffer.from(payload);
    expect(data.length).toBe(rawSize);
    expect(crc32(data) >>> 0).toBe(expectedCrc);
    entries.push({ name, method, data });
  }
  return entries;
};

describe("buildZip deterministic archive builder", () => {
  it("writes sorted, deterministic, spec-compliant ZIP entries using store or deflate", () => {
    const compressible = Buffer.from("coupon-clipper ".repeat(200), "utf8");
    const tiny = Buffer.from("hi", "utf8");
    const equalLength = Buffer.from("123456", "utf8");
    const zipA = buildZip([
      { name: "ä.txt", data: tiny },
      { name: "z.txt", data: tiny },
      { name: "icons/icon-16.png", data: equalLength },
      { name: "background.js", data: compressible },
      { name: "Z.txt", data: tiny },
    ]);
    const zipB = buildZip([
      { name: "Z.txt", data: tiny },
      { name: "background.js", data: compressible },
      { name: "icons/icon-16.png", data: equalLength },
      { name: "z.txt", data: tiny },
      { name: "ä.txt", data: tiny },
    ]);
    expect(zipA.equals(zipB)).toBe(true);

    const extracted = parseZip(zipA);
    expect(extracted.map((e) => e.name)).toEqual([
      "Z.txt",
      "background.js",
      "icons/icon-16.png",
      "z.txt",
      "ä.txt",
    ]);
    expect(extracted[1]?.method).toBe(8);
    expect(extracted[1]?.data.equals(compressible)).toBe(true);
    expect(extracted[2]?.method).toBe(0);
    expect(extracted[2]?.data.equals(equalLength)).toBe(true);
    expect(extracted[0]?.method).toBe(0);
    expect(extracted[0]?.data.equals(tiny)).toBe(true);
  });
});

describe("size-budget parser and evaluator", () => {
  it("parses committed .size-limit.json and rejects malformed or duplicate budgets", () => {
    const committed: unknown = JSON.parse(readFileSync(".size-limit.json", "utf8"));
    const parsed = parseSizeBudgets(committed);
    expect(parsed).toBeDefined();
    expect(parsed?.some((b) => b.path === "dist/background.js")).toBe(true);
    expect(parsed?.some((b) => b.path === "coupon-clipper.zip")).toBe(true);

    expect(parseSizeBudgets([{ path: "a.js", limit: 123 }])).toEqual([
      { path: "a.js", limitBytes: 123 },
    ]);
    expect(parseSizeBudgets([{ path: "a.js", limit: " 456 B " }])).toEqual([
      { path: "a.js", limitBytes: 456 },
    ]);

    const bad = [
      null,
      [],
      ["not-obj"],
      [{ path: "", limit: "10 B" }],
      [{ path: "a.js", limit: "0 B" }],
      [{ path: "a.js", limit: 0 }],
      [{ path: "a.js", limit: "10 KB" }],
      [{ path: "a.js", limit: true }],
      [
        { path: "a.js", limit: "10 B" },
        { path: "a.js", limit: "20 B" },
      ],
    ];
    for (const input of bad) {
      expect(parseSizeBudgets(input)).toBeUndefined();
    }
  });

  it("reports pass, oversize, missing, and unexpected built artifacts cleanly", () => {
    const budgets = [
      { path: "dist/a.js", limitBytes: 100 },
      { path: "dist/b.js", limitBytes: 50 },
    ];
    const ok = evaluateSizeBudgets(
      budgets,
      new Map([
        ["dist/a.js", 100],
        ["dist/b.js", 49],
      ]),
    );
    expect(ok.ok).toBe(true);
    expect(ok.problems).toEqual([]);

    const bad = evaluateSizeBudgets(
      budgets,
      new Map([
        ["dist/a.js", 101],
        ["dist/extra.js", 10],
      ]),
    );
    expect(bad.ok).toBe(false);
    expect(bad.problems).toEqual([
      "dist/a.js: 101 B exceeds limit 100 B",
      "dist/b.js: missing built artifact",
      "dist/extra.js: unexpected built artifact with no size budget",
    ]);
    expect(bad.measurements).toEqual([
      { path: "dist/a.js", bytes: 101, limitBytes: 100, ok: false },
      { path: "dist/b.js", bytes: 0, limitBytes: 50, ok: false },
    ]);
  });
});
