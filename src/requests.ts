export type StoreHeaders = Readonly<Record<string, string>>;

export interface Request {
  method: "GET" | "POST";
  path: string;
  headers: StoreHeaders;
  body: string | null;
}

const PAGE_SIZE = 72;
const PREFERENCES_PATH = "/atlas/v1/modality/preferences?filter.restrictLafToFc=false";
const COUPONS_PATH =
  "/atlas/v1/savings-coupons/v2/coupons?projections=coupons.compact&filter.status=unclipped";
const CLIP_PATH = "/atlas/v1/savings-coupons/v1/clip-unclip";
export const BASE_HEADERS: StoreHeaders = {
  accept: "application/json, text/plain, */*",
  "content-type": "application/json",
  "x-kroger-channel": "WEB",
};

export const preferencesRequest: Request = {
  method: "POST",
  path: PREFERENCES_PATH,
  headers: BASE_HEADERS,
  body: null,
};

const pageRequest = (headers: StoreHeaders, offset: number, size: number): Request => ({
  method: "GET",
  path: `${COUPONS_PATH}&page.size=${String(size)}&page.offset=${String(offset)}`,
  headers,
  body: null,
});

export const listRequest = (headers: StoreHeaders, offset: number) =>
  pageRequest(headers, offset, PAGE_SIZE);

export const totalsRequest = (headers: StoreHeaders) => pageRequest(headers, 0, 1);

export const clipRequest = (headers: StoreHeaders, couponId: string): Request => ({
  method: "POST",
  path: CLIP_PATH,
  headers,
  body: JSON.stringify({ action: "CLIP", couponId }),
});
