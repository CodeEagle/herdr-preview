// Combined and extended from jeffarese/herdr-remote-open (MIT) and hpeng526/herdr-file-jump (Apache-2.0).
// Terminal Cmd+Click link handler for BOTH local (`machine === null`) and remote (`machine !== null`)
// terminals. Enqueues click BEFORE raising WAKE_KEY so the floating watcher starts within 1 frame (~16ms).

import { exec, notify } from "herdr";
import * as m from "./model.js";
import * as host from "./host.js";

const STEP = 20;
const HANDOFF_WAIT = 300;
const own = {
  open_url: (url) => exec("/usr/bin/open", [url], { timeout: 10_000 }),
  sleep: (ms) => exec("/bin/sleep", [String(ms / 1000)], { timeout: ms + 5000 }).catch(() => null),
};

async function handOverShared(job, queuedId) {
  if (!queuedId) return false;
  for (let waited = 0; waited < HANDOFF_WAIT; waited += STEP) {
    await own.sleep(STEP);
    if (host.isCancelled(job.loadId)) {
      host.dropSharedJob(queuedId);
      return true;
    }
    if (!host.sharedJobWaiting(queuedId)) return true;
  }
  return !host.dropSharedJob(queuedId);
}

export async function handleLink(click) {
  let target = null;
  try {
    target = m.linkClick(click);
  } catch {
    target = null;
  }
  if (!target) return "pass";

  // Pass local directory clicks directly to Herdr's native Finder opener without flashing a loading pill.
  if (target.kind === "file" && target.machine === null && target.path && !target.line) {
    if (await host.isLocalDirectory(target.path)) return "pass";
  }

  const at = Date.now();
  const name = host.targetName(target);
  const loadId = host.makeJobId();
  const job = { ...target, loadId, at };

  // Hand off via `shared` (SHARED_JOBS_KEY), which is synchronously shared across all Herdr
  // isolates (unlike localStorage, which is per-isolate). When the persistent watcher is alive,
  // it wakes on the very next frame (<16ms) with all in-memory caches warm.
  const queuedId = host.isWatcherAlive(at) ? host.enqueueWatcherJob(job, { wake: false }) : null;
  host.beginLoad({
    id: loadId,
    name,
    stage: m.initialStage(target),
    machine: target.machine ?? null,
  });

  try {
    if (queuedId && (await handOverShared(job, queuedId))) return "handled";
    if (host.isCancelled(loadId)) return "handled";
    if (job.kind === "web") await host.loadForwards(true);
    await host.openTarget(job, own);
  } catch (e) {
    host.finishLoad(loadId);
    if (!host.isCancelled(loadId)) {
      notify({ title: `Couldn't open ${name}`, body: host.message(e), level: "error" });
    }
  }
  return "handled";
}
