import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  type Coupon,
  classifyClip,
  type Reply,
  readContext,
  readList,
  readTotals,
} from "../src/kroger.ts";
import { place, signinUrl } from "../src/marks.ts";
import type { Request } from "../src/requests.ts";
import { next, start } from "../src/run.ts";
import { selectCoupons } from "../src/select.ts";
import { at } from "../src/shape.ts";
import { type Outcome, parseState, type Result } from "../src/state.ts";
import type { Answer, Effect, Event, Step } from "../src/step.ts";
import type { Exchange } from "../src/transport.ts";
import { type Draw, draws } from "./draws.ts";
import { contextReply, exchangeFor, isRefusal, listReply, requestKind } from "./kroger-replies.ts";
import { clipReply, html, json } from "./replies.ts";

const MARK = "cc-00000000-0000-4000-8000-000000000001";

const viaStorage = (value: unknown): unknown => JSON.parse(JSON.stringify(value));
const OTHER = "cc-00000000-0000-4000-8000-000000000002";
const TAB = 1;
const WINDOW = 3;
const KROGER = "https://www.kroger.com";
const SIGNIN_DEADLINE = 30_000;

interface Taken {
  effect: Effect;
  event: Event;
  after: Step;
}

const sometimes = <T>(odds: number, usual: T, ...rare: T[]) =>
  fc.oneof(
    { weight: odds, arbitrary: fc.constant(usual) },
    ...rare.map((value) => fc.constant(value)),
  );

const rejected: Answer = { kind: "rejected" };
const gone: Answer = { kind: "gone" };
const done: Answer = { kind: "done" };
const tab = (url: string | undefined, complete: boolean): Answer => ({
  kind: "tab",
  url,
  complete,
  online: true,
});

const waitingPages = [
  tab(signinUrl(MARK), false),
  tab(`${KROGER}/connect-auth?code=x`, false),
  tab(`${KROGER}/connect-auth?code=x`, true),
  tab(undefined, false),
];

const endingPages = [
  tab(`${KROGER}/savings/cl/coupons/#${OTHER}`, true),
  tab(signinUrl(MARK), true),
  tab(undefined, true),
  gone,
  rejected,
];

const pages = fc.oneof(
  { weight: 8, arbitrary: fc.constantFrom(...waitingPages) },
  {
    weight: 6,
    arbitrary: fc
      .boolean()
      .map((complete) => tab(`${KROGER}/savings/cl/coupons/#${MARK}`, complete)),
  },
  { weight: 1, arbitrary: fc.constantFrom(...endingPages) },
);

const probes = fc
  .constantFrom(
    signinUrl(MARK),
    signinUrl(MARK),
    `${KROGER}/savings/cl/coupons/#${MARK}`,
    "https://login.kroger.com/u/login",
    undefined,
  )
  .map((url): Answer => ({ kind: "probed", url }));

const oddsArb = fc.constantFrom(3, 30, 400);

const faultsArb = fc.record({
  odds: fc.constantFrom(30, 400),
  context: oddsArb,
  list: oddsArb,
  clip: oddsArb,
  totals: fc.constantFrom(1, 3, 30),
});

type Faults = typeof faultsArb extends fc.Arbitrary<infer T> ? T : never;

const answerFor = (effect: Effect, draw: Draw, faults: Faults): Answer =>
  draw(fc.integer({ min: 0, max: faults.odds * 2 })) === 0
    ? rejected
    : usualAnswer(effect, draw, faults);

