import type { Progress, Result, Run, Stored } from "./state.ts";

export const UPDATE_BASE_URL = "https://coupon-clipper.arunkris.workers.dev/";

export type ViewStateName =
  | "ready"
  | "checking"
  | "running"
  | "already"
  | "stopping"
  | "stopped"
  | "done"
  | "nothing-new"
  | "card-full"
  | "signed-out"
  | "refused"
  | "offline"
  | "needs-access"
  | "tab-closed"
  | "needs-update"
  | "error";

export interface LiveChecks {
  readonly online: boolean;
  readonly hasAccess: boolean;
  readonly noAnswer: boolean;
  readonly joined: boolean;
  readonly starting?: boolean | undefined;
  readonly stopping?: boolean | undefined;
  readonly now: number;
  readonly version: string;
}

export interface ViewSlots {
  readonly n?: string | undefined;
  readonly t?: string | undefined;
  readonly left?: string | undefined;
  readonly eta?: string | undefined;
  readonly nCoupons?: string | undefined;
  readonly clippedLabel?: string | undefined;
  readonly cardTotal?: string | undefined;
  readonly dollars?: string | undefined;
  readonly cents?: string | undefined;
  readonly boostCoupons?: string | undefined;
  readonly when?: string | undefined;
  readonly retryAt?: string | undefined;
  readonly again?: string | undefined;
  readonly version?: string | undefined;
  readonly updateUrl?: string | undefined;
  readonly cause?: string | undefined;
  readonly fix?: string | undefined;
  readonly announce: string;
}

export interface PopupView {
  readonly state: ViewStateName;
  readonly slots: ViewSlots;
  readonly progress: { readonly value: number; readonly max: number } | null;
}

let timeFormatter: Intl.DateTimeFormat | null = null;
let dateFormatter: Intl.DateTimeFormat | null = null;
let dayFormatter: Intl.DateTimeFormat | null = null;
let moneyFormatter: Intl.NumberFormat | null = null;

const getMoneyFormatter = (): Intl.NumberFormat => {
  moneyFormatter ??= new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return moneyFormatter;
};

const getTimeFormatter = (): Intl.DateTimeFormat => {
  timeFormatter ??= new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit" });
  return timeFormatter;
};

const getDateFormatter = (): Intl.DateTimeFormat => {
  dateFormatter ??= new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" });
  return dateFormatter;
};

