import { readFileSync } from "node:fs";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { answerOf, parseAnswer, parseMessage } from "../src/messages.ts";
import {
  ANSWER_LIMIT_MS,
  createPopup,
  isPress,
  type PopupBrowser,
  type Press,
} from "../src/popup.ts";
import { parseState, type Stored } from "../src/state.ts";
import { type View, view } from "../src/view.ts";
import { type Draw, draws } from "./draws.ts";
import { flush } from "./fake-chrome.ts";
import { progressArb, resultArb, runArb, storedArb } from "./states.ts";

interface Ask {
  message: unknown;
  wait: number;
  answer: (value: unknown) => void;
  fail: () => void;
  expire: () => void;
}

type Event =
  | { kind: "show"; view: View }
  | { kind: "send"; message: unknown; online: boolean; access: boolean }
  | { kind: "answer"; message: unknown; answer: unknown }
  | { kind: "expire"; message: unknown }
  | { kind: "change"; area: string }
  | { kind: "read"; idle: boolean }
  | { kind: "press"; press: Press }
  | { kind: "request"; asked: unknown };

const SILENT = "Coupon Clipper didn't respond";

const buttons = new Map(
  [
    ...readFileSync("static/popup.html", "utf8").matchAll(
      /<template id="state-([a-z-]+)">([\s\S]*?)<\/template>/g,
    ),
  ].map(([, name, body]) => [
    name,
    [...(body ?? "").matchAll(/<button[^>]*>/g)].map(([tag]) => ({
      action: /data-action="(\w+)"/.exec(tag)?.[1],
      needs: /data-if="(\w+)"/.exec(tag)?.[1],
      blockedBy: /data-disabled-if="(\w+)"/.exec(tag)?.[1],
    })),
  ]),
);

const filled = (slots: View["slots"], name: string | undefined) =>
  name !== undefined && (slots[name] ?? "") !== "";

const pressesIn = ({ name, slots }: View): Press[] =>
  (buttons.get(name) ?? []).flatMap(({ action, needs, blockedBy }) =>
    isPress(action) && (needs === undefined || filled(slots, needs)) && !filled(slots, blockedBy)
      ? [action]
      : [],
  );

const simulate = async (draw: Draw) => {
  const events: Event[] = [];
  const open: Ask[] = [];
  const pendingSends: Omit<Ask, "wait" | "expire">[] = [];
  const changed: ((changes: Record<string, { newValue?: unknown }>, area: string) => void)[] = [];
  const flags = { online: draw(fc.boolean()), access: draw(fc.boolean()) };
  const browser: PopupBrowser = {
    runtime: {
      sendMessage: (message) =>
        new Promise((resolve, reject) => {
          events.push({ kind: "send", message, ...flags });
          pendingSends.push({ message, answer: resolve, fail: () => reject(new Error("closed")) });
        }),
      getManifest: () => ({ version: "1.0.0" }),
    },
    storage: {
      local: {
        get: (key) => {
          const raw = draw(fc.oneof({ weight: 5, arbitrary: storedArb }, fc.anything()));
          const read = draw(fc.boolean());
          events.push({ kind: "read", idle: read && parseState(raw).run === null });
          return read ? Promise.resolve({ [key]: raw }) : Promise.reject(new Error("storage"));
        },
      },
      onChanged: { addListener: (callback) => changed.push(callback) },
    },
    permissions: {
      contains: () => Promise.resolve(flags.access),
      request: (asked) => {
        events.push({ kind: "request", asked });
        return Promise.resolve(true);
      },
    },
    windows: { getCurrent: () => Promise.resolve({ id: 7 }) },
  };
  const popup = createPopup(browser, {
    now: () => 1_765_000_000_000,
    online: () => flags.online,
    wait: (ms) =>
      new Promise((resolve) => {
        const send = pendingSends.shift();
        if (send !== undefined) {
          open.push({ ...send, wait: ms, expire: () => resolve() });
        }
      }),
    show: (shown) => {
      events.push({ kind: "show", view: shown });
    },
  });

  const fitting = (message: unknown) => {
    const kinds = {
      hello: () => answerOf({ kind: "state", state: draw(storedArb) }),
      stop: () => answerOf({ kind: "ok" }),
      clip: () => answerOf({ kind: draw(fc.constantFrom("started" as const, "joined" as const)) }),
    };
    return kinds[parseMessage(message)?.type ?? "stop"]();
  };

  const take = () => {
    const ask = draw(fc.constantFrom(undefined, ...open));
    if (ask !== undefined) {
      open.splice(open.indexOf(ask), 1);
    }
    return ask;
  };

  const steps = {
    answer: () => {
      const ask = take();
      if (ask !== undefined) {
        const answer = draw(
          fc.oneof({ weight: 6, arbitrary: fc.constant(fitting(ask.message)) }, fc.anything()),
        );
        events.push({ kind: "answer", message: ask.message, answer });
        ask.answer(answer);
      }
    },
    fail: () => {
      const ask = take();
      if (ask !== undefined) {
        events.push({ kind: "answer", message: ask.message, answer: undefined });
        ask.fail();
      }
    },
    expire: () => {
      const ask = take();
      if (ask !== undefined) {
        events.push({ kind: "expire", message: ask.message });
        ask.expire();
      }
    },
    change: () => {
      const area = draw(fc.constantFrom("local", "local", "sync"));
      events.push({ kind: "change", area });
      const raw = draw(fc.oneof({ weight: 5, arbitrary: storedArb }, fc.anything()));
      for (const listener of changed) {
        listener({ state: { newValue: raw } }, area);
      }
    },
    press: () => {
      const onScreen = events.findLast((event) => event.kind === "show");
      const press = draw(fc.constantFrom(undefined, ...(onScreen ? pressesIn(onScreen.view) : [])));
      if (press !== undefined) {
        events.push({ kind: "press", press });
        popup.press(press).catch(() => undefined);
      }
    },
    weather: () => {
      flags.online = draw(fc.boolean());
      flags.access = draw(fc.boolean());
    },
  };

  popup.open().catch(() => undefined);
  await flush();
  const count = draw(fc.integer({ min: 0, max: 30 }));
  for (let index = 0; index < count; index += 1) {
    steps[
      draw(fc.constantFrom("answer", "answer", "fail", "expire", "change", "press", "weather"))
    ]();
    await flush();
  }
  return { events, open, unpaired: pendingSends.length };
};

