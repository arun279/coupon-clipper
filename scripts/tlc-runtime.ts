import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { at } from "../src/shape.ts";
import { parseJavaMajor } from "./tlc-verdict.ts";

const TOOLS_MANIFEST = ".github/actions/setup/tools.json";
const MIN_JAVA_MAJOR = 21;

const javaAtLeast21 = (command: string): boolean => {
  const probe = spawnSync(command, ["-version"], { encoding: "utf8" });
  if (probe.status !== 0) {
    return false;
  }
  const major = parseJavaMajor(`${probe.stdout}${probe.stderr}`);
  return major !== undefined && major >= MIN_JAVA_MAJOR;
};

const resolveDarwinJava = (): string | undefined => {
  const probe = spawnSync("/usr/libexec/java_home", ["-v", "21"], { encoding: "utf8" });
  const darwinHome = probe.status === 0 ? probe.stdout.trim() : "";
  const darwinJava = darwinHome === "" ? "" : join(darwinHome, "bin", "java");
  if (darwinJava !== "" && existsSync(darwinJava) && javaAtLeast21(darwinJava)) {
    return darwinJava;
  }
  return [
    "/opt/homebrew/opt/openjdk@21/bin/java",
    "/usr/local/opt/openjdk@21/bin/java",
    "/opt/homebrew/opt/openjdk/bin/java",
    "/usr/local/opt/openjdk/bin/java",
  ].find((candidate) => existsSync(candidate) && javaAtLeast21(candidate));
};

export const resolveJava = (): string => {
  const fromHome = process.env.JAVA_HOME ? join(process.env.JAVA_HOME, "bin", "java") : "";
  if (fromHome !== "" && existsSync(fromHome) && javaAtLeast21(fromHome)) {
    return fromHome;
  }
  if (javaAtLeast21("java")) {
    return "java";
  }
  const darwin = process.platform === "darwin" ? resolveDarwinJava() : undefined;
  if (darwin !== undefined) {
    return darwin;
  }
  throw new Error("Java 21+ is required; set JAVA_HOME or put java 21+ on PATH");
};

export const resolveJar = (): string => {
  const found = (process.env.PATH ?? "")
    .split(delimiter)
    .map((directory) => resolve(directory, "tla2tools"))
    .find((path) => existsSync(path));
  if (found === undefined) {
    throw new Error(`tla2tools is not on PATH; install it from ${TOOLS_MANIFEST}`);
  }
  const manifest: unknown = JSON.parse(readFileSync(TOOLS_MANIFEST, "utf8"));
  const expectedSha = at(manifest, "tla2tools", "sha256");
  if (typeof expectedSha !== "string") {
    throw new Error(`${TOOLS_MANIFEST} is missing tla2tools.sha256`);
  }
  const actualSha = createHash("sha256").update(readFileSync(found)).digest("hex");
  if (actualSha !== expectedSha) {
    throw new Error(`tla2tools SHA-256 mismatch: expected ${expectedSha}, got ${actualSha}`);
  }
  return found;
};