const getDayFormatter = (): Intl.DateTimeFormat => {
  dayFormatter ??= new Intl.DateTimeFormat("en-US", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  return dayFormatter;
};

const daysFromCivil = (year: number, month: number, day: number): number => {
  const y = year - (month <= 2 ? 1 : 0);
  const era = Math.floor(y / 400);
  const yoe = y - era * 400;
  const doy = Math.floor((153 * (month + (month > 2 ? -3 : 9)) + 2) / 5) + day - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146_097 + doe;
};

const dayNumber = (ms: number): number => {
  let year = 0;
  let month = 1;
  let day = 1;
  for (const part of getDayFormatter().formatToParts(ms)) {
    if (part.type === "year") {
      year = Number(part.value);
    } else if (part.type === "month") {
      month = Number(part.value);
    } else if (part.type === "day") {
      day = Number(part.value);
    }
  }
  return daysFromCivil(year, month, day);
};

const formatWhen = (ms: number, now: number): string => {
  const time = getTimeFormatter().format(ms);
  const diff = dayNumber(ms) - dayNumber(now);
  if (diff === 0) {
    return `today at ${time}`;
  }
  if (diff === -1) {
    return `yesterday at ${time}`;
  }
  if (diff === 1) {
    return `tomorrow at ${time}`;
  }
  return `${getDateFormatter().format(ms)} at ${time}`;
};

const couponsText = (count: number): string =>
  count === 1 ? "1 coupon" : `${String(count)} coupons`;

const clippedUnit = (count: number): string => (count === 1 ? "coupon clipped" : "coupons clipped");

const againLabel = (clipped: number): string =>
  clipped > 0 ? "Clip the rest" : "Clip all coupons";

const updateHref = (version: string): string =>
  `${UPDATE_BASE_URL}?have=${encodeURIComponent(version)}#update`;

const formatMoney = (
  amount: number | null,
): { readonly cardTotal?: string; readonly dollars?: string; readonly cents?: string } => {
  if (amount === null) {
    return {};
  }
  const formatted = getMoneyFormatter().format(amount);
  const dot = formatted.indexOf(".");
  const dollars = formatted.slice(1, dot);
  const cents = formatted.slice(dot + 1);
  return { cardTotal: formatted, dollars, cents };
};

const formatEta = (run: Run, progress: Progress, now: number): string | undefined => {
  const left = Math.max(0, progress.total - progress.done);
  if (left === 0 || progress.done === 0 || run.clipAt === null || now <= run.clipAt) {
    return undefined;
  }
  const remainingSeconds = Math.ceil((((now - run.clipAt) / progress.done) * left) / 1000);
  if (remainingSeconds < 5) {
    return "Almost done";
  }
  if (remainingSeconds < 60) {
    return `About ${String(remainingSeconds)} seconds left`;
  }
  const minutes = Math.round(remainingSeconds / 60);
  return minutes === 1 ? "About 1 minute left" : `About ${String(minutes)} minutes left`;
};

const partialProgress = (
  clipped: number,
  total: number,
): {
  readonly slots: { readonly n?: string; readonly t?: string; readonly nCoupons?: string };
  readonly progress: { readonly value: number; readonly max: number } | null;
} => {
  if (clipped === 0) {
    return { slots: {}, progress: null };
  }
  return {
    slots: { n: String(clipped), t: String(total), nCoupons: couponsText(clipped) },
    progress: total > 0 ? { value: clipped, max: total } : null,
  };
};

const runView = (run: Run, live: LiveChecks): PopupView => {
  const progress = run.progress;
  if (run.stop || live.stopping === true) {
    if (progress !== null && progress.clipped > 0) {
      return {
        state: "stopping",
        slots: {
          n: String(progress.clipped),
          t: String(progress.total),
          announce: "Stopping. Finishing coupons already in progress.",
        },
        progress: { value: progress.clipped, max: progress.total },
      };
    }
    return {
      state: "stopping",
      slots: { announce: "Stopping. No coupons have been clipped yet." },
      progress: null,
    };
  }
  if (progress !== null && progress.total > 0) {
    const eta = formatEta(run, progress, live.now);
    const state = live.joined ? "already" : "running";
    const announce = live.joined ? "Already clipping." : `Clipping ${couponsText(progress.total)}.`;
    return {
      state,
      slots: {
        n: String(progress.clipped),
        t: String(progress.total),
        eta,
        announce,
      },
      progress: { value: progress.clipped, max: progress.total },
    };
  }
  return {
    state: "checking",
    slots: { announce: "Checking your coupons." },
    progress: null,
  };
};

const successView = (
  state: "done" | "nothing-new",
  result: Result,
  live: LiveChecks,
): PopupView => {
  const money = formatMoney(result.cardTotal);
  const boostCoupons = result.boostSkipped > 0 ? couponsText(result.boostSkipped) : undefined;
  const when = formatWhen(result.endedAt, live.now);
  const lead =
    state === "done"
      ? `Done. ${String(result.clipped)} ${clippedUnit(result.clipped)}.`
      : "Nothing new to clip.";
  const totalAnnounce =
    money.cardTotal === undefined
      ? ""
      : ` Kroger's total for every coupon on your card, old and new, is ${money.cardTotal}.`;
  return {
    state,
    slots: {
      ...(state === "done"
        ? { n: String(result.clipped), clippedLabel: clippedUnit(result.clipped) }
        : {}),
      ...money,
      boostCoupons,
      when,
      announce: `${lead}${totalAnnounce}`,
    },
    progress: null,
  };
};

const stoppedOrFullView = (state: "stopped" | "card-full", result: Result): PopupView => {
  const left = Math.max(0, result.total - result.done);
  const partial = partialProgress(result.clipped, result.total);
  const announce =
    state === "card-full"
      ? `Your card is full. ${String(result.clipped)} of ${String(result.total)} clipped.`
      : result.clipped > 0
        ? `Stopped. ${String(result.clipped)} of ${String(result.total)} clipped.`
        : "Stopped before any coupons were clipped.";
  return {
    state,
    slots: {
      ...partial.slots,
      left: String(left),
      again: againLabel(result.clipped),
      announce,
    },
    progress: partial.progress,
  };
};

const errorView = (
  result: Result,
  live: LiveChecks,
  cause: string,
  fix: string,
  again: string,
): PopupView => {
  const partial = partialProgress(result.clipped, result.total);
  return {
    state: "error",
    slots: {
      ...partial.slots,
      cause,
      fix,
      again,
      updateUrl: updateHref(live.version),
      announce: `${cause}. ${fix}`,
    },
    progress: partial.progress,
  };
};

const resultView = (result: Result, live: LiveChecks): PopupView => {
  switch (result.outcome) {
    case "done":
      return successView("done", result, live);
    case "nothingToClip":
      return successView("nothing-new", result, live);
    case "cardFull":
      return stoppedOrFullView("card-full", result);
    case "stopped":
      return stoppedOrFullView("stopped", result);
    case "needsSignIn": {
      const partial = partialProgress(result.clipped, result.total);
      return {
        state: "signed-out",
        slots: {
          ...partial.slots,
          again: againLabel(result.clipped),
          announce: "Sign in to Kroger.",
        },
        progress: partial.progress,
      };
    }
    case "blocked": {
      const partial = partialProgress(result.clipped, result.total);
      const locked = result.retryAt !== null && result.retryAt > live.now;
      const retryLabel = locked ? formatWhen(result.retryAt, live.now) : undefined;
      return {
        state: "refused",
        slots: {
          ...partial.slots,
          retryAt: retryLabel,
          announce:
            retryLabel === undefined
              ? "Kroger paused clipping. You can try again now."
              : `Kroger paused clipping. You can try again ${retryLabel}.`,
        },
        progress: partial.progress,
      };
    }
    case "tabClosed": {
      const partial = partialProgress(result.clipped, result.total);
      return {
        state: "tab-closed",
        slots: {
          ...partial.slots,
          again: againLabel(result.clipped),
          announce: "The Kroger tab was closed.",
        },
        progress: partial.progress,
      };
    }
    case "outdated": {
      const partial = partialProgress(result.clipped, result.total);
      return {
        state: "needs-update",
        slots: {
          ...partial.slots,
          version: live.version,
          updateUrl: updateHref(live.version),
          announce: "Coupon Clipper needs an update.",
        },
        progress: partial.progress,
      };
    }
    case "interrupted":
      return errorView(
        result,
        live,
        "Clipping stopped before it finished",
        "Start it again and it picks up where it left off.",
        againLabel(result.clipped),
      );
    case "failing":
      return errorView(
        result,
        live,
        "Kroger's site is having trouble",
        "Clipping stopped. Try again in a few minutes.",
        "Try again",
      );
    case "noContext":
      return errorView(
        result,
        live,
        "Kroger didn't load your store",
        "Try again in a few minutes.",
        "Try again",
      );
  }
};

export const view = (state: Stored, live: LiveChecks): PopupView => {
  if (live.noAnswer) {
    return {
      state: "error",
      slots: {
        cause: "Coupon Clipper didn't respond",
        fix: "Close this and try again.",
        updateUrl: updateHref(live.version),
        announce: "Coupon Clipper didn't respond. Close this and try again.",
      },
      progress: null,
    };
  }
  if (state.run !== null) {
    return runView(state.run, live);
  }
  if (live.starting === true) {
    return live.stopping === true
      ? {
          state: "stopping",
          slots: { announce: "Stopping. No coupons have been clipped yet." },
          progress: null,
        }
      : {
          state: "checking",
          slots: { announce: "Checking your coupons." },
          progress: null,
        };
  }
  if (!live.online) {
    return { state: "offline", slots: { announce: "You're offline." }, progress: null };
  }
  if (!live.hasAccess) {
    return {
      state: "needs-access",
      slots: { announce: "Allow Coupon Clipper on kroger.com." },
      progress: null,
    };
  }
  if (state.last === null) {
    return { state: "ready", slots: { announce: "" }, progress: null };
  }
  return resultView(state.last, live);
};
