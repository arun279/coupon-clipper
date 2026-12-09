import type { Message, WindowId } from "./messages.ts";
import { at, isObject } from "./shape.ts";
import { parseState, type Stored } from "./state.ts";
import { type PopupView, view } from "./view.ts";

export const MESSAGE_TIMEOUT_MS = 3_000;

export interface PopupEnv {
  readonly now: () => number;
  readonly version: string;
  readonly isOnline: () => boolean;
  readonly hasHostAccess: () => Promise<boolean>;
  readonly requestHostAccess: () => Promise<boolean>;
  readonly readStored: () => Promise<unknown>;
  readonly getWindowId: () => Promise<WindowId | undefined>;
  readonly sendMessage: (message: Message) => Promise<unknown>;
  readonly onStorageChanged: (listener: (nextRaw: unknown) => void) => () => void;
  readonly scheduleTimeout: (fn: () => void, ms: number) => () => void;
  readonly render: (shown: PopupView) => void;
  readonly focusStart: () => void;
}

export interface PopupController {
  readonly init: () => Promise<void>;
  readonly start: () => Promise<void>;
  readonly stop: () => Promise<void>;
  readonly allow: () => Promise<void>;
  readonly dispose: () => void;
}

const sendWithTimeout = async (env: PopupEnv, message: Message): Promise<unknown> => {
  const { promise: timeout, resolve } = Promise.withResolvers<undefined>();
  const cancel = env.scheduleTimeout(() => resolve(undefined), MESSAGE_TIMEOUT_MS);
  const pending = env.sendMessage(message).catch(() => undefined);
  const result = await Promise.race([pending, timeout]);
  cancel();
  return result;
};

const hasErrorField = (reply: unknown): boolean =>
  !isObject(reply) || typeof at(reply, "error") === "string";

const MAX_TIMER_MS = 2_147_483_647;
const RETRY_GRACE_MS = 25;

export const createPopupController = (env: PopupEnv): PopupController => {
  let stored: Stored = parseState(undefined);
  let hasAccess = true;
  let noAnswer = false;
  let joined = false;
  let starting = false;
  let stopping = false;
  let startPending = false;
  let storageSeq = 0;
  let disposed = false;
  let unsubscribe: (() => void) | null = null;
  let cancelRetryTimer: (() => void) | null = null;

  const lockedUntil = (): number | null =>
    stored.run === null &&
    stored.last?.outcome === "blocked" &&
    stored.last.retryAt !== null &&
    stored.last.retryAt > env.now()
      ? stored.last.retryAt
      : null;

  const clearRetryTimer = () => {
    cancelRetryTimer?.();
    cancelRetryTimer = null;
  };

  const syncRetryTimer = () => {
    clearRetryTimer();
    const deadline = lockedUntil();
    if (deadline !== null) {
      const delay = Math.min(Math.max(1, deadline - env.now() + RETRY_GRACE_MS), MAX_TIMER_MS);
      cancelRetryTimer = env.scheduleTimeout(() => {
        cancelRetryTimer = null;
        paint();
      }, delay);
    }
  };

  const paint = (focus = false) => {
    if (disposed) {
      return;
    }
    syncRetryTimer();
    env.render(
      view(stored, {
        online: env.isOnline(),
        hasAccess,
        noAnswer,
        joined,
        starting,
        stopping,
        now: env.now(),
        version: env.version,
      }),
    );
    if (focus) {
      env.focusStart();
    }
  };

  const applyStored = (raw: unknown) => {
    stored = parseState(raw);
    if (stored.run !== null) {
      starting = false;
    } else {
      joined = false;
      stopping = false;
    }
  };

  const refreshAccess = async (): Promise<boolean> => {
    try {
      hasAccess = await env.hasHostAccess();
    } catch {
      hasAccess = false;
    }
    return hasAccess;
  };

  const init = async (): Promise<void> => {
    unsubscribe = env.onStorageChanged((nextRaw) => {
      storageSeq += 1;
      noAnswer = false;
      applyStored(nextRaw);
      paint();
    });
    const [rawStored] = await Promise.all([
      env.readStored().catch(() => undefined),
      refreshAccess(),
    ]);
    if (storageSeq === 0) {
      applyStored(rawStored);
    }
    paint(true);
    const seqBeforeHello = storageSeq;
    const reply = await sendWithTimeout(env, { type: "hello" });
    if (hasErrorField(reply)) {
      if (storageSeq === seqBeforeHello) {
        noAnswer = true;
        paint();
      }
      return;
    }
    noAnswer = false;
    if (storageSeq === seqBeforeHello) {
      applyStored(at(reply, "state"));
    }
    paint();
  };

  const applyClipReply = (reply: unknown, seqBeforeClip: number) => {
    if (hasErrorField(reply)) {
      starting = false;
      if (storageSeq === seqBeforeClip) {
        noAnswer = true;
      }
      paint();
      return;
    }
    if (at(reply, "joined") === true) {
      joined = true;
      starting = false;
      paint();
      return;
    }
    if (at(reply, "locked") === true) {
      starting = false;
      if (storageSeq === seqBeforeClip) {
        applyStored(at(reply, "state"));
      }
      paint();
    }
  };

  const runStart = async (): Promise<void> => {
    const accessOk = await refreshAccess();
    if (!env.isOnline() || !accessOk) {
      noAnswer = false;
      paint();
      return;
    }
    const windowId = await env.getWindowId().catch(() => undefined);
    if (windowId === undefined) {
      noAnswer = true;
      paint();
      return;
    }
    noAnswer = false;
    if (stored.run === null && lockedUntil() === null) {
      starting = true;
      paint();
    }
    const seqBeforeClip = storageSeq;
    applyClipReply(await sendWithTimeout(env, { type: "clip", windowId }), seqBeforeClip);
  };

  const start = async (): Promise<void> => {
    if (startPending) {
      return;
    }
    startPending = true;
    try {
      await runStart();
    } finally {
      startPending = false;
    }
  };

  const stop = async (): Promise<void> => {
    noAnswer = false;
    if (stored.run !== null || starting) {
      stopping = true;
      paint();
    }
    const seqBeforeStop = storageSeq;
    const reply = await sendWithTimeout(env, { type: "stop" });
    if (hasErrorField(reply)) {
      stopping = false;
      if (storageSeq === seqBeforeStop) {
        noAnswer = true;
      }
      paint();
    }
  };

  const allow = async (): Promise<void> => {
    hasAccess = await env.requestHostAccess().catch(() => false);
    noAnswer = false;
    paint();
  };

  const dispose = () => {
    disposed = true;
    clearRetryTimer();
    unsubscribe?.();
    unsubscribe = null;
  };

  return { init, start, stop, allow, dispose };
};