const usualAnswer = (effect: Effect, draw: Draw, faults: Faults): Answer => {
  const { odds } = faults;
  switch (effect.kind) {
    case "open":
      return draw(sometimes<Answer>(odds, { kind: "opened", tabId: TAB }, rejected));
    case "keep":
    case "close":
      return draw(sometimes<Answer>(odds, done, gone, rejected));
    case "probe":
      return draw(fc.oneof({ weight: 3, arbitrary: probes }, fc.constantFrom(gone, rejected)));
    case "poll": {
      const page = draw(pages);
      return page.kind === "tab"
        ? { ...page, online: draw(fc.integer({ min: 0, max: odds })) > 0 }
        : page;
    }
    case "settle":
      return draw(
        fc.oneof(
          {
            weight: odds,
            arbitrary: fc
              .boolean()
              .map((sweepPending): Answer => ({ kind: "settled", sweepPending })),
          },
          fc.constant(rejected),
        ),
      );
    case "access":
      return draw(
        fc.constantFrom<Answer>(
          { kind: "access", granted: true },
          { kind: "access", granted: false },
          rejected,
        ),
      );
    case "send":
      return {
        kind: "exchange",
        exchange: draw(exchangeFor(effect.request, faults[requestKind(effect.request)])),
      };
    case "wave":
      return {
        kind: "wave",
        exchanges: effect.requests.map((request) => draw(exchangeFor(request, faults.clip))),
      };
    case "record":
    case "progress":
    case "decide":
    case "clear":
      return draw(sometimes<Answer>(odds, done, rejected));
  }
};

const pauseOf = (effect: Effect) => (effect.kind === "poll" ? effect.pause : 0);

const drive = (draw: Draw, stopChance = 40): Taken[] => {
  let step = start(MARK, WINDOW);
  let now = 1_700_000_000_000;
  let stop = false;
  const faults = draw(faultsArb);
  const { odds } = faults;
  let openedAt: number | undefined;
  const taken: Taken[] = [];
  while (step.effect !== null && taken.length < 500) {
    const { effect } = step;
    const deadline = (openedAt ?? now) + SIGNIN_DEADLINE;
    now = Math.max(
      now + pauseOf(effect),
      draw(
        fc.oneof(
          { weight: 20, arbitrary: fc.integer({ min: 0, max: 4000 }).map((wait) => now + wait) },
          { weight: 1, arbitrary: fc.constantFrom(deadline, deadline + 1) },
        ),
      ),
    );
    stop ||= draw(fc.integer({ min: 0, max: Math.round((stopChance * odds) / 30) })) === 0;
    const event: Event = { answer: answerFor(effect, draw, faults), stop, now };
    step = next(step.state, event);
    openedAt ??= event.answer.kind === "opened" ? now : undefined;
    taken.push({ effect, event, after: step });
  }
  return taken;
};

const runs = (check: (taken: Taken[]) => void, stopChance?: number) => {
  fc.assert(
    fc.property(draws, (draw) => check(drive(draw, stopChance))),
    { endOnFailure: true },
  );
};

const resultOf = (taken: readonly Taken[]): Result => {
  const decided = taken.find(({ effect }) => effect.kind === "decide");
  if (decided?.effect.kind !== "decide") {
    throw new Error("the run never decided an outcome");
  }
  return decided.effect.result;
};

const working = (taken: readonly Taken[]) =>
  taken.slice(
    0,
    taken.findIndex(({ effect }) => effect.kind === "decide"),
  );

const exchangesOf = ({ answer }: Event): readonly Exchange[] => {
  if (answer.kind === "exchange") {
    return [answer.exchange];
  }
  return answer.kind === "wave" ? answer.exchanges : [];
};

const sends = (taken: readonly Taken[]) =>
  taken.flatMap(({ effect, event }) => {
    const exchanges = exchangesOf(event);
    if (effect.kind === "send") {
      return [{ request: effect.request, exchange: exchanges[0] }];
    }
    return effect.kind === "wave"
      ? effect.requests.map((request, index) => ({ request, exchange: exchanges[index] }))
      : [];
  });

const replyOf = (exchange: Exchange | undefined) =>
  exchange?.kind === "reply" ? exchange.reply : undefined;

const isWave = (effect: Effect | null) => effect?.kind === "wave";

const NOW = 1_700_000_000_000;

const eligibleCoupons = (count: number) =>
  Array.from({ length: count }, (_, index) => ({
    id: String(500 + index),
    addedToCard: false,
    canBeAddedToCard: true,
    specialSavings: [],
    savings: 1,
  }));

const clipSuccess = () => clipReply("success");

const couponOf = ({ body }: Request) => String(at(JSON.parse(body ?? "null"), "couponId"));

