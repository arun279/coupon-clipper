import { readFileSync } from "node:fs";
import { type DefaultTreeAdapterTypes, parse as parseHtml } from "parse5";
import { describe, expect, it } from "vitest";
import { at } from "../src/shape.ts";
import {
  OUTCOMES,
  type Outcome,
  type Progress,
  type Result,
  type Run,
  type Stored,
} from "../src/state.ts";
import {
  type LiveChecks,
  type PopupView,
  UPDATE_BASE_URL,
  type ViewSlots,
  type ViewStateName,
  view,
} from "../src/view.ts";
import { toMark } from "./brands.ts";

const MARK = toMark("cc-11111111-1111-4111-8111-111111111111");
const NOW = Date.parse("2026-12-08T15:00:00Z");

const baseLive = (overrides: Partial<LiveChecks> = {}): LiveChecks => ({
  online: true,
  hasAccess: true,
  noAnswer: false,
  joined: false,
  now: NOW,
  version: "1.0.0",
  ...overrides,
});

const baseStored = (overrides: Partial<Stored> = {}): Stored => ({
  schema: 1,
  run: null,
  last: null,
  sweep: [],
  resweep: [],
  ...overrides,
});

const makeRun = (overrides: Partial<Run> = {}): Run => ({
  mark: MARK,
  startedAt: NOW - 10_000,
  clipAt: NOW - 5_000,
  stop: false,
  outcome: null,
  progress: null,
  ...overrides,
});

const makeProgress = (overrides: Partial<Progress> = {}): Progress => ({
  total: 100,
  done: 25,
  clipped: 20,
  cardTotal: 123.45,
  boostSkipped: 3,
  ...overrides,
});

interface ResultOverrides {
  readonly outcome?: Outcome;
  readonly endedAt?: number;
  readonly total?: number;
  readonly done?: number;
  readonly clipped?: number;
  readonly cardTotal?: number | null;
  readonly boostSkipped?: number;
  readonly retryAt?: number | null;
  readonly seen?: boolean;
}

const makeResult = (overrides: ResultOverrides = {}): Result => {
  const outcome = overrides.outcome ?? "done";
  const base = {
    endedAt: overrides.endedAt ?? NOW - 1_000,
    total: overrides.total ?? 100,
    done: overrides.done ?? 100,
    clipped: overrides.clipped ?? 95,
    cardTotal: overrides.cardTotal === undefined ? 318.45 : overrides.cardTotal,
    boostSkipped: overrides.boostSkipped ?? 4,
    seen: overrides.seen ?? false,
  };
  if (outcome === "blocked") {
    return {
      ...base,
      outcome,
      retryAt: overrides.retryAt === undefined ? null : overrides.retryAt,
    };
  }
  return { ...base, outcome, retryAt: null };
};

interface TemplateInfo {
  readonly content: DefaultTreeAdapterTypes.DocumentFragment;
  readonly slots: Set<string>;
  readonly ifs: Set<string>;
  readonly unlessKeys: Set<string>;
  readonly disabledIfs: Set<string>;
  readonly hrefKeys: Set<string>;
  readonly texts: string[];
}

const KNOWN_SLOT_KEYS: ReadonlySet<string> = new Set<keyof ViewSlots>([
  "n",
  "t",
  "left",
  "eta",
  "nCoupons",
  "clippedLabel",
  "cardTotal",
  "dollars",
  "cents",
  "boostCoupons",
  "when",
  "retryAt",
  "again",
  "version",
  "updateUrl",
  "cause",
  "fix",
  "announce",
]);

const recordAttr = (name: string, value: string, info: TemplateInfo) => {
  if (name === "data-slot") {
    info.slots.add(value);
  } else if (name === "data-if") {
    info.ifs.add(value);
  } else if (name === "data-unless") {
    info.unlessKeys.add(value);
  } else if (name === "data-disabled-if") {
    info.disabledIfs.add(value);
  } else if (name === "data-href") {
    info.hrefKeys.add(value);
  }
};

