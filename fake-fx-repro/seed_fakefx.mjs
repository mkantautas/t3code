// Usage: node seed_fakefx.mjs <path-to-t3code-checkout> <isolated-base-dir> [port]
// Seeds a synthetic 26-turn thread via T3 WebSocket RPC using the repo's built-in
// scripts/mobile-behavior/fake-fx.ts scripted provider with alternating compact and tall
// assistant replies (12 / 320 / 480 words), so upward flicks cross unmeasured rows with
// large height variance relative to LegendList's type-averaged estimates.
import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

const WORKTREE = process.argv[2];
const BASE_DIR = process.argv[3];
const PORT = process.argv[4] || "14901";

if (!WORKTREE || !BASE_DIR) {
  console.error("Usage: node seed_fakefx.mjs <t3code-checkout> <isolated-base-dir> [port]");
  process.exit(1);
}

const SERVER_DIR = path.join(WORKTREE, "apps/server");
const FAKE_FX = path.join(WORKTREE, "scripts/mobile-behavior/fake-fx.ts");
const PROJECT_DIR = path.join(path.dirname(BASE_DIR), "project");
const SETTINGS_PATH = path.join(BASE_DIR, "userdata/settings.json");

const req = createRequire(path.join(SERVER_DIR, "package.json"));
const Effect = await import(pathToFileURL(req.resolve("effect/Effect")).href);
const Layer = await import(pathToFileURL(req.resolve("effect/Layer")).href);
const { RpcClient, RpcSerialization } = await import(
  pathToFileURL(req.resolve("effect/rpc")).href
);
const { Socket } = await import(pathToFileURL(req.resolve("effect/socket")).href);
const NodeWS = await import(pathToFileURL(req.resolve("@effect/platform-node/NodeWS")).href);
const { WsRpcGroup, ORCHESTRATION_PROTOCOL_VERSION, ORCHESTRATION_PROTOCOL_HEADER } = await import(
  pathToFileURL(path.join(WORKTREE, "packages/contracts/src/index.ts")).href
);

fs.rmSync(BASE_DIR, { recursive: true, force: true });
fs.mkdirSync(path.join(BASE_DIR, "userdata"), { recursive: true });
fs.mkdirSync(path.join(BASE_DIR, "control"), { recursive: true });
fs.mkdirSync(PROJECT_DIR, { recursive: true });
if (!fs.existsSync(path.join(PROJECT_DIR, ".git"))) {
  fs.writeFileSync(path.join(PROJECT_DIR, "README.md"), "# repro\n");
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: PROJECT_DIR });
  execFileSync("git", ["add", "."], { cwd: PROJECT_DIR });
  execFileSync(
    "git",
    ["-c", "user.email=repro@example.com", "-c", "user.name=repro", "commit", "-qm", "init"],
    { cwd: PROJECT_DIR },
  );
}

const launcher = path.join(BASE_DIR, "fx");
fs.writeFileSync(
  launcher,
  `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE_FX)} "$@"\n`,
  { mode: 0o755 },
);

fs.writeFileSync(
  SETTINGS_PATH,
  JSON.stringify(
    {
      providerInstances: {
        evalbot: {
          driver: "fx",
          displayName: "Eval Bot",
          environment: [{ name: "T3_EVAL_FX_CONTROL_DIR", value: path.join(BASE_DIR, "control") }],
          config: { enabled: true, binaryPath: launcher },
        },
      },
    },
    null,
    2,
  ),
);

const env = {
  ...process.env,
  OTEL_SDK_DISABLED: "true",
  T3CODE_DEV_SEED: "0",
  T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD: "0",
};
for (const key of Object.keys(env)) {
  if (
    (key.startsWith("T3_") || key.startsWith("T3CODE_") || key === "VITE_HTTP_URL" || key === "VITE_WS_URL") &&
    key !== "T3CODE_DEV_SEED" &&
    key !== "T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD"
  ) {
    delete env[key];
  }
}

const server = spawn(
  process.execPath,
  ["src/bin.ts", "serve", "--base-dir", BASE_DIR, "--port", PORT, "--host", "127.0.0.1"],
  { cwd: SERVER_DIR, env, stdio: ["ignore", "pipe", "pipe"] },
);
server.stderr.on("data", (d) => process.stderr.write(d));

function cli(args) {
  return execFileSync(process.execPath, ["src/bin.ts", ...args, "--base-dir", BASE_DIR], {
    cwd: SERVER_DIR,
    env,
    encoding: "utf8",
    maxBuffer: 10 * 1024 * 1024,
  });
}