const smoothAnswer = (
  effect: Effect,
  coupons: readonly unknown[],
  totals: Reply,
  clip: (id: string) => Reply,
): Answer => {
  const reply = (request: Request): Exchange => ({
    kind: "reply",
    reply:
      requestKind(request) === "context"
        ? contextReply
        : requestKind(request) === "clip"
          ? clip(couponOf(request))
          : requestKind(request) === "list"
            ? listReply(coupons, false, 0)
            : totals,
  });
  switch (effect.kind) {
    case "open":
      return { kind: "opened", tabId: TAB };
    case "poll":
      return tab(`${KROGER}/savings/cl/coupons/#${MARK}`, true);
    case "access":
      return { kind: "access", granted: true };
    case "send":
      return { kind: "exchange", exchange: reply(effect.request) };
    case "wave":
      return { kind: "wave", exchanges: effect.requests.map(reply) };
    case "settle":
      return { kind: "settled", sweepPending: false };
    case "keep":
    case "probe":
    case "close":
    case "record":
    case "progress":
    case "decide":
    case "clear":
      return done;
  }
};

const smoothRun = (
  coupons: readonly unknown[],
  totals = listReply([], false, 0),
  clip: (id: string) => Reply = clipSuccess,
) => {
  let step = start(MARK, WINDOW);
  const effects: Effect[] = [];
  while (step.effect !== null) {
    effects.push(step.effect);
    step = next(step.state, {
      answer: smoothAnswer(step.effect, coupons, totals, clip),
      stop: false,
      now: NOW,
    });
  }
  return effects;
};

const haltOutcomes = {
  signedOut: "needsSignIn",
  blocked: "blocked",
  failing: "failing",
  unexpected: "outdated",
} as const;

const failedOutcomes = {
  tabGone: "tabClosed",
  frozenOrTimedOut: "interrupted",
  network: "interrupted",
  offPage: "interrupted",
  badShape: "outdated",
} as const;

type Ending = Outcome | "continue";

interface Sofar {
  openedAt: number;
  seen: Coupon[];
  refusedInRow: number;
}

const contextEnding = (reply: Reply, stopped: Ending): Ending => {
  const read = readContext(reply);
  if (read.kind === "context") {
    return stopped;
  }
  return read.kind === "noContext" ? "noContext" : haltOutcomes[read.kind];
};

const listEnding = (reply: Reply, stopped: Ending, sofar: Sofar): Ending => {
  const read = readList(reply);
  if (read.kind !== "page") {
    return haltOutcomes[read.kind];
  }
  const fresh = read.coupons.some(({ id }) => !sofar.seen.some((seen) => seen.id === id));
  sofar.seen.push(...read.coupons);
  if (read.hasMore) {
    return fresh ? stopped : "outdated";
  }
  return selectCoupons(sofar.seen).eligible.length === 0 ? "nothingToClip" : stopped;
};

const clipEnding = (reply: Reply, sofar: Sofar): Ending => {
  const read = classifyClip(reply);
  sofar.refusedInRow = read.kind === "refused" ? sofar.refusedInRow + 1 : 0;
  switch (read.kind) {
    case "clipped":
    case "alreadyClipped":
    case "unavailable":
      return "continue";
    case "refused":
      return sofar.refusedInRow === 3 ? "failing" : "continue";
    case "cardFull":
      return "cardFull";
    case "signedOut":
    case "blocked":
    case "failing":
    case "unexpected":
      return haltOutcomes[read.kind];
  }
};

const totalsEnding = (reply: Reply | undefined): Ending =>
  reply !== undefined && readTotals(reply).kind === "blocked" ? "blocked" : "done";

const sendEnding = (request: Request, answer: Answer, stop: boolean, sofar: Sofar): Ending => {
  const kind = requestKind(request);
  const exchange = answer.kind === "exchange" ? answer.exchange : undefined;
  const reply = exchange?.kind === "reply" ? exchange.reply : undefined;
  if (kind === "totals") {
    return totalsEnding(reply);
  }
  if (exchange === undefined) {
    return "interrupted";
  }
  if (reply === undefined) {
    return exchange.kind === "failed" ? failedOutcomes[exchange.cause] : "needsSignIn";
  }
  const stopped = stop ? "stopped" : "continue";
  if (kind === "context") {
    return contextEnding(reply, stopped);
  }
  return listEnding(reply, stopped, sofar);
};