const popups = async (check: (events: Event[], open: Ask[], unpaired: number) => void) => {
  await fc.assert(
    fc.asyncProperty(draws, async (draw) => {
      const { events, open, unpaired } = await simulate(draw);
      check(events, open, unpaired);
    }),
    { endOnFailure: true },
  );
};

const typeOf = (message: unknown) => parseMessage(message)?.type;

const silentAfter = (event: Event, silent: boolean) => {
  if (event.kind === "expire") {
    return true;
  }
  if (event.kind !== "answer") {
    return silent;
  }
  const kind = parseAnswer(event.answer)?.kind;
  return kind === undefined || (typeOf(event.message) === "hello" && kind !== "state");
};

const clipKind = (event: Event) =>
  "message" in event && typeOf(event.message) === "clip" ? event.kind : undefined;

const NOW = 1_765_000_000_000;
const CALM = {
  silent: false,
  online: true,
  access: true,
  joined: false,
  pressing: false,
  now: NOW,
  version: "1.0.0",
};

const manualPopup = (setup: {
  storage: unknown;
  read?: Promise<Record<string, unknown>>;
  online?: boolean;
  access?: boolean;
  now?: number;
}) => {
  const shown: View[] = [];
  const sent: (string | undefined)[] = [];
  const replies: ((value: unknown) => void)[] = [];
  const listeners: ((changes: Record<string, { newValue?: unknown }>, area: string) => void)[] = [];
  const popup = createPopup(
    {
      runtime: {
        sendMessage: (message) =>
          new Promise((resolve) => {
            sent.push(typeOf(message));
            replies.push(resolve);
          }),
        getManifest: () => ({ version: "1.0.0" }),
      },
      storage: {
        local: { get: (key) => setup.read ?? Promise.resolve({ [key]: setup.storage }) },
        onChanged: { addListener: (listener) => listeners.push(listener) },
      },
      permissions: {
        contains: () => Promise.resolve(setup.access ?? true),
        request: () => Promise.resolve(true),
      },
      windows: { getCurrent: () => Promise.resolve({ id: 7 }) },
    },
    {
      now: () => setup.now ?? NOW,
      online: () => setup.online ?? true,
      wait: () => new Promise(() => undefined),
      show: (shownView) => shown.push(shownView),
    },
  );
  const openWith = async (state: Stored) => {
    const opened = popup.open();
    await flush();
    replies.shift()?.(answerOf({ kind: "state", state }));
    await opened;
  };
  return {
    popup,
    openWith,
    shown,
    sent,
    reply: (value: unknown) => replies.shift()?.(value),
    change: (state: Stored) => {
      for (const listener of listeners) {
        listener({ state: { newValue: state } }, "local");
      }
    },
  };
};

