/**
 * Rule 5 (resume): some sign-in pages (DHL) end on a blank page after the password POST. When the
 * provider opted in by sending `resumeUrl`, the extension sends such a tab back to it. Free of
 * browser globals so the timing can be tested with fakes.
 *
 * A resume needs all of: a main-frame POST in a watched sign-in tab answered with a document, no
 * further main-frame navigation in that tab for RESUME_DELAY_MS, and the page then being blank
 * (no text, no form controls, no embedded content). A second-factor form, an error page or a
 * consent step therefore never triggers it (AU-7-1).
 */
import { MAX_RESUMES, RESUME_DELAY_MS } from "./protocol.js";
import { isRecord } from "./storage.js";

export interface ResumeState {
  resumeUrl: string | null;
  resumes: number;
}

/** Returns the address to navigate to, or null when nothing should happen. */
export function resumeTarget(state: ResumeState): string | null {
  if (state.resumeUrl === null) return null;
  if (state.resumes >= MAX_RESUMES) return null;
  return state.resumeUrl;
}

/** Whether a completed webRequest should arm the resume timer. */
export function isResumeTrigger(details: { method: string; type: string }): boolean {
  return details.method.toUpperCase() === "POST" && details.type === "main_frame";
}

/** What `describePage` reports about the top document of the sign-in tab. */
export interface PageSummary {
  /** Length of the trimmed visible text. */
  text: number;
  /** Form controls, embedded frames and media: anything a user could still act on or read. */
  elements: number;
}

/**
 * Runs inside the sign-in tab (scripting.executeScript `func`), so it must stay self-contained:
 * no imports, no outer variables.
 */
export function describePage(): PageSummary {
  const body = document.body as HTMLElement | null;
  return {
    text: body === null ? 0 : body.innerText.trim().length,
    elements: document.querySelectorAll(
      "form, input, textarea, select, button, a[href], iframe, frame, object, embed, img, svg, canvas, video",
    ).length,
  };
}

/** Shape check for what executeScript hands back. */
export function isPageSummary(value: unknown): value is PageSummary {
  return isRecord(value) && typeof value.text === "number" && typeof value.elements === "number";
}

/** The dead end DHL leaves: nothing to read and nothing to use. */
export function isDeadEnd(summary: PageSummary | null): boolean {
  return summary !== null && summary.text === 0 && summary.elements === 0;
}

export interface ResumeWatchDeps {
  schedule(run: () => void, delayMs: number): unknown;
  unschedule(handle: unknown): void;
  /** Whether the tab is a watched sign-in tab that may still be resumed. */
  wantsResume(tabId: number): Promise<boolean>;
  /** The tab's top document, or null when it cannot be read (no host access, gone, error). */
  describe(tabId: number): Promise<PageSummary | null>;
  resume(tabId: number): Promise<void>;
  onError(what: string, error: unknown): void;
}

/**
 * Per-tab resume timers. Every main-frame navigation start and every tab removal bumps the tab's
 * generation, which cancels a pending timer and any check still in flight.
 */
export class ResumeWatch {
  private readonly generations = new Map<number, number>();
  private readonly timers = new Map<number, unknown>();

  constructor(private readonly deps: ResumeWatchDeps) {}

  /** webRequest.onCompleted for a main-frame request. */
  requestCompleted(details: { tabId: number; method: string; type: string }): void {
    const tabId = details.tabId;
    if (tabId < 0 || !isResumeTrigger(details)) return;
    const generation = this.generation(tabId);
    this.deps
      .wantsResume(tabId)
      .then((wanted) => {
        if (wanted && this.generation(tabId) === generation) this.arm(tabId, generation);
      })
      .catch((error: unknown) => {
        this.deps.onError("resume check failed", error);
      });
  }

  /** webNavigation.onBeforeNavigate in the top frame: the page moved on by itself. */
  navigationStarted(tabId: number): void {
    this.forget(tabId);
    this.generations.set(tabId, this.generation(tabId) + 1);
  }

  tabRemoved(tabId: number): void {
    this.forget(tabId);
    this.generations.delete(tabId);
  }

  private arm(tabId: number, generation: number): void {
    this.forget(tabId);
    // Short in-memory timer: the worker stays alive for it, and a lost one only skips a resume.
    this.timers.set(
      tabId,
      this.deps.schedule(() => {
        this.timers.delete(tabId);
        this.fire(tabId, generation).catch((error: unknown) => {
          this.deps.onError("resume failed", error);
        });
      }, RESUME_DELAY_MS),
    );
  }

  private async fire(tabId: number, generation: number): Promise<void> {
    const summary = await this.deps.describe(tabId);
    if (this.generation(tabId) !== generation || !isDeadEnd(summary)) return;
    await this.deps.resume(tabId);
  }

  private forget(tabId: number): void {
    if (!this.timers.has(tabId)) return;
    this.deps.unschedule(this.timers.get(tabId));
    this.timers.delete(tabId);
  }

  private generation(tabId: number): number {
    return this.generations.get(tabId) ?? 0;
  }
}
