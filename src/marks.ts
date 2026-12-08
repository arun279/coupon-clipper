const KROGER = "https://www.kroger.com";
const SIGNIN = "/signin";
const MARK = /^cc-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

declare const markBrand: unique symbol;
export type Mark = string & { readonly [markBrand]: "Mark" };

type Place = "ready" | "waiting" | "signinLoaded" | "refused" | "unreadable";

export const isMark = (value: unknown): value is Mark =>
  typeof value === "string" && MARK.test(value);

export const newMark = (uuid: () => string = () => crypto.randomUUID()): Mark => {
  const candidate = `cc-${uuid()}`;
  if (isMark(candidate)) {
    return candidate;
  }
  throw new Error("invalid mark format");
};

const landing = (mark: Mark) => `/savings/cl/coupons/#${mark}`;

export const signinUrl = (mark: Mark) =>
  `${KROGER}${SIGNIN}?redirectUrl=${encodeURIComponent(landing(mark))}`;

const onKroger = (url: string | undefined) => {
  const parsed = URL.parse(url ?? "");
  return parsed?.origin === KROGER ? parsed : null;
};

const landed = (url: URL) => `${url.pathname}${url.hash}`;

const heading = (url: URL) =>
  url.pathname === SIGNIN ? url.searchParams.get("redirectUrl") : landed(url);

export const carriesMark = (url: string | undefined, marks: readonly Mark[]) => {
  const parsed = onKroger(url);
  return parsed !== null && marks.some((mark) => heading(parsed) === landing(mark));
};

export const place = (url: string | undefined, complete: boolean, mark: Mark): Place => {
  if (!complete) {
    return "waiting";
  }
  if (url === undefined) {
    return "unreadable";
  }
  const parsed = onKroger(url);
  if (parsed === null || parsed.pathname === "/connect-auth") {
    return "waiting";
  }
  if (landed(parsed) === landing(mark)) {
    return "ready";
  }
  return heading(parsed) === landing(mark) ? "signinLoaded" : "refused";
};
