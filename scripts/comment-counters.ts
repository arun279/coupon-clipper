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

export const rcComments = (source: string): number =>
  source.split("\n").filter((line) => line.includes("#")).length;
