import fc from "fast-check";
import { describe, expect, expectTypeOf, it } from "vitest";
import { carriesMark, isMark, type Mark, newMark, place, signinUrl } from "../src/marks.ts";
import { toMark } from "./brands.ts";

const KROGER = "https://www.kroger.com";
const mark = fc.uuid({ version: 4 }).map((id) => toMark(`cc-${id}`));
const marks = fc.uniqueArray(mark, { maxLength: 6 });
const query = fc.option(
  fc.webQueryParameters().filter((value) => value.length > 0),
  { nil: "" },
);
const couponsPage = (value: string, search = "") =>
  `${KROGER}/savings/cl/coupons/${search === "" ? "" : `?${search}`}#${value}`;

const changed = (value: string) =>
  fc.oneof(
    fc.constant(`${KROGER}/savings/cl/coupons/?m=${value}`),
    fc.constant(`http://www.kroger.com/savings/cl/coupons/#${value}`),
    fc.constant(`https://kroger.com/savings/cl/coupons/#${value}`),
    fc.constant(`https://www.kroger.com.example/savings/cl/coupons/#${value}`),
    fc.constant(`${KROGER}/savings/cl/coupons/x#${value}`),
    fc.constant(`${KROGER}/a/savings/cl/coupons/#${value}`),
    fc.constant(`${KROGER}/savings/cl/coupon/#${value}`),
    fc.constant(`${KROGER}/signin?redirect=${encodeURIComponent(`/savings/cl/coupons/#${value}`)}`),
    fc.constant(
      `${KROGER}/login?redirectUrl=${encodeURIComponent(`/savings/cl/coupons/#${value}`)}`,
    ),
    fc.constant(`${KROGER}/signin?redirectUrl=${encodeURIComponent(`/elsewhere/#${value}`)}`),
    fc
      .tuple(
        fc.nat({ max: value.length }),
        fc.string({
          unit: fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz0123456789-_.~%#/?"),
          minLength: 1,
          maxLength: 3,
        }),
      )
      .map(([at, extra]) => couponsPage(`${value.slice(0, at)}${extra}${value.slice(at)}`)),
    fc
      .nat({ max: value.length - 1 })
      .map((at) => couponsPage(value.slice(0, at) + value.slice(at + 1))),
  );

describe("marks", () => {
  it("are made fresh, well formed, and nominally branded", () => {
    const made = Array.from({ length: 50 }, () => newMark(() => crypto.randomUUID()));
    expect(made.every(isMark)).toBe(true);
    expect(new Set(made).size).toBe(made.length);
    expect(() => newMark(() => "not-a-uuid")).toThrow("invalid mark format");
    expectTypeOf<string>().not.toExtend<Mark>();
  });

  it("stop being marks after any single edit", () => {
    fc.assert(
      fc.property(
        mark,
        fc.oneof(
          fc.string({ minLength: 1 }).map((extra) => (value: string) => `${extra}${value}`),
          fc.string({ minLength: 1 }).map((extra) => (value: string) => `${value}${extra}`),
          fc
            .nat({ max: 38 })
            .map((at) => (value: string) => value.slice(0, at) + value.slice(at + 1)),
          fc.tuple(fc.nat({ max: 39 }), fc.string({ minLength: 1, maxLength: 1 })).map(
            ([at, extra]) =>
              (value: string) =>
                value.slice(0, at) + extra + value.slice(at),
          ),
          fc.constant((value: string) => value.toUpperCase()),
        ),
        (value, edit) => {
          expect(isMark(value)).toBe(true);
          expect(isMark(edit(value))).toBe(false);
        },
      ),
    );
  });

  it("are never anything but strings", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.anything(),
          mark.map((value) => [value]),
          mark.map((value) => ({ toString: () => value })),
        ),
        (value) => {
          fc.pre(typeof value !== "string");
          expect(isMark(value)).toBe(false);
        },
      ),
    );
  });

  it("send sign-in to the address Kroger was measured to redirect from", () => {
    expect(signinUrl(toMark("cc-00000000-0000-4000-8000-000000000000"))).toBe(
      "https://www.kroger.com/signin?redirectUrl=%2Fsavings%2Fcl%2Fcoupons%2F%23cc-00000000-0000-4000-8000-000000000000",
    );
  });
});

