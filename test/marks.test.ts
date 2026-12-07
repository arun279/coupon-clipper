import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { carriesMark, isMark, newMark, place, signinUrl } from "../src/marks.ts";

const KROGER = "https://www.kroger.com";
const mark = fc.uuid({ version: 4 }).map((id) => `cc-${id}`);
const twoMarks = fc.tuple(mark, mark).filter(([one, two]) => one !== two);
const couponsPage = (value: string) => `${KROGER}/savings/cl/coupons/#${value}`;

describe("marks", () => {
  it("are fresh and well formed", () => {
    const marks = Array.from({ length: 50 }, newMark);
    expect(marks.every(isMark)).toBe(true);
    expect(marks.map((value) => [value]).some(isMark)).toBe(false);
    expect(new Set(marks).size).toBe(marks.length);
  });

  it("are found on the sign-in address and on the coupons page they redirect to", () => {
    fc.assert(
      fc.property(twoMarks, ([own, other]) => {
        expect(carriesMark(signinUrl(own), [own])).toBe(true);
        expect(carriesMark(couponsPage(own), [own])).toBe(true);
        expect(carriesMark(signinUrl(own), [other])).toBe(false);
        expect(carriesMark(couponsPage(own), [other])).toBe(false);
      }),
    );
  });

  it("are never found off www.kroger.com, on other pages, or in a different place", () => {
    fc.assert(
      fc.property(
        mark,
        fc.constantFrom(
          "http://www.kroger.com/savings/cl/coupons/#",
          "https://www.kroger.com.example/savings/cl/coupons/#",
          "https://kroger.com/savings/cl/coupons/#",
          "https://www.kroger.com/savings/cl/coupons/x#",
          "https://www.kroger.com/savings/cl/coupons/?",
          "https://www.kroger.com/signin?redirectUrl=/savings/cl/coupons/%23x",
          "https://www.kroger.com/signin?redirectUrl=/elsewhere/%23",
          "https://www.kroger.com/connect-auth?redirectUrl=/savings/cl/coupons/%23",
          "https://www.kroger.com/signin?redirectUrl=/savings/cl/elsewhr/%23",
        ),
        (own, prefix) => {
          expect(carriesMark(`${prefix}${own}`, [own])).toBe(false);
        },
      ),
    );
  });

  it("never match an address the extension cannot read", () => {
    fc.assert(
      fc.property(mark, fc.option(fc.string(), { nil: undefined }), (own, url) => {
        fc.pre(url === undefined || !url.startsWith(KROGER));
        expect(carriesMark(url, [own])).toBe(false);
      }),
    );
  });
});

describe("place", () => {
  const state = fc.boolean();

  it("is ready on this run's coupons page as soon as it commits, and refuses another run's only once loaded", () => {
    fc.assert(
      fc.property(twoMarks, state, ([own, other], complete) => {
        expect(place(couponsPage(own), complete, own)).toBe("ready");
        expect(place(couponsPage(other), complete, own)).toBe(complete ? "refused" : "waiting");
      }),
    );
  });

  it("waits through Kroger's sign-in redirects", () => {
    fc.assert(
      fc.property(mark, (own) => {
        expect(place(signinUrl(own), false, own)).toBe("waiting");
        expect(place(`${KROGER}/connect-auth?code=1`, false, own)).toBe("waiting");
        expect(place(`${KROGER}/connect-auth?code=1`, true, own)).toBe("waiting");
      }),
    );
  });

  it("reads a finished sign-in page or any other Kroger page as a refusal", () => {
    fc.assert(
      fc.property(mark, fc.webPath(), (own, path) => {
        fc.pre(!path.startsWith("/connect-auth"));
        expect(place(signinUrl(own), true, own)).toBe("refused");
        const url = `${KROGER}${path}#${own}`;
        fc.pre(!["/connect-auth", "/savings/cl/coupons/"].includes(URL.parse(url)?.pathname ?? ""));
        expect(place(url, true, own)).toBe("refused");
      }),
    );
  });

  it("treats an unreadable address as Kroger's sign-in only once it has loaded", () => {
    fc.assert(
      fc.property(mark, (own) => {
        expect(place(undefined, true, own)).toBe("unreadable");
        expect(place(undefined, false, own)).toBe("waiting");
        expect(place("about:blank", true, own)).toBe("waiting");
      }),
    );
  });
});