const IDLE: Stored = { schema: 1, run: null, last: null, sweep: [] };

const pressedWhenIdle = async () => {
  const manual = manualPopup({ storage: IDLE });
  await manual.openWith(IDLE);
  return { manual, pressed: manual.popup.press("start") };
};

describe("popup", () => {
  it("sends only messages the worker accepts, each with a 3 second answer limit", async () => {
    await popups((events, open, unpaired) => {
      expect(unpaired).toBe(0);
      for (const event of events) {
        if (event.kind === "send") {
          expect(parseMessage(event.message)).toBeDefined();
        }
      }
      expect(open.every(({ wait }) => wait === ANSWER_LIMIT_MS)).toBe(true);
    });
  });

  it("shows the no-answer error exactly while the latest answer was missing, late or unreadable", async () => {
    await popups((events) => {
      let silent = false;
      for (const event of events) {
        silent = silentAfter(event, silent);
        if (event.kind === "show") {
          expect(event.view.slots.cause === SILENT).toBe(silent);
        }
      }
    });
  });

  it("renders only after an answer, a passed answer limit, a press, a change to its own state or a stored state with no run", async () => {
    const triggerOf = (event: Event) => {
      if (event.kind === "change") {
        return `change:${event.area}`;
      }
      return event.kind === "read" && !event.idle ? "read:run" : event.kind;
    };
    await popups((events) => {
      let trigger = "open";
      for (const event of events) {
        if (event.kind === "show") {
          expect(["answer", "expire", "press", "change:local", "read"]).toContain(trigger);
        } else {
          trigger = triggerOf(event);
        }
      }
    });
  });

  it("shows a press at once and never has two clips waiting for an answer", async () => {
    await popups((events) => {
      let waiting = 0;
      events.forEach((event, index) => {
        const clip = clipKind(event);
        if (clip === "send") {
          const press = events.findLastIndex(
            (earlier, at) => at < index && earlier.kind === "press" && earlier.press === "start",
          );
          expect(events[press + 1]?.kind).toBe("show");
        }
        waiting +=
          new Map([
            ["send", 1],
            ["answer", -1],
            ["expire", -1],
          ]).get(clip ?? "") ?? 0;
        expect(waiting).toBeLessThanOrEqual(1);
      });
    });
  });

  it("checks the connection and kroger.com access before every clip and never sends one without them", async () => {
    await popups((events) => {
      for (const event of events) {
        if (event.kind === "send" && typeOf(event.message) === "clip") {
          expect(event.online && event.access).toBe(true);
        }
      }
    });
  });

  it("says Already clipping only after the worker answered that it joined a run", async () => {
    await popups((events) => {
      let joined = false;
      for (const event of events) {
        if (event.kind === "answer" && typeOf(event.message) === "clip") {
          joined = JSON.stringify(event.answer) === JSON.stringify({ joined: true });
        }
        if (event.kind === "show" && event.view.name === "already") {
          expect(joined).toBe(true);
        }
      }
    });
  });

  it("shows each answer, expiry and change to its own state at once", async () => {
    await popups((events) => {
      events.forEach((event, index) => {
        const settles =
          event.kind === "answer" ||
          event.kind === "expire" ||
          (event.kind === "change" && event.area === "local");
        if (settles) {
          expect(events[index + 1]?.kind).toBe("show");
        }
      });
    });
  });

  it("paints a stored state without a run before the worker answers, and waits for the worker when a run is stored", async () => {
    await fc.assert(
      fc.asyncProperty(storedArb, fc.boolean(), fc.boolean(), async (state, online, access) => {
        const manual = manualPopup({ storage: state, online, access });
        manual.popup.open().catch(() => undefined);
        await flush();
        expect(manual.shown).toEqual(
          state.run === null ? [view(state, { ...CALM, online, access })] : [],
        );
        expect(manual.sent).toEqual(["hello"]);
      }),
    );
  });

  it("follows the latest clip answer between Already clipping and Clipping", async () => {
    await fc.assert(
      fc.asyncProperty(
        runArb,
        progressArb,
        fc.array(fc.constantFrom("started" as const, "joined" as const), {
          minLength: 1,
          maxLength: 6,
        }),
        async (run, progress, kinds) => {
          const state: Stored = {
            schema: 1,
            run: { ...run, stop: false, progress },
            last: null,
            sweep: [],
          };
          const manual = manualPopup({ storage: undefined, now: run.startedAt });
          await manual.openWith(state);
          for (const kind of kinds) {
            const pressed = manual.popup.press("start");
            await flush();
            manual.reply(answerOf({ kind }));
            await pressed;
            expect(manual.shown.at(-1)?.name).toBe(kind === "joined" ? "already" : "running");
          }
        },
      ),
    );
  });

  it("keeps showing Checking after a started answer until the run is stored, then follows the stored state", async () => {
    await fc.assert(
      fc.asyncProperty(runArb, resultArb, async (run, last) => {
        const { manual, pressed } = await pressedWhenIdle();
        expect(manual.shown.at(-1)?.name).toBe("checking");
        await flush();
        manual.change({ ...IDLE, last });
        manual.reply(answerOf({ kind: "started" }));
        await pressed;
        expect(manual.shown.at(-1)?.name).toBe("checking");
        manual.change({ ...IDLE, run: { ...run, stop: false, progress: null } });
        manual.change({ ...IDLE, last });
        expect(manual.shown.at(-1)).toEqual(view({ ...IDLE, last }, { ...CALM, now: NOW }));
        expect(manual.sent.filter((type) => type === "clip")).toHaveLength(1);
      }),
    );
  });

  it("ignores a second Clip press until the first is answered, even across state changes", async () => {
    await fc.assert(
      fc.asyncProperty(runArb, resultArb, async (run, last) => {
        const { manual, pressed } = await pressedWhenIdle();
        await flush();
        manual.change({ ...IDLE, run: { ...run, stop: false, progress: null } });
        manual.change({ ...IDLE, last });
        await manual.popup.press("start");
        manual.reply(answerOf({ kind: "joined" }));
        await pressed;
        expect(manual.sent.filter((type) => type === "clip")).toHaveLength(1);
      }),
    );
  });

  it("keeps a newer stored state when the first storage read finishes after it", async () => {
    await fc.assert(
      fc.asyncProperty(storedArb, resultArb, async (early, last) => {
        const read = Promise.withResolvers<Record<string, unknown>>();
        const manual = manualPopup({ storage: undefined, read: read.promise });
        manual.popup.open().catch(() => undefined);
        const newer: Stored = { schema: 1, run: null, last, sweep: [] };
        manual.change(newer);
        read.resolve({ state: early });
        await flush();
        expect(manual.shown.at(-1)).toEqual(view(newer, { ...CALM, now: NOW }));
      }),
    );
  });

  it("accepts exactly the three presses the popup has buttons for", () => {
    fc.assert(
      fc.property(fc.oneof(fc.string(), fc.constantFrom("start", "stop", "allow")), (value) => {
        expect(isPress(value)).toBe(["start", "stop", "allow"].includes(value));
      }),
    );
    expect(isPress(undefined)).toBe(false);
  });

  it("goes back to the live check's view when a press finds no connection or no kroger.com access", async () => {
    await fc.assert(
      fc.asyncProperty(fc.boolean(), async (online) => {
        const manual = manualPopup({ storage: IDLE, online, access: !online });
        manual.popup.open().catch(() => undefined);
        await flush();
        await manual.popup.press("start");
        expect(manual.shown.at(-1)?.name).toBe(online ? "needs-access" : "offline");
        expect(manual.sent).toEqual(["hello"]);
      }),
    );
  });

  it("sends Stop when Stop is pressed and shows the state once it is answered", async () => {
    const stopping: Stored = {
      schema: 1,
      run: {
        mark: "cc-0f6a3b2c-1d4e-4f5a-8b6c-7d8e9f0a1b2c",
        startedAt: NOW,
        stop: true,
        outcome: null,
        progress: null,
      },
      last: null,
      sweep: [],
    };
    const manual = manualPopup({ storage: undefined });
    await manual.openWith({ ...stopping, run: null });
    const pressed = manual.popup.press("stop");
    await flush();
    manual.change(stopping);
    manual.reply(answerOf({ kind: "ok" }));
    await pressed;
    expect(manual.sent.at(-1)).toBe("stop");
    expect(manual.shown.at(-1)?.name).toBe("stopping");
  });

  it("asks the browser for kroger.com alone when Allow is pressed, and sends nothing for it", async () => {
    await popups((events) => {
      events.forEach((event, index) => {
        if (event.kind === "press" && event.press === "allow") {
          expect(events[index + 1]).toEqual({
            kind: "request",
            asked: { origins: ["https://www.kroger.com/*"] },
          });
        }
      });
    });
  });
});
