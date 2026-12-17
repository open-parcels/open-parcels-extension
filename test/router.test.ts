import { describe, expect, it } from "vitest";
import type { Decision } from "../src/lib/consent.js";
import type { PageTarget } from "../src/lib/captures.js";
import { originsLosingAccess, routeMessage, type RouterDeps, type Sender } from "../src/lib/router.js";
import { PAGE_ORIGIN, capture } from "./fakes.js";

const EXTENSION_ID = "ext-id";
const BASE = "moz-extension://ext-base/";

function recorder(approved = [PAGE_ORIGIN]) {
  const calls: unknown[][] = [];
  const errors: string[] = [];
  const deps: RouterDeps = {
    extensionId: EXTENSION_ID,
    extensionBase: BASE,
    isApproved: (origin) => Promise.resolve(approved.includes(origin)),
    capture: (page: PageTarget, active: boolean) => {
      calls.push(["capture", page, active]);
      return Promise.resolve();
    },
    cancel: (tabId, requestId) => {
      calls.push(["cancel", tabId, requestId]);
      return Promise.resolve();
    },
    approvalResult: (approvalId: string, decision: Decision) => {
      calls.push(["approval", approvalId, decision]);
      return Promise.resolve();
    },
    enableOrigin: (origin) => {
      calls.push(["enable", origin]);
      return Promise.resolve();
    },
    revokeOrigin: (origin) => {
      calls.push(["revoke", origin]);
      return Promise.reject(new Error("boom"));
    },
    onError: (what) => {
      errors.push(what);
    },
  };
  return { deps, calls, errors };
}

const pageSender: Sender = {
  id: EXTENSION_ID,
  url: `${PAGE_ORIGIN}/connections`,
  frameId: 0,
  documentId: "doc-1",
  tab: { id: 1, url: `${PAGE_ORIGIN}/connections`, active: true },
};
const extensionPage: Sender = { id: EXTENSION_ID, url: `${BASE}approve.html?id=a` };
const pageCapture = { kind: "page", message: capture() };
const approval = { kind: "approval-result", approvalId: "a", decision: "once", hostsGranted: true };

describe("routeMessage page messages (AU-7-5)", () => {
  it("passes a capture from the top frame of an enabled origin", async () => {
    const { deps, calls } = recorder();
    await routeMessage(pageCapture, pageSender, deps);
    expect(calls).toEqual([["capture", { tabId: 1, origin: PAGE_ORIGIN, documentId: "doc-1" }, true]]);
  });

  it("passes cancel and reports a background tab as inactive", async () => {
    const { deps, calls } = recorder();
    await routeMessage({ kind: "page", message: { source: "open-parcels-page", type: "cancel", requestId: "r1" } }, pageSender, deps);
    await routeMessage(pageCapture, { ...pageSender, tab: { id: 1, active: false } }, deps);
    expect(calls).toEqual([
      ["cancel", 1, "r1"],
      ["capture", { tabId: 1, origin: PAGE_ORIGIN, documentId: "doc-1" }, false],
    ]);
  });

  it("refuses sub-frames", async () => {
    const { deps, calls } = recorder();
    await routeMessage(pageCapture, { ...pageSender, frameId: 3 }, deps);
    expect(calls).toEqual([]);
  });

  it("refuses another port of an enabled host", async () => {
    const { deps, calls } = recorder();
    const other = "https://parcels.example.invalid:8443";
    await routeMessage(pageCapture, { ...pageSender, url: `${other}/connections`, tab: { id: 1, url: `${other}/`, active: true } }, deps);
    expect(calls).toEqual([]);
  });

  it("refuses senders without a tab", async () => {
    const { deps, calls } = recorder();
    const noTab: Sender = { id: EXTENSION_ID, url: `${PAGE_ORIGIN}/connections`, frameId: 0 };
    await routeMessage(pageCapture, noTab, deps);
    expect(calls).toEqual([]);
  });
});

describe("routeMessage extension-page messages (AU-7-5)", () => {
  it("accepts approval results from the extension's own pages", async () => {
    const { deps, calls } = recorder();
    await routeMessage(approval, extensionPage, deps);
    expect(calls).toEqual([["approval", "a", "once"]]);
  });

  it("refuses them from a web page, even an enabled one", async () => {
    const { deps, calls } = recorder();
    await routeMessage(approval, pageSender, deps);
    await routeMessage({ kind: "enable-origin", origin: "https://evil.example.invalid", tabId: null }, pageSender, deps);
    await routeMessage({ kind: "revoke-origin", origin: PAGE_ORIGIN }, pageSender, deps);
    expect(calls).toEqual([]);
  });

  it("refuses them from another extension", async () => {
    const { deps, calls } = recorder();
    await routeMessage(approval, { ...extensionPage, id: "other-extension" }, deps);
    await routeMessage(approval, { id: EXTENSION_ID, url: "https://evil.example.invalid/" }, deps);
    expect(calls).toEqual([]);
  });

  it("reports a failing handler instead of throwing", async () => {
    const { deps, errors } = recorder();
    await routeMessage({ kind: "revoke-origin", origin: PAGE_ORIGIN }, extensionPage, deps);
    expect(errors).toEqual(["could not revoke the origin"]);
  });

  it("ignores malformed messages", async () => {
    const { deps, calls } = recorder();
    await routeMessage({ kind: "approval-result" }, extensionPage, deps);
    await routeMessage("nonsense", pageSender, deps);
    expect(calls).toEqual([]);
  });
});

describe("originsLosingAccess (permissions.onRemoved)", () => {
  it("names the enabled origins whose host pattern was removed", () => {
    expect(
      originsLosingAccess(
        [PAGE_ORIGIN, "https://parcels.example.invalid:8443", "http://nas.lan:8080"],
        ["https://parcels.example.invalid/*"],
      ),
    ).toEqual([PAGE_ORIGIN, "https://parcels.example.invalid:8443"]);
    expect(originsLosingAccess([PAGE_ORIGIN], [])).toEqual([]);
  });
});
