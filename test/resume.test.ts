import { describe, expect, it } from "vitest";
import { RESUME_DELAY_MS } from "../src/lib/protocol.js";
import { ResumeWatch, isDeadEnd, isPageSummary, isResumeTrigger, resumeTarget, type PageSummary } from "../src/lib/resume.js";

const url = "https://login.carrier.example.invalid/resume";
const BLANK: PageSummary = { text: 0, elements: 0 };
const TWO_FACTOR: PageSummary = { text: 42, elements: 3 };
const TAB = 7;
const POST = { tabId: TAB, method: "POST", type: "main_frame" };

describe("resumeTarget", () => {
  it("resumes while under the limit", () => {
    expect(resumeTarget({ resumeUrl: url, resumes: 0 })).toBe(url);
    expect(resumeTarget({ resumeUrl: url, resumes: 2 })).toBe(url);
  });
  it("stops after three resumes", () => {
    expect(resumeTarget({ resumeUrl: url, resumes: 3 })).toBeNull();
  });
  it("never resumes without resumeUrl", () => {
    expect(resumeTarget({ resumeUrl: null, resumes: 0 })).toBeNull();
  });
});

describe("isResumeTrigger", () => {
  it("only main-frame POSTs arm the timer", () => {
    expect(isResumeTrigger({ method: "POST", type: "main_frame" })).toBe(true);
    expect(isResumeTrigger({ method: "post", type: "main_frame" })).toBe(true);
    expect(isResumeTrigger({ method: "GET", type: "main_frame" })).toBe(false);
    expect(isResumeTrigger({ method: "POST", type: "xmlhttprequest" })).toBe(false);
  });
});

describe("isDeadEnd", () => {
  it("only an empty page with nothing to use is a dead end", () => {
    expect(isDeadEnd(BLANK)).toBe(true);
    expect(isDeadEnd(TWO_FACTOR)).toBe(false);
    expect(isDeadEnd({ text: 0, elements: 1 })).toBe(false);
    expect(isDeadEnd({ text: 5, elements: 0 })).toBe(false);
    expect(isDeadEnd(null)).toBe(false);
  });
  it("checks what executeScript returned", () => {
    expect(isPageSummary(BLANK)).toBe(true);
    expect(isPageSummary({ text: "0", elements: 0 })).toBe(false);
    expect(isPageSummary(undefined)).toBe(false);
  });
});

/** A ResumeWatch with a manual clock: `tick()` runs due timers, `settle()` flushes promises. */
function harness(options: { wants?: boolean; page?: PageSummary | null } = {}) {
  const timers = new Map<number, { run: () => void; delay: number }>();
  let nextHandle = 0;
  const resumed: number[] = [];
  const errors: string[] = [];
  const page = options.page === undefined ? BLANK : options.page;
  const watch = new ResumeWatch({
    schedule: (run, delay) => {
      timers.set(++nextHandle, { run, delay });
      return nextHandle;
    },
    unschedule: (handle) => {
      timers.delete(handle as number);
    },
    wantsResume: () => Promise.resolve(options.wants ?? true),
    describe: () => Promise.resolve(page),
    resume: (tabId) => {
      resumed.push(tabId);
      return Promise.resolve();
    },
    onError: (what) => {
      errors.push(what);
    },
  });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  return {
    watch,
    timers,
    resumed,
    errors,
    settle,
    tick: async () => {
      for (const [handle, timer] of [...timers]) {
        expect(timer.delay).toBe(RESUME_DELAY_MS);
        timers.delete(handle);
        timer.run();
      }
      await settle();
    },
  };
}

describe("ResumeWatch (AU-7-1)", () => {
  it("resumes a blank page left by a POST", async () => {
    const h = harness();
    h.watch.requestCompleted(POST);
    await h.settle();
    await h.tick();
    expect(h.resumed).toEqual([TAB]);
  });

  it("leaves a second-factor or error page alone", async () => {
    const h = harness({ page: TWO_FACTOR });
    h.watch.requestCompleted(POST);
    await h.settle();
    await h.tick();
    expect(h.resumed).toEqual([]);
  });

  it("does nothing when the page cannot be read (no host access)", async () => {
    const h = harness({ page: null });
    h.watch.requestCompleted(POST);
    await h.settle();
    await h.tick();
    expect(h.resumed).toEqual([]);
  });

  it("does not arm for a provider that did not opt in", async () => {
    const h = harness({ wants: false });
    h.watch.requestCompleted(POST);
    await h.settle();
    expect(h.timers.size).toBe(0);
  });

  it("ignores GETs and other tabs' negative ids", async () => {
    const h = harness();
    h.watch.requestCompleted({ ...POST, method: "GET" });
    h.watch.requestCompleted({ ...POST, tabId: -1 });
    await h.settle();
    expect(h.timers.size).toBe(0);
  });

  it("a later navigation in the tab cancels the pending timer", async () => {
    const h = harness();
    h.watch.requestCompleted(POST);
    await h.settle();
    expect(h.timers.size).toBe(1);
    h.watch.navigationStarted(TAB);
    expect(h.timers.size).toBe(0);
    await h.tick();
    expect(h.resumed).toEqual([]);
  });

  it("a navigation while the opt-in check runs keeps the timer from arming", async () => {
    const h = harness();
    h.watch.requestCompleted(POST);
    h.watch.navigationStarted(TAB);
    await h.settle();
    expect(h.timers.size).toBe(0);
  });

  it("a navigation while the page is being looked at stops the resume", async () => {
    const h = harness();
    h.watch.requestCompleted(POST);
    await h.settle();
    const [timer] = [...h.timers.values()];
    h.timers.clear();
    timer?.run();
    h.watch.navigationStarted(TAB);
    await h.settle();
    expect(h.resumed).toEqual([]);
  });

  it("closing the tab cancels the timer", async () => {
    const h = harness();
    h.watch.requestCompleted(POST);
    await h.settle();
    h.watch.tabRemoved(TAB);
    expect(h.timers.size).toBe(0);
  });

  it("reports a failing opt-in check instead of throwing", async () => {
    const h = harness();
    const failing = new ResumeWatch({
      schedule: () => 0,
      unschedule: () => undefined,
      wantsResume: () => Promise.reject(new Error("storage gone")),
      describe: () => Promise.resolve(BLANK),
      resume: () => Promise.resolve(),
      onError: (what) => {
        h.errors.push(what);
      },
    });
    failing.requestCompleted(POST);
    await h.settle();
    expect(h.errors).toEqual(["resume check failed"]);
  });
});
