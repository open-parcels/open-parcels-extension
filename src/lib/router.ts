/**
 * The trust gates for runtime messages, free of browser globals so the refusals are tested
 * (AU-7-5): page messages only from the top frame of a tab whose exact origin (port included) is
 * enabled; approval results and origin changes only from the extension's own pages.
 */
import type { Decision } from "./consent.js";
import type { PageTarget } from "./captures.js";
import { normaliseOrigin, originPattern } from "./origins.js";
import type { CaptureFromPage } from "./protocol.js";
import { parseInternalMessage } from "./runtime-messages.js";

/** The parts of runtime.MessageSender the gates look at. */
export interface Sender {
  id?: string;
  url?: string;
  frameId?: number;
  documentId?: string;
  tab?: { id?: number; url?: string; active: boolean };
}

export interface RouterDeps {
  /** runtime.id */
  extensionId: string;
  /** runtime.getURL(""): the base address of the extension's own pages. */
  extensionBase: string;
  isApproved(origin: string): Promise<boolean>;
  capture(page: PageTarget, active: boolean, message: CaptureFromPage): Promise<void>;
  cancel(tabId: number, requestId: string): Promise<void>;
  approvalResult(approvalId: string, decision: Decision, hostsGranted: boolean): Promise<void>;
  enableOrigin(origin: string, tabId: number | null): Promise<void>;
  revokeOrigin(origin: string): Promise<void>;
  onError(what: string, error: unknown): void;
}

function fromExtensionPage(sender: Sender, deps: RouterDeps): boolean {
  return sender.id === deps.extensionId && sender.url?.startsWith(deps.extensionBase) === true;
}

/** The requesting page, or null when the sender may not start or cancel a capture. */
async function pageTarget(sender: Sender, deps: RouterDeps): Promise<PageTarget | null> {
  const tab = sender.tab;
  const origin = normaliseOrigin(sender.url ?? tab?.url ?? "");
  if (tab?.id === undefined || origin === null || sender.frameId !== 0) return null;
  // The bridge matches scheme+host; the exact origin (port) must be enabled too.
  if (!(await deps.isApproved(origin))) return null;
  return { tabId: tab.id, origin, documentId: sender.documentId ?? null };
}

async function guarded(what: string, deps: RouterDeps, work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } catch (error) {
    deps.onError(what, error);
  }
}

/** Handles one runtime message; anything malformed or from the wrong sender is ignored. */
export function routeMessage(raw: unknown, sender: Sender, deps: RouterDeps): Promise<void> {
  const message = parseInternalMessage(raw);
  if (message === null) return Promise.resolve();
  if (message.kind === "page") {
    const pageMessage = message.message;
    return guarded("page message failed", deps, async () => {
      const page = await pageTarget(sender, deps);
      if (page === null) return;
      if (pageMessage.type === "capture") await deps.capture(page, sender.tab?.active === true, pageMessage);
      else if (pageMessage.type === "cancel") await deps.cancel(page.tabId, pageMessage.requestId);
    });
  }
  if (!fromExtensionPage(sender, deps)) return Promise.resolve();
  switch (message.kind) {
    case "approval-result":
      return guarded("approval failed", deps, () =>
        deps.approvalResult(message.approvalId, message.decision, message.hostsGranted),
      );
    case "enable-origin":
      return guarded("could not enable the origin", deps, () => deps.enableOrigin(message.origin, message.tabId));
    case "revoke-origin":
      return guarded("could not revoke the origin", deps, () => deps.revokeOrigin(message.origin));
    case "to-page":
      // Sent by the background to the content script; nothing for the background to do.
      return Promise.resolve();
  }
}

/** Enabled origins whose host access was just removed (permissions.onRemoved): revoke them. */
export function originsLosingAccess(enabled: string[], removedPatterns: string[]): string[] {
  const gone = new Set(removedPatterns);
  return enabled.filter((origin) => gone.has(originPattern(origin)));
}