// 26 turns alternating compact (~60px) and tall (~900–1,400px) assistant replies.
const WORD_COUNTS = Array.from({ length: 26 }, (_, i) => (i % 3 === 0 ? 12 : i % 3 === 1 ? 320 : 480));

const origin = `http://127.0.0.1:${PORT}`;

try {
  let envInfo = null;
  for (let i = 0; i < 120; i++) {
    try {
      const res = await fetch(`${origin}/.well-known/t3/environment`);
      if (res.ok) {
        envInfo = await res.json();
        break;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  if (!envInfo) throw new Error("Server failed to start");

  const token = cli(["auth", "session", "issue", "--token-only"]).trim().split("\n").at(-1).trim();
  const headers = {
    Authorization: `Bearer ${token}`,
    [ORCHESTRATION_PROTOCOL_HEADER]: String(ORCHESTRATION_PROTOCOL_VERSION),
    "Content-Type": "application/json",
  };

  const projectId = `project:${crypto.randomUUID()}`;
  const projRes = await fetch(`${origin}/api/projects/mutate`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      type: "project.create",
      commandId: `cmd:${crypto.randomUUID()}`,
      projectId,
      title: "repro-project",
      workspaceRoot: PROJECT_DIR,
    }),
  });
  if (!projRes.ok) throw new Error(`project.create failed: ${projRes.status} ${await projRes.text()}`);

  const ticketRes = await fetch(`${origin}/api/auth/websocket-ticket`, { method: "POST", headers });
  if (!ticketRes.ok) throw new Error(`ws ticket failed: ${ticketRes.status}`);
  const { ticket } = await ticketRes.json();

  await new Promise((r) => setTimeout(r, 3000));

  const wsUrl = `ws://127.0.0.1:${PORT}/ws?orchestrationProtocol=${ORCHESTRATION_PROTOCOL_VERSION}&wsTicket=${encodeURIComponent(ticket)}`;
  const threadId = `thread:${crypto.randomUUID()}`;

  const program = Effect.scoped(
    Effect.gen(function* () {
      const protocol = yield* Layer.build(
        RpcClient.layerProtocolSocket().pipe(
          Layer.provide(Socket.layerWebSocket(wsUrl)),
          Layer.provide(RpcSerialization.layerJson),
          Layer.provide(NodeWS.layerWebSocketConstructor),
        ),
      );
      const client = yield* RpcClient.make(WsRpcGroup).pipe(Effect.provideContext(protocol));

      const waitSettled = (expectedRuns) =>
        Effect.gen(function* () {
          for (let i = 0; i < 300; i++) {
            const proj = yield* client["orchestration.getThreadProjection"]({ threadId });
            if (
              proj.runs.length >= expectedRuns &&
              proj.runs.every((r) => ["completed", "failed", "interrupted", "cancelled"].includes(r.status))
            ) {
              return;
            }
            yield* Effect.sleep("150 millis");
          }
          throw new Error(`Timed out waiting for ${expectedRuns} runs to settle`);
        });

      const promptFor = (idx) =>
        `Section ${String(idx + 1).padStart(2, "0")}: generate reply [[eval:stream:${WORD_COUNTS[idx]}:0]]`;

      for (let attempt = 0; attempt < 20; attempt++) {
        const res = yield* client["orchestration.launchThread"]({
          commandId: `cmd:${crypto.randomUUID()}`,
          threadId,
          projectId,
          title: "iOS Long Assistant Repro",
          modelSelection: { instanceId: "evalbot", model: "eval/scripted" },
          runtimeMode: "full-access",
          interactionMode: "default",
          workspaceStrategy: { type: "root" },
          initialMessage: { text: promptFor(0), attachments: [] },
        }).pipe(Effect.exit);
        if (res._tag === "Success") break;
        if (attempt === 19) return yield* Effect.failCause(res.cause);
        yield* Effect.sleep("1 second");
      }
      yield* waitSettled(1);

      for (let i = 1; i < WORD_COUNTS.length; i++) {
        yield* client["orchestration.dispatchCommand"]({
          type: "message.dispatch",
          commandId: `cmd:${crypto.randomUUID()}`,
          threadId,
          messageId: `msg:${crypto.randomUUID()}`,
          text: promptFor(i),
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* waitSettled(i + 1);
      }
    }),
  );

  await Effect.runPromise(program);
  console.log(`THREAD_URL=${origin}/${envInfo.environmentId}/${encodeURIComponent(threadId)}`);
} finally {
  server.kill("SIGTERM");
}
