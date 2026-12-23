/**
 * Provider probe worker.
 *
 * The adapters run `spawnSync` to read a CLI version. On Windows that call can
 * block for seconds, and inside the daemon it froze the control plane, the SSE
 * stream and every other API call. The daemon now starts this worker, so the
 * blocking work happens on its own thread and the UI stays live.
 */
import { parentPort, workerData } from "node:worker_threads";
import { listAdapters } from "../providers/registry.ts";

interface ProbeJob { id: string; bin?: string }

const jobs: ProbeJob[] = Array.isArray(workerData?.jobs) ? workerData.jobs : [];
const results: Array<Record<string, unknown>> = [];

for (const adapter of listAdapters()) {
  const job = jobs.find(j => j.id === adapter.id);
  if (!job) continue;
  try {
    const probe = await adapter.probe(job.bin);
    results.push({ id: adapter.id, ok: true, probe });
  } catch (error) {
    results.push({ id: adapter.id, ok: false, error: error instanceof Error ? error.message : String(error) });
  }
}

parentPort?.postMessage(results);