const walkTemplate = (node: DefaultTreeAdapterTypes.Node, info: TemplateInfo) => {
  if ("attrs" in node) {
    for (const attr of node.attrs) {
      recordAttr(attr.name, attr.value, info);
    }
  }
  if (node.nodeName === "#text" && "value" in node && node.value.trim() !== "") {
    info.texts.push(node.value.trim());
  }
  if ("childNodes" in node) {
    for (const child of node.childNodes) {
      walkTemplate(child, info);
    }
  }
};

const collectTemplates = (): Map<string, TemplateInfo> => {
  const doc = parseHtml(readFileSync("static/popup.html", "utf8"));
  const templates = new Map<string, TemplateInfo>();

  const findTemplates = (node: DefaultTreeAdapterTypes.Node) => {
    if (node.nodeName === "template" && "attrs" in node && "content" in node) {
      const id = node.attrs.find((a) => a.name === "id")?.value;
      if (id?.startsWith("state-") === true) {
        const info: TemplateInfo = {
          content: node.content,
          slots: new Set(),
          ifs: new Set(),
          unlessKeys: new Set(),
          disabledIfs: new Set(),
          hrefKeys: new Set(),
          texts: [],
        };
        walkTemplate(node.content, info);
        templates.set(id.slice("state-".length), info);
      }
    }
    if ("childNodes" in node) {
      for (const child of node.childNodes) {
        findTemplates(child);
      }
    }
  };

  findTemplates(doc);
  return templates;
};

const FORBIDDEN_COPY =
  /[\u2013\u2014]|\b(?:API|engine|sheet|popup|storage|worker|manifest|build)\b/i;

const assertTemplatesClean = (templates: Map<string, TemplateInfo>) => {
  expect(templates.size).toBe(16);
  for (const [name, info] of templates) {
    const keys = [
      ...info.slots,
      ...info.ifs,
      ...info.unlessKeys,
      ...info.disabledIfs,
      ...info.hrefKeys,
    ];
    for (const key of keys) {
      expect(KNOWN_SLOT_KEYS.has(key), `unknown slot ${key} in ${name}`).toBe(true);
    }
    for (const text of info.texts) {
      expect(text, `copy rubric failed in static/popup.html (${name}): ${text}`).not.toMatch(
        FORBIDDEN_COPY,
      );
    }
  }
};

const attrOf = (node: DefaultTreeAdapterTypes.Node, name: string): string | undefined =>
  "attrs" in node ? node.attrs.find((attr) => attr.name === name)?.value : undefined;

const assertVisibleBindings = (node: DefaultTreeAdapterTypes.Node, shown: PopupView) => {
  const ifKey = attrOf(node, "data-if");
  if (ifKey !== undefined && typeof at(shown.slots, ifKey) !== "string") {
    return;
  }
  const unlessKey = attrOf(node, "data-unless");
  if (unlessKey !== undefined && typeof at(shown.slots, unlessKey) === "string") {
    return;
  }
  const slotKey = attrOf(node, "data-slot");
  if (slotKey !== undefined) {
    const value = at(shown.slots, slotKey);
    expect(
      typeof value === "string" && value.length > 0,
      `empty visible slot "${slotKey}" in state-${shown.state}`,
    ).toBe(true);
  }
  const hrefKey = attrOf(node, "data-href");
  if (hrefKey !== undefined) {
    const value = at(shown.slots, hrefKey);
    expect(
      typeof value === "string" && value.startsWith("https://"),
      `invalid visible href "${hrefKey}" in state-${shown.state}`,
    ).toBe(true);
  }
  if ("childNodes" in node) {
    for (const child of node.childNodes) {
      assertVisibleBindings(child, shown);
    }
  }
};