const waveEnding = (answer: Answer, sofar: Sofar): Ending => {
  if (answer.kind !== "wave") {
    return "interrupted";
  }
  const halts: Ending[] = [];
  const failures: Ending[] = [];
  for (const exchange of answer.exchanges) {
    if (exchange.kind === "failed") {
      failures.push(failedOutcomes[exchange.cause]);
    } else {
      const ending = exchange.kind === "reply" ? clipEnding(exchange.reply, sofar) : "needsSignIn";
      halts.push(...(ending === "continue" ? [] : [ending]));
    }
  }
  return halts.includes("blocked") ? "blocked" : (halts[0] ?? failures[0] ?? "continue");
};

const pollEnding = ({ answer, stop, now }: Event, { openedAt }: Sofar): Ending => {
  if (answer.kind !== "tab") {
    return answer.kind === "gone" ? "tabClosed" : "interrupted";
  }
  if (!answer.online) {
    return "interrupted";
  }
  const where = place(answer.url, answer.complete, MARK);
  if (where === "ready") {
    return stop ? "stopped" : "continue";
  }
  if (where !== "waiting") {
    return where === "refused" ? "blocked" : "continue";
  }
  if (stop) {
    return "stopped";
  }
  return now > openedAt + SIGNIN_DEADLINE ? "interrupted" : "continue";
};

const probeEnding = ({ answer, stop }: Event): Ending => {
  if (answer.kind !== "probed") {
    return answer.kind === "gone" ? "tabClosed" : "interrupted";
  }
  if (answer.url === signinUrl(MARK)) {
    return "blocked";
  }
  return stop ? "stopped" : "continue";
};

const unlessRejected = ({ answer, stop }: Event): Ending => {
  if (answer.kind === "rejected") {
    return "interrupted";
  }
  return stop ? "stopped" : "continue";
};

const stepEnding = (effect: Effect, event: Event, sofar: Sofar): Ending => {
  const { answer } = event;
  switch (effect.kind) {
    case "record":
      return unlessRejected(event);
    case "progress":
      return answer.kind !== "rejected" && effect.progress.done === effect.progress.total
        ? "continue"
        : unlessRejected(event);
    case "open":
      sofar.openedAt = event.now;
      return answer.kind === "opened" ? unlessRejected(event) : "interrupted";
    case "keep":
      return answer.kind === "gone" ? "tabClosed" : unlessRejected(event);
    case "probe":
      return probeEnding(event);
    case "poll":
      return pollEnding(event, sofar);
    case "access":
      return answer.kind === "access" && answer.granted ? "needsSignIn" : "interrupted";
    case "send":
      return sendEnding(effect.request, answer, event.stop, sofar);
    case "wave":
      return waveEnding(answer, sofar);
    case "decide":
    case "close":
    case "settle":
    case "clear":
      throw new Error(`no ending rule for ${effect.kind}`);
  }
};

const endings = (taken: readonly Taken[]): Ending[] => {
  const sofar: Sofar = { openedAt: 0, seen: [], refusedInRow: 0 };
  return working(taken).map(({ effect, event }) => stepEnding(effect, event, sofar));
};

const cardChangers = new Set(["clipped", "alreadyClipped"]);

const cardTotalAfter = (request: Request, reply: Reply, before: number | null) => {
  if (requestKind(request) === "clip") {
    return cardChangers.has(classifyClip(reply).kind) ? null : before;
  }
  const read = requestKind(request) === "totals" ? readTotals(reply) : readList(reply);
  return read.kind === "totals" || read.kind === "page"
    ? read.totals.clippedSavingsTotalValue
    : before;
};

interface Figures {
  cardTotal: number | null;
  clipped: number;
}

const krogerFigures = (taken: readonly Taken[]) =>
  sends(working(taken)).reduce<Figures>(
    (figures, { request, exchange }) => {
      const reply = replyOf(exchange);
      return reply === undefined
        ? figures
        : {
            cardTotal: cardTotalAfter(request, reply, figures.cardTotal),
            clipped:
              figures.clipped +
              (requestKind(request) === "clip" && classifyClip(reply).kind === "clipped" ? 1 : 0),
          };
    },
    { cardTotal: null, clipped: 0 },
  );

