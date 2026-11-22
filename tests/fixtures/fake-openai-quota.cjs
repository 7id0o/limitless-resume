const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");

const port = Number(process.env.FAKE_OPENAI_PORT);
const logFile = process.env.FAKE_OPENAI_LOG;
const resetInMs = Number(process.env.FAKE_OPENAI_RESET_IN_MS || 35_000);
const resumedText = process.env.FAKE_OPENAI_MARKER || "LIMITLESS_E2E_RESUMED";

if (!port || !logFile) {
  console.error("FAKE_OPENAI_PORT and FAKE_OPENAI_LOG are required");
  process.exit(2);
}
fs.mkdirSync(path.dirname(logFile), { recursive: true });

function log(line) {
  fs.appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`);
}

let quotaUntilMs = 0;
let requestCount = 0;

function ensureQuotaWindow() {
  if (quotaUntilMs === 0) {
    quotaUntilMs = Math.ceil((Date.now() + resetInMs) / 60_000) * 60_000;
    log(`quota window reserved until ${new Date(quotaUntilMs).toISOString()} (epoch ${quotaUntilMs})`);
  }
  return quotaUntilMs;
}

function resetText(epochMs) {
  const d = new Date(epochMs);
  let h = d.getHours();
  const ampm = h >= 12 ? "PM" : "AM";
  h = h % 12 || 12;
  return `${h}:${String(d.getMinutes()).padStart(2, "0")} ${ampm}`;
}

function sendQuota(res, resetEpochSec, resetEpochMs) {
  const payload = {
    error: {
      message: `You've hit your usage limit. Try again at ${resetText(resetEpochMs)}.`,
      type: "usage_limit_reached",
      code: "usage_limit_reached",
      plan_type: "plus",
      resets_at: resetEpochSec,
      limit_window_minutes: 300,
    },
    code: "usage_limit_reached",
    type: "usage_limit_reached",
    plan_type: "plus",
    resets_at: resetEpochSec,
    limit_window_minutes: 300,
  };
  res.writeHead(429, {
    "content-type": "application/json",
    "x-codex-primary-used-percent": "100",
    "x-codex-primary-window-minutes": "300",
    "x-codex-primary-reset-at": String(resetEpochSec),
    "x-codex-secondary-used-percent": "0",
    "x-codex-secondary-window-minutes": "10080",
    "x-codex-secondary-reset-at": String(Math.floor((Date.now() + 7 * 24 * 3600 * 1000) / 1000)),
    "x-codex-limit-name": "codex",
    "x-codex-rate-limit-reached-type": "usage_limit",
  });
  res.end(JSON.stringify(payload));
}

function sendModels(res) {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({
    object: "list",
    data: [{ id: "gpt-5", object: "model", created: 0, owned_by: "mock" }],
  }));
}

function sendStream(res) {
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });
  const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);

  send({ type: "response.created", response: { id: "resp_e2e", object: "response", created_at: Math.floor(Date.now() / 1000), status: "in_progress", model: "gpt-5", output: [] } });
  send({ type: "response.output_item.added", output_index: 0, item: { id: "msg_e2e", type: "message", role: "assistant", status: "in_progress", content: [] } });
  send({ type: "response.content_part.added", item_id: "msg_e2e", output_index: 0, content_index: 0, part: { type: "output_text", text: "" } });
  send({ type: "response.output_text.delta", item_id: "msg_e2e", output_index: 0, content_index: 0, delta: resumedText });
  send({ type: "response.output_text.done", item_id: "msg_e2e", output_index: 0, content_index: 0, text: resumedText });
  send({ type: "response.content_part.done", item_id: "msg_e2e", output_index: 0, content_index: 0, part: { type: "output_text", text: resumedText } });
  send({ type: "response.output_item.done", output_index: 0, item: { id: "msg_e2e", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: resumedText }] } });
  send({
    type: "response.completed",
    response: {
      id: "resp_e2e",
      object: "response",
      created_at: Math.floor(Date.now() / 1000),
      status: "completed",
      model: "gpt-5",
      output: [{ id: "msg_e2e", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: resumedText }] }],
      usage: { input_tokens: 1, output_tokens: 5, total_tokens: 6 },
    },
  });
  res.end();
}

const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    requestCount += 1;
    const isModelCall = req.method === "POST" && req.url.startsWith("/v1/responses");
    // The resumed TUI must SEND the supervisor's continuation prompt. Recording
    // this is the protocol-level proof; screen text can be redrawn away by the
    // real TUI and is not a reliable completion signal.
    const continuation = body.includes("Continue the original unfinished task");
    log(`#${requestCount} ${req.method} ${req.url} bytes=${body.length} modelCall=${isModelCall} continuation=${continuation} body=${body.slice(0, 600)}`);

    if (req.method === "GET" && req.url.startsWith("/v1/models")) {
      log(`#${requestCount} -> 200 models`);
      sendModels(res);
      return;
    }
    if (isModelCall) {
      const until = ensureQuotaWindow();
      if (Date.now() < until) {
        log(`#${requestCount} -> 429 quota until ${new Date(until).toISOString()}`);
        sendQuota(res, Math.floor(until / 1000), until);
        return;
      }
      log(`#${requestCount} -> 200 SSE`);
      sendStream(res);
      return;
    }
    log(`#${requestCount} -> 404`);
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "not found" } }));
  });
});

server.listen(port, "127.0.0.1", () => {
  log(`fake-openai-quota listening on ${port}`);
  console.log(`fake-openai-quota listening on ${port}`);
});

process.on("SIGTERM", () => server.close(() => process.exit(0)));
