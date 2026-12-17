/**
 * Background (Chromium service worker / Firefox event page): wires browser events to the
 * CaptureManager (lib/captures.ts), which holds all capture logic. Listeners are registered
 * synchronously at the top level so a restarted worker receives the event that woke it.
 */
import browser, { type Runtime, type Tabs, type WebRequest } from "webextension-polyfill";
import { CaptureManager, type Opened, type PageTarget } from "./lib/captures.js";
import { ConsentStore } from "./lib/consent.js";
import { log } from "./lib/log.js";
import { OriginStore, normaliseOrigin, originPattern, originTrust } from "./lib/origins.js";
import type { ExtensionMessage } from "./lib/protocol.js";
import { syncBridge } from "./lib/registration.js";
import { ResumeWatch, describePage, isPageSummary, type PageSummary } from "./lib/resume.js";
import { originsLosingAccess, routeMessage, type RouterDeps } from "./lib/router.js";
import type { InternalMessage } from "./lib/runtime-messages.js";

const origins = new OriginStore(browser.storage.local);
const consent = new ConsentStore(browser.storage.local, (pattern) => browser.permissions.contains({ origins: [pattern] }));

async function openWindow(url: string, width: number, height: number): Promise<Opened> {
  try {
    const win = await browser.windows.create({ url, type: "popup", width, height });
    return { tabId: win.tabs?.[0]?.id ?? null, windowId: win.id ?? null };
  } catch (error) {
    // Some browsers/platforms have no popup windows; a normal tab works too.
    log.warn("popup window unavailable, using a tab", error);
    const tab = await browser.tabs.create({ url, active: true });
    return { tabId: tab.id ?? null, windowId: null };
  }
}

async function post(page: PageTarget, message: ExtensionMessage): Promise<void> {
  const internal: InternalMessage = { kind: "to-page", targetOrigin: page.origin, message };
  const options: Tabs.SendMessageOptionsType = { frameId: 0 };
  if (page.documentId !== null) options.documentId = page.documentId;
  await browser.tabs.sendMessage(page.tabId, internal, options).catch((error: unknown) => {
    // The document went away between the origin check and the send.
    log.debug("page did not take the message", error);
  });
}

const manager = new CaptureManager({
  now: () => Date.now(),
  newId: () => crypto.randomUUID(),
  session: browser.storage.session,
  consent,
  log,
  // tabs.get rejects for a closed tab; that simply means there is no page left to answer.
  tabUrl: (tabId) => browser.tabs.get(tabId).then((tab) => tab.url, () => undefined),
  post,
  openSignIn: () => openWindow("about:blank", 520, 760),
  navigate: async (tabId, url) => {
    await browser.tabs.update(tabId, { url });
  },
  openApproval: (query) => openWindow(browser.runtime.getURL(`approve.html?${query.toString()}`), 480, 560),
  close: async (opened) => {
    if (opened.windowId !== null) await browser.windows.remove(opened.windowId);
    else if (opened.tabId !== null) await browser.tabs.remove(opened.tabId);
  },
  setAlarm: async (name, when) => {
    await browser.alarms.create(name, { when });
  },
  clearAlarm: async (name) => {
    await browser.alarms.clear(name);
  },
});

function report(what: string): (error: unknown) => void {
  return (error) => {
    log.error(what, error);
  };
}

// ---- Enabled origins and the bridge content script (EX-004, EX-011) ---------------------------

async function enabledWithAccess(): Promise<string[]> {
  const result: string[] = [];
  for (const origin of await origins.list()) {
    if (await browser.permissions.contains({ origins: [originPattern(origin)] })) result.push(origin);
  }
  return result;
}

async function refreshBridge(): Promise<void> {
  await syncBridge(browser.scripting, await enabledWithAccess());
}

async function enableOrigin(raw: string, tabId: number | null): Promise<void> {
  const origin = normaliseOrigin(raw);
  if (origin === null || originTrust(origin) === "refused") return;
  if (!(await browser.permissions.contains({ origins: [originPattern(origin)] }))) return;
  await origins.approve(origin);
  await refreshBridge();
  if (tabId !== null) await browser.tabs.reload(tabId);
}

