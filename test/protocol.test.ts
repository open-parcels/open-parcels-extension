import { describe, expect, it } from "vitest";
import {
  hostPermissionOrigins,
  isOwnWindowMessage,
  isValidRedirectPrefix,
  matchesPrefix,
  parsePageMessage,
  validateCapture,
  type CaptureFromPage,
} from "../src/lib/protocol.js";

const capture = (overrides: Partial<CaptureFromPage> = {}): CaptureFromPage => ({
  source: "open-parcels-page",
  type: "capture",
  requestId: "r1",
  url: "https://login.carrier.example.invalid/authorize?client_id=x",
  redirectPrefix: "carrierlogin://app.example.invalid/login",
  resumeUrl: null,
  ...overrides,
});

describe("parsePageMessage", () => {
  it("ignores foreign messages", () => {
    expect(parsePageMessage(null)).toBeNull();
    expect(parsePageMessage("hello")).toBeNull();
    expect(parsePageMessage({ type: "hello" })).toBeNull();
    expect(parsePageMessage({ source: "open-parcels-extension", type: "hello" })).toBeNull();
    expect(parsePageMessage({ source: "open-parcels-page", type: "other" })).toBeNull();
  });

  it("parses hello, cancel and capture", () => {
    expect(parsePageMessage({ source: "open-parcels-page", type: "hello" })).toEqual({ source: "open-parcels-page", type: "hello" });
    expect(parsePageMessage({ source: "open-parcels-page", type: "cancel", requestId: "a" })).toMatchObject({ requestId: "a" });
    expect(parsePageMessage({ ...capture(), extra: 1 })).toEqual(capture());
  });

  it("drops messages without a usable requestId", () => {
    expect(parsePageMessage({ source: "open-parcels-page", type: "cancel" })).toBeNull();
    expect(parsePageMessage({ ...capture(), requestId: "" })).toBeNull();
    expect(parsePageMessage({ ...capture(), requestId: 5 })).toBeNull();
  });

  it("keeps a capture with bad fields so it can be answered with invalid", () => {
    const parsed = parsePageMessage({ ...capture(), url: 42, resumeUrl: 7 });
    expect(parsed).toMatchObject({ url: "", resumeUrl: "" });
    expect(parsed?.type === "capture" && validateCapture(parsed)).toBe(false);
  });
});

describe("validateCapture", () => {
  it("accepts a well-formed capture", () => {
    expect(validateCapture(capture())).toBe(true);
    expect(validateCapture(capture({ resumeUrl: "https://login.carrier.example.invalid/done" }))).toBe(true);
    expect(validateCapture(capture({ redirectPrefix: "https://app.example.invalid/callback" }))).toBe(true);
  });

  it("requires https for url and resumeUrl", () => {
    expect(validateCapture(capture({ url: "http://login.carrier.example.invalid/" }))).toBe(false);
    expect(validateCapture(capture({ url: "javascript:alert(1)" }))).toBe(false);
    expect(validateCapture(capture({ resumeUrl: "http://login.carrier.example.invalid/" }))).toBe(false);
    expect(validateCapture(capture({ resumeUrl: "" }))).toBe(false);
  });

  it("AU-7-2: refuses a resumeUrl on another host than the sign-in address", () => {
    expect(validateCapture(capture({ resumeUrl: "https://login.carrier.example.invalid.evil.test/" }))).toBe(false);
    expect(validateCapture(capture({ resumeUrl: "https://evil.example.invalid/login" }))).toBe(false);
    expect(validateCapture(capture({ resumeUrl: "https://login.carrier.example.invalid:8443/" }))).toBe(false);
    expect(validateCapture(capture({ resumeUrl: "https://LOGIN.carrier.example.invalid/authorize" }))).toBe(true);
  });

  it("refuses a prefix the sign-in address itself matches", () => {
    expect(validateCapture(capture({ redirectPrefix: "https://login.carrier.example.invalid/" }))).toBe(false);
  });
});

describe("isValidRedirectPrefix", () => {
  it.each([
    ["carrierlogin://app.example.invalid/login", true],
    ["carrierlogin:/x", true],
    ["https://app.example.invalid/cb", true],
    ["carrierlogin:", false],
    ["no-scheme/path", false],
    ["", false],
    ["https://", false],
    ["javascript:void", false],
    ["data:text/html", false],
    ["1abc://x", false],
  ])("%s → %s", (prefix, expected) => {
    expect(isValidRedirectPrefix(prefix)).toBe(expected);
  });
});

