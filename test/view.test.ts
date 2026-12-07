import { readFileSync } from "node:fs";
import fc from "fast-check";
import { type DefaultTreeAdapterTypes, parse } from "parse5";
import { describe, expect, it } from "vitest";
import type { Stored } from "../src/state.ts";
import { type Live, type Slots, VIEWS, type ViewName, view } from "../src/view.ts";
import { progressArb, resultArb, runArb, storedArb } from "./states.ts";

type Node = DefaultTreeAdapterTypes.ChildNode | DefaultTreeAdapterTypes.ParentNode;

interface Guard {
  name: string;
  present: boolean;
}

interface Use {
  slot: string;
  guards: Guard[];
}

const attribute = (node: Node, name: string) =>
  "attrs" in node ? node.attrs.find((attr) => attr.name === name)?.value : undefined;

const childrenOf = (node: Node): Node[] => {
  const own = "childNodes" in node ? node.childNodes : [];
  return "content" in node ? [...own, ...node.content.childNodes] : own;
};

const usesIn = (node: Node, guards: Guard[]): Use[] => {
  const shown = attribute(node, "data-if");
  const hidden = attribute(node, "data-unless");
  const inner = [
    ...guards,
    ...(shown === undefined ? [] : [{ name: shown, present: true }]),
    ...(hidden === undefined ? [] : [{ name: hidden, present: false }]),
  ];
  const own = ["data-slot", "data-href"].flatMap((name) => {
    const slot = attribute(node, name);
    return slot === undefined ? [] : [{ slot, guards: inner }];
  });
  return [...own, ...childrenOf(node).flatMap((child) => usesIn(child, inner))];
};

const find = (node: Node, tag: string): Node | undefined =>
  "tagName" in node && node.tagName === tag
    ? node
    : childrenOf(node)
        .map((child) => find(child, tag))
        .find((found) => found !== undefined);

const templates = new Map<string, Use[]>();
const headings = new Map<string, Node | undefined>();
const collect = (node: Node) => {
  const id = attribute(node, "id");
  if ("tagName" in node && node.tagName === "template" && id?.startsWith("state-") === true) {
    templates.set(id.slice("state-".length), usesIn(node, []));
    headings.set(id.slice("state-".length), find(node, "h1"));
  }
  childrenOf(node).forEach(collect);
};

const textOf = (node: Node, slots: Slots): string => {
  const slot = attribute(node, "data-slot");
  if (slot !== undefined) {
    return slots[slot] ?? "";
  }
  return "value" in node
    ? node.value
    : childrenOf(node)
        .map((child) => textOf(child, slots))
        .join("");
};
collect(parse(readFileSync("static/popup.html", "utf8")));

const has = (slots: Slots, name: string) => (slots[name] ?? "") !== "";

const missing = (name: ViewName, slots: Slots) =>
  (templates.get(name) ?? [])
    .filter(({ guards }) => guards.every((guard) => has(slots, guard.name) === guard.present))
    .filter(({ slot }) => !has(slots, slot))
    .map(({ slot }) => slot);

const NOW = 1_765_000_000_000;

const liveArb: fc.Arbitrary<Live> = fc.record({
  silent: fc.boolean(),
  online: fc.boolean(),
  access: fc.boolean(),
  joined: fc.boolean(),
  pressing: fc.boolean(),
  now: fc.integer({ min: 0, max: 4_102_444_800_000 }),
  version: fc.constantFrom("1.0.0", "2.13.7"),
});

const calm = (live: Partial<Live> = {}): Live => ({
  silent: false,
  online: true,
  access: true,
  joined: false,
  pressing: false,
  now: NOW,
  version: "1.0.0",
  ...live,
});

const state = (part: Partial<Stored>): Stored => ({
  schema: 1,
  run: null,
  last: null,
  sweep: [],
  ...part,
});

