# Performance

Measured on the reference Windows 11 machine on 2026-11-20. These are observations, not guarantees. Antivirus, storage and Node minor versions materially affect cold start and SQLite latency.

## Method

| Metric | Method |
|---|---|
| CLI cold start | 12 `node bin/limitless.mjs --version` processes; first discarded; median and p90 over 11 |
| Store writes | 500 sessions × (create + append event + terminal update) = 1,500 transactions on a fresh WAL database |
| Health API | 25 sequential authenticated loopback requests to a daemon with 41 persisted sessions; first discarded |
| Provider diagnostics | One authenticated `/api/providers` request probing four installed CLIs |
| UI bundle | Built `ui/app.js` and `ui/app.css` byte size |
| Daemon idle | `Get-Process` working set and CPU over a 5-second window |
| Desktop | Tauri release build and NSIS bundle |

## Results

| Metric | Value |
|---|---|
| CLI cold start, median | **245.6 ms** |
| CLI cold start, p90 | **276.9 ms** |
| CLI cold start, range | 236.2–278.3 ms |
| Store operations | 1,500 transactions |
| Store total | **913.1 ms** |
| Store throughput | **~1,643 transactions/s** |
| `GET /api/health` median | **1.31 ms** |
| `GET /api/health` p95 | **3.03 ms** |
| Health range | 1.10–4.39 ms |
| Provider diagnostics (4 CLIs) | **5.15 s** |
| UI JavaScript | **87,245 bytes** minified |
| UI CSS | **53,420 bytes** |
| Daemon working set | **59.4 MiB** |
| Daemon idle CPU | **0.00%** over the sample |
| Desktop shell exe | **7.91 MiB** |
| NSIS installer | **1.86 MiB** |
| Tauri release build | ~2 min 01 s |

## Interpretation

- The daemon does **not** poll providers. Waiting sessions hold a timer, so idle CPU was effectively zero.
- Health reads are low-millisecond because they are local SQLite probes. The database reports its own responsive time in the payload.
- Provider diagnostics are deliberately slower: each installed CLI is version-probed. This is a user-triggered endpoint, not a status stream. The UI loads the page progressively and shows a loading state; it does not poll diagnostics.
- SQLite throughput is transaction-bound. Each operation is durably committed with `BEGIN IMMEDIATE` and WAL; throughput is not representative of bulk import.
- The UI is a single minified JS file plus one stylesheet. It has no web-font download and no icon-font dependency; the SVG icon set is inline.
- The desktop bundle is small because the webview is system-provided and the application carries no Chromium runtime.

## Not measured

- Provider network latency or model response time (vendor-dependent).
- Live quota-window delivery latency beyond the local clock (provider-dependent).
- Battery impact, memory under many simultaneous PTYs, or multi-day leak behaviour.
- Signed-installer verification time.

Re-measure with new Node/provider versions before making comparative claims. Do not describe these numbers as benchmarks against another machine.