const pagesRead = (taken: readonly Taken[]) =>
  sends(taken).flatMap(({ request, exchange }) => {
    const reply = replyOf(exchange);
    const read =
      reply !== undefined && requestKind(request) === "list" ? readList(reply) : undefined;
    return read?.kind === "page" ? [read] : [];
  });

const listFigures = (taken: readonly Taken[]) => {
  const read = pagesRead(taken);
  const coupons = read.flatMap((page) => page.coupons);
  if (read.at(-1)?.hasMore !== false || coupons.length > 9999) {
    return { total: 0, boostSkipped: 0 };
  }
  const { eligible, boostSkipped } = selectCoupons(coupons);
  return { total: eligible.length, boostSkipped };
};

const refusedPage = (effect: Effect, event: Event) =>
  effect.kind === "poll" &&
  event.answer.kind === "tab" &&
  event.answer.online &&
  event.answer.complete &&
  event.answer.url?.startsWith(KROGER) === true &&
  !event.answer.url.includes("connect-auth") &&
  !event.answer.url.endsWith(MARK);

const refusalWaits = (event: Event) =>
  exchangesOf(event)
    .map(replyOf)
    .filter((reply) => reply !== undefined && isRefusal(reply))
    .map((reply) => (reply?.retryAfter == null ? 30 * 60 * 1000 : Number(reply.retryAfter) * 1000));

const isRefusalStep = (effect: Effect, event: Event) =>
  refusedPage(effect, event) ||
  (event.answer.kind === "probed" && event.answer.url === signinUrl(MARK)) ||
  refusalWaits(event).length > 0;