async function revokeOrigin(origin: string): Promise<void> {
  await origins.revoke(origin);
  await consent.removeOrigin(origin);
  await manager.endOrigin(origin);
  await refreshBridge();
  const pattern = originPattern(origin);
  const stillUsed = (await origins.list()).some((other) => originPattern(other) === pattern);
  if (!stillUsed) await browser.permissions.remove({ origins: [pattern] });
}

browser.runtime.onInstalled.addListener(() => {
  refreshBridge().catch(report("could not register the bridge"));
});
browser.runtime.onStartup.addListener(() => {
  refreshBridge().catch(report("could not register the bridge"));
});
browser.permissions.onRemoved.addListener((removed) => {
  void (async () => {
    for (const origin of originsLosingAccess(await origins.list(), removed.origins ?? [])) await revokeOrigin(origin);
  })().catch(report("could not follow a removed permission"));
});

// ---- Messages (trust gates in lib/router.ts) ---------------------------------------------------

const routerDeps: RouterDeps = {
  extensionId: browser.runtime.id,
  extensionBase: browser.runtime.getURL(""),
  isApproved: (origin) => origins.isApproved(origin),
  capture: (page, active, message) => manager.capture(page, active, message),
  cancel: (tabId, requestId) => manager.cancel(tabId, requestId),
  approvalResult: (approvalId, decision, hostsGranted) => manager.approvalResult(approvalId, decision, hostsGranted),
  enableOrigin,
  revokeOrigin,
  onError: (what, error) => {
    log.error(what, error);
  },
};

browser.runtime.onMessage.addListener((raw: unknown, sender: Runtime.MessageSender) => {
  void routeMessage(raw, sender, routerDeps);
  return undefined;
});

// ---- Watching the sign-in tab (rule 4), main frame only (EX-008) ------------------------------

const filter: WebRequest.RequestFilter = { urls: ["<all_urls>"], types: ["main_frame"] };

function observe(tabId: number, address: string | undefined): void {
  if (tabId >= 0) manager.observe(tabId, address).catch(report("observe failed"));
}

/** The sign-in tab's top document; null without host access or when the tab is gone. */
async function describeTab(tabId: number): Promise<PageSummary | null> {
  try {
    const [result] = await browser.scripting.executeScript({ target: { tabId, frameIds: [0] }, func: describePage });
    return isPageSummary(result?.result) ? result.result : null;
  } catch (error) {
    log.debug("could not look at the sign-in page", error);
    return null;
  }
}

// Rule 5 (lib/resume.ts): only for providers that sent resumeUrl, only on a blank dead end.
const resumeWatch = new ResumeWatch({
  schedule: (run, delayMs) => setTimeout(run, delayMs),
  unschedule: (handle) => {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
  wantsResume: (tabId) => manager.wantsResume(tabId),
  describe: describeTab,
  resume: (tabId) => manager.resume(tabId),
  onError: (what, error) => {
    log.error(what, error);
  },
});

browser.webRequest.onBeforeRedirect.addListener((details) => {
  observe(details.tabId, details.redirectUrl);
}, filter);
browser.webRequest.onBeforeRequest.addListener((details) => {
  observe(details.tabId, details.url);
}, filter);
browser.webRequest.onCompleted.addListener((details) => {
  resumeWatch.requestCompleted(details);
}, filter);

browser.webNavigation.onBeforeNavigate.addListener((details) => {
  if (details.frameId !== 0) return;
  resumeWatch.navigationStarted(details.tabId);
  observe(details.tabId, details.url);
});
browser.webNavigation.onErrorOccurred.addListener((details) => {
  if (details.frameId === 0) observe(details.tabId, details.url);
});
browser.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.url !== undefined) observe(tabId, changeInfo.url);
});

// ---- Lifecycle -------------------------------------------------------------------------------

browser.webNavigation.onCommitted.addListener((details) => {
  if (details.frameId === 0) manager.pageCommitted(details.tabId).catch(report("navigation cleanup failed"));
});
browser.tabs.onRemoved.addListener((tabId) => {
  resumeWatch.tabRemoved(tabId);
  manager.tabRemoved(tabId).catch(report("tab cleanup failed"));
});
browser.windows.onRemoved.addListener((windowId) => {
  manager.windowRemoved(windowId).catch(report("window cleanup failed"));
});
browser.alarms.onAlarm.addListener(() => {
  manager.alarm().catch(report("timeout handling failed"));
});

// A restarted worker may have missed alarms while it was stopped.
manager.alarm().catch(report("startup sweep failed"));
