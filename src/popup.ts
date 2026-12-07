import { type Answer, parseAnswer } from "./messages.ts";
import { at } from "./shape.ts";
import { parseState, type Stored } from "./state.ts";
import { type View, view } from "./view.ts";

export const ANSWER_LIMIT_MS = 3000;
const KROGER_ORIGINS = { origins: ["https://www.kroger.com/*"] };

export type Press = "start" | "stop" | "allow";

const PRESSES = new Set<string>(["start", "stop", "allow"]);

export const isPress = (value: string | undefined): value is Press =>
  value !== undefined && PRESSES.has(value);

export interface PopupBrowser {
  runtime: {
    sendMessage(message: unknown): Promise<unknown>;
    getManifest(): { version: string };
  };
  storage: {
    local: { get(key: string): Promise<Record<string, unknown>> };
    onChanged: {
      addListener(
        callback: (changes: Record<string, { newValue?: unknown }>, area: string) => void,
      ): void;
    };
  };
  permissions: {
    contains(permissions: typeof KROGER_ORIGINS): Promise<boolean>;
    request(permissions: typeof KROGER_ORIGINS): Promise<boolean>;
  };
  windows: { getCurrent(): Promise<{ id?: number | undefined }> };
}

export interface PopupHost {
  now(): number;
  online(): boolean;
  wait(ms: number): Promise<void>;
  show(shown: View): void;
}

export const createPopup = (browser: PopupBrowser, host: PopupHost) => {
  const version = browser.runtime.getManifest().version;
  const live = { silent: false, online: true, access: true, joined: false, pressing: false };
  let stored: Stored | null = null;
  let asking = false;

  const render = () => {
    host.show(view(stored ?? parseState(undefined), { ...live, now: host.now(), version }));
  };

  const ask = (message: unknown): Promise<Answer | undefined> =>
    Promise.race([
      browser.runtime.sendMessage(message).then(parseAnswer, () => undefined),
      host.wait(ANSWER_LIMIT_MS).then(() => undefined),
    ]);

  const heard = (answer: Answer | undefined) => {
    live.silent = answer === undefined;
    return answer;
  };

  const check = async () => {
    live.online = host.online();
    live.access = await browser.permissions.contains(KROGER_ORIGINS);
    return live.online && live.access;
  };

  const start = async () => {
    if (live.pressing) {
      return;
    }
    live.pressing = true;
    asking = true;
    render();
    if (!(await check())) {
      asking = false;
      live.pressing = false;
      render();
      return;
    }
    const { id } = await browser.windows.getCurrent();
    const answer = heard(await ask({ type: "clip", windowId: id }));
    asking = false;
    live.joined = answer?.kind === "joined";
    live.pressing = answer?.kind === "started" && stored?.run === null;
    render();
  };

  const stop = async () => {
    heard(await ask({ type: "stop" }));
    render();
  };

  const press = (pressed: Press) => {
    switch (pressed) {
      case "start":
        return start();
      case "stop":
        return stop();
      case "allow":
        return browser.permissions.request(KROGER_ORIGINS).then(() => undefined);
    }
  };

  browser.storage.onChanged.addListener((changes, area) => {
    const change = changes.state;
    if (area === "local" && change !== undefined) {
      stored = parseState(change.newValue);
      live.pressing &&= asking || stored.run === null;
      render();
    }
  });

  const open = async () => {
    const hello = ask({ type: "hello" });
    const [early] = await Promise.all([
      browser.storage.local.get("state").then(
        (raw) => parseState(at(raw, "state")),
        () => null,
      ),
      check(),
    ]);
    if (stored === null && early?.run === null) {
      stored = early;
      render();
    }
    const state = await hello.then((answer) =>
      answer?.kind === "state" ? answer.state : undefined,
    );
    live.silent = state === undefined;
    stored = state ?? stored;
    render();
  };

  return { open, press };
};