describe("next", () => {
  it("reaches the late phases in the fixed-seed runs the properties check", () => {
    const all = fc.sample(draws, 1000).map((draw) => drive(draw));
    const waves = (taken: readonly Taken[]) => taken.filter(({ effect }) => isWave(effect));
    expect(Math.max(...all.map((taken) => waves(taken).length))).toBeGreaterThanOrEqual(3);
    expect(
      all.some((taken) => {
        const clips = waves(taken);
        return clips.length >= 2 && clips.at(-1)?.after.effect?.kind === "decide";
      }),
    ).toBe(true);
    expect(
      all.some((taken) => {
        const last = working(taken).slice(-1);
        return pagesRead(last).at(0)?.hasMore === true && resultOf(taken).outcome === "outdated";
      }),
    ).toBe(true);
    expect(
      all.some((taken) =>
        taken.some(
          ({ effect, event }) =>
            effect.kind === "send" &&
            requestKind(effect.request) === "totals" &&
            refusalWaits(event).length > 0,
        ),
      ),
    ).toBe(true);
  });

  it("ends exactly when, and how, the plan's tables say for each answer", () => {
    runs((taken) => {
      const steps = working(taken);
      const named = (ending: string, index: number) =>
        `${steps[index]?.effect.kind ?? ""} ${steps[index]?.event.answer.kind ?? ""}: ${ending}`;
      expect(endings(taken).map(named)).toEqual(
        [...steps.slice(1).map(() => "continue"), resultOf(taken).outcome].map(named),
      );
    }, 30);
  });

  it("always ends, through exactly one outcome, a close of its own tab, one final write and one alarm clear", () => {
    runs((taken) => {
      expect(taken.at(-1)?.after.effect).toBeNull();
      const tail = taken.slice(taken.findIndex(({ effect }) => effect.kind === "decide"));
      const opened = taken.some(
        ({ effect, event }) => effect.kind === "open" && event.answer.kind === "opened",
      );
      const settled = tail.find(({ effect }) => effect.kind === "settle");
      expect(tail.map(({ effect }) => effect.kind)).toEqual([
        "decide",
        ...(opened && resultOf(taken).outcome !== "tabClosed" ? ["close"] : []),
        "settle",
        ...(settled?.event.answer.kind === "settled" && !settled.event.answer.sweepPending
          ? ["clear"]
          : []),
      ]);
      if (settled?.effect.kind === "settle") {
        expect(settled.effect.result).toEqual(resultOf(taken));
        expect(settled.effect.result.seen).toBe(false);
        const close = tail.find(({ effect }) => effect.kind === "close");
        expect(settled.effect.keepMark).toBe(close?.event.answer.kind === "rejected");
      }
    });
  });

  it("opens one tab and touches no tab but the one it opened", () => {
    runs((taken) => {
      expect(taken.filter(({ effect }) => effect.kind === "open").length).toBeLessThanOrEqual(1);
      const openAt = taken.findIndex(
        ({ effect, event }) => effect.kind === "open" && event.answer.kind === "opened",
      );
      taken.forEach(({ effect }, index) => {
        if ("tabId" in effect) {
          expect(effect.tabId).toBe(TAB);
          expect(index).toBeGreaterThan(openAt);
        }
      });
      const open = taken.find(({ effect }) => effect.kind === "open");
      if (open?.effect.kind === "open") {
        expect(open.effect).toEqual({ kind: "open", url: signinUrl(MARK), windowId: WINDOW });
      }
    });
  });

  it("opens no tab, asks for no page and sends no clip once Stop is pressed", () => {
    const startsWork = (effect: Effect | null) =>
      effect !== null &&
      (effect.kind === "open" ||
        effect.kind === "keep" ||
        effect.kind === "poll" ||
        effect.kind === "wave" ||
        (effect.kind === "send" && requestKind(effect.request) !== "totals"));
    runs((taken) => {
      for (const { event, after } of taken) {
        if (event.stop) {
          expect(startsWork(after.effect)).toBe(false);
        }
      }
      if (resultOf(taken).outcome === "stopped") {
        expect(taken.some(({ event }) => event.stop)).toBe(true);
      }
    }, 8);
  });

  it("shows a refusal even when Stop was pressed, and locks Try again exactly when Kroger refused", () => {
    runs((taken) => {
      const refusals = working(taken).filter(({ effect, event }) => isRefusalStep(effect, event));
      for (const { after } of refusals) {
        expect(after.effect).toMatchObject({ kind: "decide", result: { outcome: "blocked" } });
      }
      const last = refusals.at(-1);
      const waits = last === undefined ? [] : refusalWaits(last.event);
      const wait = waits.length === 0 ? 30 * 60 * 1000 : Math.max(...waits);
      const { outcome, retryAt, endedAt } = resultOf(taken);
      expect(retryAt).toBe(outcome === "blocked" && last !== undefined ? endedAt + wait : null);
    }, 4);
  });

  it("pauses 100 ms before each sign-in poll and nowhere else", () => {
    runs((taken) => {
      for (const { effect } of taken) {
        expect("pause" in effect).toBe(effect.kind === "poll");
        expect(pauseOf(effect)).toBe(effect.kind === "poll" ? 100 : 0);
      }
    });
  });

  it("asks Kroger once for the store, once per page, once per eligible coupon in Kroger's order in waves of up to 12, and once for totals", () => {
    runs((taken) => {
      const waves = taken.flatMap(({ effect }) =>
        effect.kind === "wave" ? [effect.requests.length] : [],
      );
      expect(waves.slice(0, -1).every((size) => size === 12)).toBe(true);
      expect(waves.every((size) => size > 0 && size <= 12)).toBe(true);
      const sent = sends(taken);
      const kinds = sent.map(({ request }) => requestKind(request));
      expect(kinds.join(" ")).toMatch(/^(context( list)*( clip)*( totals)?)?$/);
      const listPages = pagesRead(taken).map((page) => page.coupons);
      const coupons = listPages.flat();
      const clipped = sent.flatMap(({ request }) => {
        const body: unknown = request.body === null ? null : JSON.parse(request.body);
        return body === null ? [] : [at(body, "couponId")];
      });
      const eligible = selectCoupons(coupons).eligible.map(({ id }) => id);
      expect(eligible.slice(0, clipped.length)).toEqual(clipped);
      if (resultOf(taken).outcome === "done") {
        expect(clipped).toEqual(eligible);
      }
      const offsets = sent.flatMap(({ request }) =>
        requestKind(request) === "list"
          ? [Number(new URL(request.path, KROGER).searchParams.get("page.offset"))]
          : [],
      );
      expect(offsets).toEqual(offsets.map((_, index) => listPages.slice(0, index).flat().length));
    });
  });

  it("reports Kroger's own figures, never its own tally, as of the answer that ended the run", () => {
    runs((taken) => {
      const result = resultOf(taken);
      const figures = krogerFigures(taken);
      expect(result.clipped).toBe(figures.clipped);
      expect({ total: result.total, boostSkipped: result.boostSkipped }).toEqual(
        listFigures(taken),
      );
      const ending = taken.find(({ after }) => after.effect?.kind === "decide");
      expect(result.endedAt).toBe(ending?.event.now);
      expect(result.done).toBeLessThanOrEqual(result.total);
      if (result.outcome === "done" || result.outcome === "nothingToClip") {
        expect(result.cardTotal).toBe(figures.cardTotal);
      }
    });
  });

  it("writes progress before the first wave and once after every wave, counting what each wave answered", () => {
    runs((taken) => {
      const writes = taken.flatMap(({ effect }) =>
        effect.kind === "progress" ? [effect.progress] : [],
      );
      const waves = taken.flatMap(({ effect }) =>
        effect.kind === "wave" ? [effect.requests.length] : [],
      );
      writes.forEach((progress, index) => {
        expect(progress.done).toBe(waves.slice(0, index).reduce((sum, size) => sum + size, 0));
        expect(progress.total).toBe(writes[0]?.total);
      });
      for (const { effect, after } of taken) {
        if (isWave(effect)) {
          expect(["progress", "decide"]).toContain(after.effect?.kind);
        }
      }
    });
  });

  it("writes only progress and results that read back unchanged from storage", () => {
    runs((taken) => {
      for (const { effect } of taken) {
        const progress = effect.kind === "progress" ? effect.progress : null;
        const outcome = effect.kind === "decide" ? effect.result : null;
        const stored = {
          schema: 1,
          run: { mark: MARK, startedAt: 0, stop: false, outcome, progress },
          last: outcome,
          sweep: [],
        };
        expect(parseState(viaStorage(stored))).toEqual(stored);
      }
    });
  });

  it("clips a list of 9,999 coupons and ends outdated, before clipping, on one more", () => {
    const decided = (effects: Effect[]) => effects.find((effect) => effect.kind === "decide");
    const most = smoothRun(eligibleCoupons(9999));
    expect(most.filter(({ kind }) => kind === "wave")).toHaveLength(834);
    expect(decided(most)).toMatchObject({ result: { outcome: "done", clipped: 9999 } });
    const tooMany = smoothRun(eligibleCoupons(10_000));
    expect(tooMany.some(({ kind }) => kind === "wave")).toBe(false);
    expect(decided(tooMany)).toMatchObject({ result: { outcome: "outdated" } });
  });

  it("ends failing after three refused clips in a row, wherever the waves split them", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 21 }), (first) => {
        const refused = new Set([first, first + 1, first + 2].map((index) => String(500 + index)));
        const effects = smoothRun(eligibleCoupons(24), undefined, (id) =>
          refused.has(id) ? clipReply("missingLaf") : clipReply("success"),
        );
        const answered = Math.min(24, Math.ceil((first + 3) / 12) * 12);
        expect(effects.find((effect) => effect.kind === "decide")).toMatchObject({
          result: { outcome: "failing", done: answered, clipped: answered - 3 },
        });
      }),
    );
  });

  it("ends blocked, locked for as long as Kroger asked, when the totals request is refused", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 30 }),
        fc.constantFrom(json(403, {}), json(429, {}, "120"), html(200), html(403)),
        (count, refusal) => {
          const decided = smoothRun(eligibleCoupons(count), refusal).find(
            (effect) => effect.kind === "decide",
          );
          expect(decided).toMatchObject({
            result: {
              outcome: "blocked",
              retryAt: NOW + (refusal.retryAfter === null ? 30 * 60 * 1000 : 120_000),
            },
          });
        },
      ),
    );
  });

  it("follows each sign-in poll with the step the sign-in rules name", () => {
    const following = {
      ready: ["send", "decide"],
      unreadable: ["access"],
      signinLoaded: ["probe"],
      refused: ["decide"],
      waiting: ["poll", "decide"],
    };
    runs((taken) => {
      for (const { effect, event, after } of taken) {
        if (effect.kind === "poll" && event.answer.kind === "tab" && event.answer.online) {
          const where = place(event.answer.url, event.answer.complete, MARK);
          expect(following[where]).toContain(after.effect?.kind);
        }
      }
    });
  });
});