const assertViewClean = (
  stored: Stored,
  live: LiveChecks,
  templates: Map<string, TemplateInfo>,
): ViewStateName => {
  const shown = view(stored, live);
  const template = templates.get(shown.state);
  expect(template, `missing template for ${shown.state}`).toBeDefined();
  if (template !== undefined) {
    assertVisibleBindings(template.content, shown);
  }
  if (shown.slots.updateUrl !== undefined) {
    expect(shown.slots.updateUrl).toBe(`${UPDATE_BASE_URL}?have=1.0.0#update`);
  }
  for (const value of Object.values(shown.slots)) {
    if (typeof value === "string") {
      expect(value, `copy rubric failed in ${shown.state}: ${value}`).not.toMatch(FORBIDDEN_COPY);
    }
  }
  return shown.state;
};

describe("view() model, template matrix, ETA pace, and copy rubric", () => {
  it("maps every parsed state and live flag combination to a valid popup.html template and respects the copy rubric", () => {
    const templates = collectTemplates();
    assertTemplatesClean(templates);

    const states: Stored[] = [
      baseStored(),
      baseStored({ run: makeRun({ progress: null }) }),
      baseStored({ run: makeRun({ progress: makeProgress({ total: 0, done: 0, clipped: 0 }) }) }),
      baseStored({
        run: makeRun({ progress: makeProgress({ total: 100, done: 25, clipped: 20 }) }),
      }),
      baseStored({ run: makeRun({ stop: true, progress: null }) }),
      baseStored({ run: makeRun({ stop: true, progress: makeProgress({ clipped: 0 }) }) }),
      baseStored({ run: makeRun({ stop: true, progress: makeProgress({ clipped: 12 }) }) }),
      ...OUTCOMES.flatMap((outcome) => [
        baseStored({
          last: makeResult({
            outcome,
            clipped: 0,
            done: 0,
            total: 50,
            cardTotal: null,
            boostSkipped: 0,
            retryAt: outcome === "blocked" ? NOW - 1_000 : null,
          }),
        }),
        baseStored({
          last: makeResult({
            outcome,
            clipped: 1,
            done: 1,
            total: 1,
            cardTotal: 12.5,
            boostSkipped: 1,
            retryAt: outcome === "blocked" ? NOW + 600_000 : null,
          }),
        }),
        baseStored({
          last: makeResult({
            outcome,
            clipped: 47,
            done: 50,
            total: 100,
            cardTotal: 318.45,
            boostSkipped: 14,
            retryAt: outcome === "blocked" ? NOW + 86_400_000 : null,
          }),
        }),
      ]),
    ];

    const liveCombos: LiveChecks[] = [
      baseLive(),
      baseLive({ online: false }),
      baseLive({ hasAccess: false }),
      baseLive({ noAnswer: true }),
      baseLive({ joined: true }),
      baseLive({ starting: true }),
      baseLive({ stopping: true }),
    ];

    const seenStates = new Set<ViewStateName>();
    for (const stored of states) {
      for (const live of liveCombos) {
        seenStates.add(assertViewClean(stored, live, templates));
      }
    }

    expect(seenStates.size).toBe(16);
  });

  it("computes ETA from clipAt clip pace rather than startedAt wall time", () => {
    const run = makeRun({
      startedAt: NOW - 600_000,
      clipAt: NOW - 2_000,
      progress: makeProgress({ total: 100, done: 50, clipped: 50 }),
    });
    const almost = view(baseStored({ run }), baseLive());
    expect(almost.state).toBe("running");
    expect(almost.slots.eta).toBe("Almost done");
    expect(almost.slots.announce).toBe("Clipping 100 coupons.");

    const fiveSeconds = view(
      baseStored({
        run: makeRun({
          clipAt: NOW - 5_000,
          progress: makeProgress({ total: 100, done: 50, clipped: 50 }),
        }),
      }),
      baseLive(),
    );
    expect(fiveSeconds.slots.eta).toBe("About 5 seconds left");

    const fiftyNine = view(
      baseStored({
        run: makeRun({
          clipAt: NOW - 59_000,
          progress: makeProgress({ total: 100, done: 50, clipped: 50 }),
        }),
      }),
      baseLive(),
    );
    expect(fiftyNine.slots.eta).toBe("About 59 seconds left");

    const sixty = view(
      baseStored({
        run: makeRun({
          clipAt: NOW - 60_000,
          progress: makeProgress({ total: 100, done: 50, clipped: 50 }),
        }),
      }),
      baseLive(),
    );
    expect(sixty.slots.eta).toBe("About 1 minute left");

    const seconds = view(
      baseStored({
        run: makeRun({
          clipAt: NOW - 10_000,
          progress: makeProgress({ total: 100, done: 50, clipped: 50 }),
        }),
      }),
      baseLive(),
    );
    expect(seconds.slots.eta).toBe("About 10 seconds left");

    const oneMinute = view(
      baseStored({
        run: makeRun({
          clipAt: NOW - 70_000,
          progress: makeProgress({ total: 100, done: 50, clipped: 50 }),
        }),
      }),
      baseLive(),
    );
    expect(oneMinute.slots.eta).toBe("About 1 minute left");

    const manyMinutes = view(
      baseStored({
        run: makeRun({
          clipAt: NOW - 180_000,
          progress: makeProgress({ total: 100, done: 50, clipped: 50 }),
        }),
      }),
      baseLive(),
    );
    expect(manyMinutes.slots.eta).toBe("About 3 minutes left");

    const noEtaCases: Run[] = [
      makeRun({ clipAt: null, progress: makeProgress({ total: 100, done: 50 }) }),
      makeRun({ clipAt: NOW, progress: makeProgress({ total: 100, done: 50 }) }),
      makeRun({ clipAt: NOW - 5_000, progress: makeProgress({ total: 100, done: 0 }) }),
      makeRun({ clipAt: NOW - 5_000, progress: makeProgress({ total: 100, done: 100 }) }),
    ];
    for (const noEtaRun of noEtaCases) {
      const shown = view(baseStored({ run: noEtaRun }), baseLive());
      expect(shown.slots.eta).toBeUndefined();
      expect(shown.slots.announce).toBe("Clipping 100 coupons.");
    }
  });

  it("formats today, yesterday, tomorrow, and calendar date timestamps cleanly", () => {
    const today = view(
      baseStored({ last: makeResult({ outcome: "done", endedAt: NOW - 60_000 }) }),
      baseLive(),
    );
    expect(today.slots.when).toMatch(/^today at \d{1,2}:\d{2}\s?[AP]M$/);
    expect(today.slots.cardTotal).toBe("$318.45");
    expect(today.slots.dollars).toBe("318");
    expect(today.slots.cents).toBe("45");
    expect(today.slots.boostCoupons).toBe("4 coupons");

    const yesterday = view(
      baseStored({ last: makeResult({ outcome: "done", endedAt: NOW - 86_400_000 }) }),
      baseLive(),
    );
    expect(yesterday.slots.when).toMatch(/^yesterday at \d{1,2}:\d{2}\s?[AP]M$/);

    const tomorrow = view(
      baseStored({
        last: makeResult({ outcome: "blocked", retryAt: NOW + 86_400_000 }),
      }),
      baseLive(),
    );
    expect(tomorrow.slots.retryAt).toMatch(/^tomorrow at \d{1,2}:\d{2}\s?[AP]M$/);

    const older = view(
      baseStored({
        last: makeResult({
          outcome: "nothingToClip",
          endedAt: Date.parse("2026-01-15T15:00:00Z"),
          cardTotal: null,
          boostSkipped: 1,
        }),
      }),
      baseLive(),
    );
    expect(older.state).toBe("nothing-new");
    expect(older.slots.when).toMatch(/^Jan 15 at \d{1,2}:\d{2}\s?[AP]M$/);
    expect(older.slots.cardTotal).toBeUndefined();
    expect(older.slots.boostCoupons).toBe("1 coupon");
    expect(older.slots.announce).toBe("Nothing new to clip.");

    const leapPairs: ReadonlyArray<readonly [string, string, RegExp]> = [
      ["2024-02-28T15:00:00Z", "2024-02-29T15:00:00Z", /^yesterday at /],
      ["2024-02-29T15:00:00Z", "2024-03-01T15:00:00Z", /^yesterday at /],
      ["2025-02-28T15:00:00Z", "2025-03-01T15:00:00Z", /^yesterday at /],
      ["2025-12-31T15:00:00Z", "2026-01-01T15:00:00Z", /^yesterday at /],
      ["2026-01-01T15:00:00Z", "2026-01-02T15:00:00Z", /^yesterday at /],
      ["2024-01-31T15:00:00Z", "2024-02-01T15:00:00Z", /^yesterday at /],
      ["2024-03-31T15:00:00Z", "2024-04-01T15:00:00Z", /^yesterday at /],
      ["2024-04-30T15:00:00Z", "2024-05-01T15:00:00Z", /^yesterday at /],
      ["2000-02-28T15:00:00Z", "2000-02-29T15:00:00Z", /^yesterday at /],
      ["2000-02-29T15:00:00Z", "2000-03-01T15:00:00Z", /^yesterday at /],
      ["1900-02-28T15:00:00Z", "1900-03-01T15:00:00Z", /^yesterday at /],
      ["2100-02-28T15:00:00Z", "2100-03-01T15:00:00Z", /^yesterday at /],
      ["2024-02-27T15:00:00Z", "2024-03-01T15:00:00Z", /^Feb 27 at /],
    ];
    for (const [endedIso, nowIso, pattern] of leapPairs) {
      const shown = view(
        baseStored({ last: makeResult({ outcome: "done", endedAt: Date.parse(endedIso) }) }),
        baseLive({ now: Date.parse(nowIso) }),
      );
      expect(shown.slots.when).toMatch(pattern);
    }
  });

  it("renders exact slots for done, card-full, stopped, refused, needs-update, error, and noAnswer", () => {
    expect(UPDATE_BASE_URL).toBe("https://coupon-clipper.arunkris.workers.dev/");

    expect(view(baseStored(), baseLive())).toEqual({
      state: "ready",
      slots: { announce: "" },
      progress: null,
    });
    expect(view(baseStored(), baseLive({ starting: true }))).toEqual({
      state: "checking",
      slots: { announce: "Checking your coupons." },
      progress: null,
    });
    expect(view(baseStored(), baseLive({ online: false }))).toEqual({
      state: "offline",
      slots: { announce: "You're offline." },
      progress: null,
    });
    expect(view(baseStored(), baseLive({ hasAccess: false }))).toEqual({
      state: "needs-access",
      slots: { announce: "Allow Coupon Clipper on kroger.com." },
      progress: null,
    });
    expect(view(baseStored({ run: makeRun({ progress: null }) }), baseLive())).toEqual({
      state: "checking",
      slots: { announce: "Checking your coupons." },
      progress: null,
    });
    expect(
      view(
        baseStored({ run: makeRun({ progress: makeProgress({ total: 0, clipped: 0 }) }) }),
        baseLive(),
      ),
    ).toEqual({
      state: "checking",
      slots: { announce: "Checking your coupons." },
      progress: null,
    });
    for (const progress of [null, makeProgress({ clipped: 0 })]) {
      expect(view(baseStored({ run: makeRun({ stop: true, progress }) }), baseLive())).toEqual({
        state: "stopping",
        slots: { announce: "Stopping. No coupons have been clipped yet." },
        progress: null,
      });
    }
    expect(
      view(
        baseStored({
          run: makeRun({ stop: true, progress: makeProgress({ clipped: 1, total: 10 }) }),
        }),
        baseLive(),
      ),
    ).toEqual({
      state: "stopping",
      slots: {
        n: "1",
        t: "10",
        announce: "Stopping. Finishing coupons already in progress.",
      },
      progress: { value: 1, max: 10 },
    });

    const oneDone = view(
      baseStored({
        last: makeResult({ outcome: "done", clipped: 1, cardTotal: null, boostSkipped: 0 }),
      }),
      baseLive(),
    );
    expect(oneDone.slots.n).toBe("1");
    expect(oneDone.slots.clippedLabel).toBe("coupon clipped");
    expect(oneDone.slots.boostCoupons).toBeUndefined();
    expect(oneDone.slots.announce).toBe("Done. 1 coupon clipped.");

    const bigDone = view(
      baseStored({
        last: makeResult({ outcome: "done", clipped: 2, cardTotal: 1318.45, boostSkipped: 0 }),
      }),
      baseLive(),
    );
    expect(bigDone.slots.clippedLabel).toBe("coupons clipped");
    expect(bigDone.slots.cardTotal).toBe("$1,318.45");
    expect(bigDone.slots.dollars).toBe("1,318");
    expect(bigDone.slots.cents).toBe("45");
    expect(bigDone.slots.announce).toBe(
      "Done. 2 coupons clipped. Kroger's total for every coupon on your card, old and new, is $1,318.45.",
    );

    const noAnswer = view(
      baseStored({ last: makeResult({ outcome: "done" }) }),
      baseLive({ noAnswer: true }),
    );
    expect(noAnswer.state).toBe("error");
    expect(noAnswer.slots.cause).toBe("Coupon Clipper didn't respond");
    expect(noAnswer.slots.fix).toBe("Close this and try again.");
    expect(noAnswer.slots.announce).toBe(
      "Coupon Clipper didn't respond. Close this and try again.",
    );
    expect(noAnswer.slots.again).toBeUndefined();
    expect(noAnswer.slots.n).toBeUndefined();

    const already = view(
      baseStored({ run: makeRun({ progress: makeProgress({ clipped: 47, total: 212 }) }) }),
      baseLive({ joined: true }),
    );
    expect(already.state).toBe("already");
    expect(already.slots.n).toBe("47");
    expect(already.slots.t).toBe("212");
    expect(already.progress).toEqual({ value: 47, max: 212 });
    expect(already.slots.announce).toBe("Already clipping.");

    const alreadyChecking = view(
      baseStored({ run: makeRun({ progress: null }) }),
      baseLive({ joined: true }),
    );
    expect(alreadyChecking.state).toBe("checking");
    expect(alreadyChecking.slots.announce).toBe("Checking your coupons.");
    expect(alreadyChecking.progress).toBeNull();

    const stoppedZero = view(
      baseStored({ last: makeResult({ outcome: "stopped", clipped: 0, done: 0, total: 10 }) }),
      baseLive(),
    );
    expect(stoppedZero.state).toBe("stopped");
    expect(stoppedZero.slots.n).toBeUndefined();
    expect(stoppedZero.slots.left).toBe("10");
    expect(stoppedZero.slots.again).toBe("Clip all coupons");
    expect(stoppedZero.slots.announce).toBe("Stopped before any coupons were clipped.");

    const stoppedPartial = view(
      baseStored({ last: makeResult({ outcome: "stopped", clipped: 3, done: 4, total: 10 }) }),
      baseLive(),
    );
    expect(stoppedPartial.slots.nCoupons).toBe("3 coupons");
    expect(stoppedPartial.slots.left).toBe("6");
    expect(stoppedPartial.slots.again).toBe("Clip the rest");
    expect(stoppedPartial.slots.announce).toBe("Stopped. 3 of 10 clipped.");

    const cardFullZero = view(
      baseStored({
        last: makeResult({ outcome: "cardFull", clipped: 0, done: 0, total: 10 }),
      }),
      baseLive(),
    );
    expect(cardFullZero.state).toBe("card-full");
    expect(cardFullZero.slots.n).toBeUndefined();
    expect(cardFullZero.slots.left).toBe("10");
    expect(cardFullZero.slots.again).toBe("Clip all coupons");
    expect(cardFullZero.slots.announce).toBe("Your card is full. 0 of 10 clipped.");

    const signedOut = view(
      baseStored({ last: makeResult({ outcome: "needsSignIn", clipped: 2, total: 10 }) }),
      baseLive(),
    );
    expect(signedOut.state).toBe("signed-out");
    expect(signedOut.slots.nCoupons).toBe("2 coupons");
    expect(signedOut.slots.again).toBe("Clip the rest");
    expect(signedOut.slots.announce).toBe("Sign in to Kroger.");

    const tabClosed = view(
      baseStored({ last: makeResult({ outcome: "tabClosed", clipped: 0, total: 10 }) }),
      baseLive(),
    );
    expect(tabClosed.state).toBe("tab-closed");
    expect(tabClosed.slots.n).toBeUndefined();
    expect(tabClosed.slots.again).toBe("Clip all coupons");
    expect(tabClosed.slots.announce).toBe("The Kroger tab was closed.");

    const refusedExactNow = view(
      baseStored({
        last: makeResult({ outcome: "blocked", retryAt: NOW, clipped: 3, total: 10 }),
      }),
      baseLive(),
    );
    expect(refusedExactNow.state).toBe("refused");
    expect(refusedExactNow.slots.retryAt).toBeUndefined();
    expect(refusedExactNow.slots.nCoupons).toBe("3 coupons");
    expect(refusedExactNow.slots.announce).toBe("Kroger paused clipping. You can try again now.");

    const refusedFuture = view(
      baseStored({
        last: makeResult({ outcome: "blocked", retryAt: NOW + 60_000, clipped: 0, total: 10 }),
      }),
      baseLive(),
    );
    expect(refusedFuture.slots.retryAt).toMatch(/^today at /);
    expect(refusedFuture.slots.announce).toMatch(
      /^Kroger paused clipping\. You can try again today at /,
    );

    const outdated = view(
      baseStored({ last: makeResult({ outcome: "outdated", clipped: 1, total: 0 }) }),
      baseLive({ version: "2.3.4" }),
    );
    expect(outdated.state).toBe("needs-update");
    expect(outdated.slots.version).toBe("2.3.4");
    expect(outdated.slots.nCoupons).toBe("1 coupon");
    expect(outdated.progress).toBeNull();
    expect(outdated.slots.updateUrl).toBe(`${UPDATE_BASE_URL}?have=2.3.4#update`);
    expect(outdated.slots.announce).toBe("Coupon Clipper needs an update.");

    const interrupted = view(
      baseStored({ last: makeResult({ outcome: "interrupted", clipped: 5, total: 20 }) }),
      baseLive(),
    );
    expect(interrupted.slots.again).toBe("Clip the rest");
    expect(interrupted.slots.cause).toBe("Clipping stopped before it finished");
    expect(interrupted.slots.fix).toBe("Start it again and it picks up where it left off.");
    expect(interrupted.slots.announce).toBe(
      "Clipping stopped before it finished. Start it again and it picks up where it left off.",
    );

    const failing = view(
      baseStored({ last: makeResult({ outcome: "failing", clipped: 0, total: 20 }) }),
      baseLive(),
    );
    expect(failing.slots.again).toBe("Try again");
    expect(failing.slots.cause).toBe("Kroger's site is having trouble");
    expect(failing.slots.fix).toBe("Clipping stopped. Try again in a few minutes.");
    expect(failing.slots.announce).toBe(
      "Kroger's site is having trouble. Clipping stopped. Try again in a few minutes.",
    );

    const noContext = view(
      baseStored({ last: makeResult({ outcome: "noContext", clipped: 0, total: 0 }) }),
      baseLive(),
    );
    expect(noContext.slots.again).toBe("Try again");
    expect(noContext.slots.cause).toBe("Kroger didn't load your store");
    expect(noContext.slots.fix).toBe("Try again in a few minutes.");
    expect(noContext.slots.announce).toBe(
      "Kroger didn't load your store. Try again in a few minutes.",
    );
  });
});