describe("carriesMark", () => {
  it("finds a tab exactly when its mark is one of the listed runs, wherever it is listed", () => {
    fc.assert(
      fc.property(
        marks.chain((listed) =>
          fc.tuple(fc.constant(listed), fc.oneof(mark, ...listed.filter(isMark).map(fc.constant))),
        ),
        query,
        ([listed, own], search) => {
          const expected = listed.includes(own);
          expect(carriesMark(couponsPage(own, search), listed)).toBe(expected);
          expect(carriesMark(signinUrl(own), listed)).toBe(expected);
        },
      ),
    );
  });

  it("loses the mark after any change to where it sits", () => {
    fc.assert(
      fc.property(
        mark.chain((own) => fc.tuple(fc.constant(own), changed(own))),
        marks,
        ([own, address], others) => {
          expect(carriesMark(address, [...others, own])).toBe(false);
        },
      ),
    );
  });

  it("never matches an ordinary Kroger page or an absent address", () => {
    fc.assert(
      fc.property(fc.webPath(), marks, (path, listed) => {
        expect(carriesMark(`${KROGER}${path}`, listed)).toBe(false);
        expect(carriesMark(undefined, listed)).toBe(false);
      }),
    );
  });
});

describe("place", () => {
  it("is ready on this run's coupons page once it finishes loading, and waits before that", () => {
    fc.assert(
      fc.property(mark, query, (own, search) => {
        expect(place(couponsPage(own, search), false, own)).toBe("waiting");
        expect(place(couponsPage(own, search), true, own)).toBe("ready");
      }),
    );
  });

  it("is never ready where the mark does not sit exactly", () => {
    fc.assert(
      fc.property(
        mark.chain((own) => fc.tuple(fc.constant(own), changed(own))),
        fc.boolean(),
        ([own, address], complete) => {
          expect(place(address, complete, own)).not.toBe("ready");
        },
      ),
    );
  });

  it("waits while any page is still loading", () => {
    fc.assert(
      fc.property(
        mark.chain((own) =>
          fc.tuple(
            fc.constant(own),
            fc.oneof(changed(own), fc.webUrl(), fc.constant(couponsPage(own))),
          ),
        ),
        fc.boolean(),
        ([own, address], hidden) => {
          expect(place(hidden ? undefined : address, false, own)).toBe("waiting");
        },
      ),
    );
  });

  it("waits through Kroger's sign-in hand-off and on pages off www.kroger.com", () => {
    fc.assert(
      fc.property(mark, query, fc.webUrl(), (own, search, other) => {
        fc.pre(URL.parse(other)?.origin !== KROGER);
        expect(place(`${KROGER}/connect-auth${search === "" ? "" : `?${search}`}`, true, own)).toBe(
          "waiting",
        );
        expect(place(other, true, own)).toBe("waiting");
      }),
    );
  });

  it("tells apart a loaded sign-in address of this run from any other Kroger page", () => {
    fc.assert(
      fc.property(
        fc.tuple(mark, mark).filter(([own, other]) => own !== other),
        fc.webPath(),
        ([own, other], path) => {
          expect(place(signinUrl(own), true, own)).toBe("signinLoaded");
          expect(place(signinUrl(other), true, own)).toBe("refused");
          expect(place(couponsPage(other), true, own)).toBe("refused");
          expect(place(`${KROGER}/connect-authorize`, true, own)).toBe("refused");
          const page = URL.parse(`${KROGER}${path}`);
          fc.pre(page !== null && page.pathname !== "/connect-auth");
          expect(place(page.href, true, own)).toBe("refused");
        },
      ),
    );
  });

  it("is unreadable when a loaded page hides its address", () => {
    expect(
      place(
        undefined,
        true,
        newMark(() => crypto.randomUUID()),
      ),
    ).toBe("unreadable");
  });
});
