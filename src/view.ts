import type { Outcome, Progress, Result, Run, Stored } from "./state.ts";

export const VIEWS = [
  "ready",
  "checking",
  "running",
  "already",
  "stopping",
  "stopped",
  "done",
  "nothing-new",
  "card-full",
  "signed-out",
  "refused",
  "offline",
  "needs-access",
  "tab-closed",
  "needs-update",
  "error",
] as const;

export type ViewName = (typeof VIEWS)[number];

export type Slots = Readonly<Record<string, string>>;

export interface View {
  name: ViewName;
  slots: Slots;
}

export interface Live {
  silent: boolean;
  online: boolean;
  access: boolean;
  joined: boolean;
  pressing: boolean;
  now: number;
  version: string;
}

const UPDATE_PAGE = "https://coupon-clipper.arunkris.workers.dev/";
const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

const onFirstUse = <T>(make: () => T) => {
  let made: T | undefined;
  return () => {
    made ??= make();
    return made;
  };
};

const whole = onFirstUse(() => new Intl.NumberFormat("en-US"));
const money = onFirstUse(
  () =>
    new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: "USD",
      minimumFractionDigits: 2,
    }),
);
const clock = onFirstUse(
  () => new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit" }),
);
const date = onFirstUse(() => new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" }));

const count = (value: number) => whole().format(value);

const coupons = (value: number) => `${count(value)} ${value === 1 ? "coupon" : "coupons"}`;

const dayStart = (time: number) => new Date(time).setHours(0, 0, 0, 0);

const at = (time: number, now: number) => {
  const days = Math.round((dayStart(time) - dayStart(now)) / DAY_MS);
  const day = { [-1]: "yesterday", 0: "today", 1: "tomorrow" }[days] ?? `on ${date().format(time)}`;
  return `${day} at ${clock().format(time)}`;
};

const againLabel = (clipped: number) => (clipped > 0 ? "Clip the rest" : "Clip all coupons");

const figures = ({ clipped, total, done }: Progress) => ({
  n: count(clipped),
  t: count(total),
  left: count(total - done),
  nCoupons: coupons(clipped),
});

const clippedFigures = (progress: Progress) => (progress.clipped > 0 ? figures(progress) : null);

const totals = ({ cardTotal, boostSkipped }: Progress) => {
  const boost = boostSkipped > 0 ? { boostCoupons: coupons(boostSkipped) } : {};
  if (cardTotal === null) {
    return { ...boost, totalSentence: "" };
  }
  const shown = money().format(cardTotal);
  const [dollars = "", cents = ""] = shown.slice(1).split(".");
  return {
    ...boost,
    cardTotal: shown,
    dollars,
    cents,
    totalSentence: ` Kroger's total for every coupon on your card, old and new, is ${shown}.`,
  };
};

const timeLeft = (run: Run, progress: Progress, now: number) => {
  if (progress.done === 0) {
    return {};
  }
  const left = ((now - run.startedAt) / progress.done) * (progress.total - progress.done);
  const minutes = Math.round(left / MINUTE_MS);
  if (minutes < 1) {
    return { eta: "Less than a minute left" };
  }
  return { eta: minutes === 1 ? "About a minute left" : `About ${count(minutes)} minutes left` };
};

const checking: View = { name: "checking", slots: { announce: "Checking your coupons." } };

const live = (run: Run, joined: boolean, now: number): View => {
  const { progress } = run;
  if (run.stop) {
    const clipped = progress === null ? null : clippedFigures(progress);
    const announce =
      clipped === null
        ? "Stopping. No coupons have been clipped yet."
        : "Stopping. Finishing the coupons in progress.";
    return { name: "stopping", slots: { ...clipped, announce } };
  }
  if (progress === null) {
    return checking;
  }
  const { n, t } = figures(progress);
  const slots = { n, t, ...timeLeft(run, progress, now) };
  return joined
    ? { name: "already", slots: { ...slots, announce: "Already clipping." } }
    : { name: "running", slots: { ...slots, announce: `Clipping ${coupons(progress.total)}.` } };
};

const updateUrl = (version: string) => `${UPDATE_PAGE}?have=${version}#update`;

const error = (cause: string, fix: string, version: string, extra: Slots = {}): View => ({
  name: "error",
  slots: { ...extra, cause, fix, updateUrl: updateUrl(version), announce: `${cause}. ${fix}` },
});

const finished = (result: Result, { now, version }: Live): View => {
  const outcomes: Record<Outcome, () => View> = {
    done: () => {
      const { totalSentence, ...card } = totals(result);
      return {
        name: "done",
        slots: {
          ...card,
          n: count(result.clipped),
          clippedLabel: result.clipped === 1 ? "coupon clipped" : "coupons clipped",
          when: at(result.endedAt, now),
          announce: `Done. ${coupons(result.clipped)} clipped.${totalSentence}`,
        },
      };
    },
    nothingToClip: () => {
      const { totalSentence, ...card } = totals(result);
      return {
        name: "nothing-new",
        slots: {
          ...card,
          when: at(result.endedAt, now),
          announce: `Nothing new to clip.${totalSentence}`,
        },
      };
    },
    cardFull: () => {
      const { n, t, left } = figures(result);
      return {
        name: "card-full",
        slots: {
          n,
          t,
          left,
          again: againLabel(result.clipped),
          announce: `Your card is full. ${n} of ${t} clipped.`,
        },
      };
    },
    stopped: () => {
      const clipped = clippedFigures(result);
      const announce =
        clipped === null
          ? "Stopped before any coupons were clipped."
          : `Stopped. ${clipped.n} of ${clipped.t} clipped.`;
      return {
        name: "stopped",
        slots: { ...clipped, again: againLabel(result.clipped), announce },
      };
    },
    needsSignIn: () => ({
      name: "signed-out",
      slots: {
        ...clippedFigures(result),
        again: againLabel(result.clipped),
        announce: "Sign in to Kroger.",
      },
    }),
    blocked: () => {
      const waiting =
        result.retryAt !== null && result.retryAt > now ? { retryAt: at(result.retryAt, now) } : {};
      const announce =
        "retryAt" in waiting
          ? `Kroger paused clipping. You can try again ${waiting.retryAt}.`
          : "Kroger paused clipping. You can try again now.";
      return { name: "refused", slots: { ...clippedFigures(result), ...waiting, announce } };
    },
    outdated: () => ({
      name: "needs-update",
      slots: {
        ...clippedFigures(result),
        version,
        updateUrl: updateUrl(version),
        announce: "Coupon Clipper needs an update.",
      },
    }),
    tabClosed: () => ({
      name: "tab-closed",
      slots: {
        ...clippedFigures(result),
        again: againLabel(result.clipped),
        announce: "The Kroger tab was closed.",
      },
    }),
    interrupted: () =>
      error(
        "Clipping stopped before it finished",
        "Start it again and it picks up where it left off.",
        version,
        { ...clippedFigures(result), again: againLabel(result.clipped) },
      ),
    failing: () =>
      error(
        "Kroger's site is having trouble",
        "Clipping stopped. Try again in a few minutes.",
        version,
        { ...clippedFigures(result), again: "Try again" },
      ),
    noContext: () =>
      error("Kroger didn't load your store", "Try again in a few minutes.", version, {
        ...clippedFigures(result),
        again: "Try again",
      }),
  };
  return outcomes[result.outcome]();
};

export const view = (state: Stored, current: Live): View => {
  if (current.silent) {
    return error("Coupon Clipper didn't respond", "Close this and try again.", current.version);
  }
  if (state.run !== null) {
    return live(state.run, current.joined, current.now);
  }
  if (current.pressing) {
    return checking;
  }
  if (!current.online) {
    return { name: "offline", slots: { announce: "You're offline." } };
  }
  if (!current.access) {
    return { name: "needs-access", slots: { announce: "Allow Coupon Clipper on kroger.com." } };
  }
  if (state.last === null) {
    return { name: "ready", slots: { announce: "Clip all your Kroger coupons." } };
  }
  return finished(state.last, current);
};