const expectedName = (stored: Stored, live: Live): ViewName => {
  const { run, last } = stored;
  const rules: [boolean, ViewName][] = [
    [live.silent, "error"],
    [run?.stop === true, "stopping"],
    [run !== null && run.progress !== null, live.joined ? "already" : "running"],
    [run !== null || live.pressing, "checking"],
    [!live.online, "offline"],
    [!live.access, "needs-access"],
    [last === null, "ready"],
  ];
  return rules.find(([applies]) => applies)?.[1] ?? byOutcome[last?.outcome ?? "done"];
};

const shownArb = fc.oneof(
  fc.tuple(storedArb, liveArb),
  resultArb.map((last) => [state({ last }), calm()] as const),
);

const byOutcome = {
  done: "done",
  nothingToClip: "nothing-new",
  cardFull: "card-full",
  stopped: "stopped",
  needsSignIn: "signed-out",
  blocked: "refused",
  outdated: "needs-update",
  tabClosed: "tab-closed",
  interrupted: "error",
  failing: "error",
  noContext: "error",
} as const;

describe("view", () => {
  it("has a template for every view and a view for every template", () => {
    expect([...templates.keys()].sort()).toEqual([...VIEWS].sort());
  });

  it("picks the first row of the plan's table that matches, and fills every slot its template shows", () => {
    fc.assert(
      fc.property(storedArb, liveArb, (stored, live) => {
        const shown = view(stored, live);
        expect(shown.name).toBe(expectedName(stored, live));
        expect(missing(shown.name, shown.slots)).toEqual([]);
        expect(has(shown.slots, "announce")).toBe(true);
      }),
    );
  });

  it("shows Kroger's figures from the stored result", () => {
    fc.assert(
      fc.property(resultArb, (last) => {
        const { slots } = view(state({ last }), calm());
        const plain = (value: string | undefined) => value?.replaceAll(",", "");
        if (slots.n !== undefined) {
          expect(plain(slots.n)).toBe(String(last.clipped));
        }
        if (slots.t !== undefined) {
          expect(plain(slots.t)).toBe(String(last.total));
        }
        if (slots.left !== undefined) {
          expect(plain(slots.left)).toBe(String(last.total - last.done));
        }
        if (slots.cardTotal !== undefined && last.cardTotal !== null) {
          expect(plain(slots.cardTotal)).toBe(`$${last.cardTotal.toFixed(2)}`);
          expect(`$${plain(slots.dollars) ?? ""}.${slots.cents ?? ""}`).toBe(
            plain(slots.cardTotal),
          );
        }
      }),
    );
  });

  it("keeps the copy plain: no dashes, no double spaces, coupon counts agree, sentences end with a period", () => {
    fc.assert(
      fc.property(shownArb, ([stored, live]) => {
        const { slots } = view(stored, live);
        for (const text of Object.values(slots)) {
          expect(text).not.toMatch(/[‒-―]| {2}|^\s|\s$/);
          for (const [, figure, noun] of text.matchAll(/([\d,]+) (coupons?)\b/g)) {
            expect(noun).toBe(figure === "1" ? "coupon" : "coupons");
          }
        }
        expect(slots.announce).toMatch(/\.$/);
        if (slots.clippedLabel !== undefined) {
          expect(slots.clippedLabel.startsWith("coupon ")).toBe(slots.n === "1");
        }
      }),
    );
  });

  it("announces the heading the view shows first, apart from the running count and the done count", () => {
    fc.assert(
      fc.property(shownArb, ([stored, live]) => {
        const { name, slots } = view(stored, live);
        const heading = headings.get(name);
        expect(heading).toBeDefined();
        if (heading !== undefined && name !== "running" && name !== "done") {
          const text = textOf(heading, slots);
          expect(text).not.toBe("");
          expect(slots.announce?.startsWith(text)).toBe(true);
        }
      }),
    );
  });

  it("disables Try again and names the time only while Kroger's pause lasts, and never without one", () => {
    fc.assert(
      fc.property(
        resultArb,
        fc.option(fc.integer({ min: -86_400_000, max: 86_400_000 })),
        (result, offset) => {
          const retryAt = offset === null ? null : NOW + offset;
          const last = { ...result, outcome: "blocked" as const, retryAt };
          const { slots } = view(state({ last }), calm());
          expect(has(slots, "retryAt")).toBe(offset !== null && offset > 0);
        },
      ),
    );
  });

  it("estimates time left from the pace so far, within a rounding step, once a coupon is done", () => {
    const minutesIn = (eta: string) =>
      eta === "Less than a minute left"
        ? 0
        : eta === "About a minute left"
          ? 1
          : Number(/^About ([\d,]+) minutes left$/.exec(eta)?.[1]?.replaceAll(",", ""));
    fc.assert(
      fc.property(
        runArb,
        progressArb,
        fc.integer({ min: 50, max: 600_000 }),
        (run, progress, pace) => {
          const current = { ...run, stop: false, progress };
          const now = run.startedAt + progress.done * pace;
          const { slots } = view(state({ run: current }), calm({ now }));
          expect(has(slots, "eta")).toBe(progress.done > 0);
          if (progress.done > 0) {
            const truth = ((progress.total - progress.done) * pace) / 60_000;
            expect(Math.abs(minutesIn(slots.eta ?? "") - truth)).toBeLessThanOrEqual(0.5);
          }
        },
      ),
    );
  });

  it("mentions Boost coupons and Kroger's card total only when there are some", () => {
    fc.assert(
      fc.property(
        resultArb,
        fc.constantFrom("done" as const, "nothingToClip" as const),
        (result, outcome) => {
          const last = { ...result, outcome };
          const { slots } = view(state({ last }), calm());
          expect(has(slots, "boostCoupons")).toBe(last.boostSkipped > 0);
          expect(has(slots, "cardTotal")).toBe(last.cardTotal !== null);
          expect(slots.announce?.includes("Kroger's total")).toBe(last.cardTotal !== null);
        },
      ),
    );
  });

  it("shows clip figures after a stopped or failed run only when something was clipped, and offers the rest", () => {
    const resumable = ["stopped", "needsSignIn", "tabClosed", "interrupted"] as const;
    fc.assert(
      fc.property(resultArb, (result) => {
        const { slots, name } = view(state({ last: result }), calm());
        expect(name).toBe(byOutcome[result.outcome]);
        if (!["done", "card-full", "nothing-new"].includes(name)) {
          expect(has(slots, "n")).toBe(result.clipped > 0);
        }
        if (resumable.some((outcome) => outcome === result.outcome)) {
          expect(slots.again).toBe(result.clipped > 0 ? "Clip the rest" : "Clip all coupons");
        }
        if (result.outcome === "failing" || result.outcome === "noContext") {
          expect(slots.again).toBe("Try again");
        }
      }),
    );
  });

  it("names the day of a result relative to today", () => {
    const last = {
      outcome: "done" as const,
      total: 3,
      done: 3,
      clipped: 3,
      cardTotal: 12.5,
      boostSkipped: 0,
      retryAt: null,
      seen: false,
      endedAt: NOW,
    };
    const at = (endedAt: number) =>
      view(state({ last: { ...last, endedAt } }), calm()).slots.when ?? "";
    expect(at(NOW)).toMatch(/^today at \d{1,2}:\d{2} [AP]M$/);
    expect(at(NOW - 86_400_000)).toMatch(/^yesterday at /);
    expect(at(NOW - 3 * 86_400_000)).toMatch(/^on [A-Z][a-z]{2} \d{1,2} at /);
    const evening = new Date(2026, 5, 15, 21, 30).getTime();
    const midnight = new Date(2026, 5, 15).getTime();
    const late = (endedAt: number) =>
      view(state({ last: { ...last, endedAt } }), calm({ now: evening })).slots.when ?? "";
    expect(late(midnight)).toMatch(/^today at 12:00 AM$/);
    expect(late(midnight - 1)).toMatch(/^yesterday at 11:59 PM$/);
  });
});