describe("matchesPrefix", () => {
  const prefix = "carrierlogin://app.example.invalid/login";
  it("matches addresses starting with the prefix", () => {
    expect(matchesPrefix(`${prefix}?code=abc&state=s`, prefix)).toBe(true);
    expect(matchesPrefix(prefix, prefix)).toBe(true);
  });
  it("treats the scheme case-insensitively, the rest exactly", () => {
    expect(matchesPrefix("CarrierLogin://app.example.invalid/login?code=1", prefix)).toBe(true);
    expect(matchesPrefix("carrierlogin://app.example.invalid/LOGIN?code=1", prefix)).toBe(false);
  });
  it("does not match other addresses", () => {
    expect(matchesPrefix("https://login.carrier.example.invalid/?redirect=carrierlogin://app.example.invalid/login", prefix)).toBe(false);
    expect(matchesPrefix(undefined, prefix)).toBe(false);
    expect(matchesPrefix("", prefix)).toBe(false);
  });

  describe("AU-7-3: http(s) prefixes match on origin and path boundaries", () => {
    it("a bare origin does not match a longer host", () => {
      const bare = "https://app.example.invalid";
      expect(matchesPrefix("https://app.example.invalid/cb?code=1", bare)).toBe(true);
      expect(matchesPrefix("https://app.example.invalid?code=1", bare)).toBe(true);
      expect(matchesPrefix("https://app.example.invalid.evil.test/cb?code=1", bare)).toBe(false);
      expect(matchesPrefix("https://app.example.invalid:8443/cb", bare)).toBe(false);
      expect(matchesPrefix("http://app.example.invalid/cb", bare)).toBe(false);
    });
    it("a path prefix continues only at /, ? or #", () => {
      const path = "https://app.example.invalid/callback";
      expect(matchesPrefix("https://app.example.invalid/callback", path)).toBe(true);
      expect(matchesPrefix("https://app.example.invalid/callback?code=1", path)).toBe(true);
      expect(matchesPrefix("https://app.example.invalid/callback#code=1", path)).toBe(true);
      expect(matchesPrefix("https://app.example.invalid/callback/x", path)).toBe(true);
      expect(matchesPrefix("HTTPS://APP.example.invalid/callback?code=1", path)).toBe(true);
      expect(matchesPrefix("https://app.example.invalid/callback-other?code=1", path)).toBe(false);
    });
    it("a prefix ending in / or carrying a query compares the rest as a string", () => {
      expect(matchesPrefix("https://app.example.invalid/cb/done", "https://app.example.invalid/cb/")).toBe(true);
      expect(matchesPrefix("https://app.example.invalid/cb?app=1&code=2", "https://app.example.invalid/cb?app=1")).toBe(true);
      expect(matchesPrefix("https://app.example.invalid/cb?app=2", "https://app.example.invalid/cb?app=1")).toBe(false);
    });
    it("non-http addresses never match an http prefix", () => {
      expect(matchesPrefix("carrierlogin://app.example.invalid/callback", "https://app.example.invalid/callback")).toBe(false);
    });
  });
});

describe("hostPermissionOrigins", () => {
  it("collects http(s) hosts, skipping custom schemes", () => {
    expect(
      hostPermissionOrigins(capture({ resumeUrl: "https://login.carrier.example.invalid/x" })),
    ).toEqual(["https://login.carrier.example.invalid/*"]);
    expect(
      hostPermissionOrigins(capture({ redirectPrefix: "https://app.example.invalid/cb" })),
    ).toEqual(["https://login.carrier.example.invalid/*", "https://app.example.invalid/*"]);
  });
});

describe("isOwnWindowMessage", () => {
  const self = { location: { origin: "https://parcels.example.invalid" } };
  it("accepts only messages the page posted to itself", () => {
    expect(isOwnWindowMessage({ source: self, origin: "https://parcels.example.invalid" }, self)).toBe(true);
    expect(isOwnWindowMessage({ source: {}, origin: "https://parcels.example.invalid" }, self)).toBe(false);
    expect(isOwnWindowMessage({ source: self, origin: "https://evil.example.invalid" }, self)).toBe(false);
  });
});
