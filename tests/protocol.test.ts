import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import {
  enqueueAndAwaitResult,
  enqueueCommand,
  evaluateBridgeHealth,
  pruneStaleQueueFiles,
  type BridgeHeartbeatState
} from "../src/bridge/protocol.js";

describe("bridge protocol", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "animate-mcp-proto-"));
  });

  afterEach(() => {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });

  it("enqueueCommand writes a pending envelope", () => {
    const { commandId, commandFile } = enqueueCommand(
      "animate_bridge_status",
      {},
      { queueDir: tmpDir }
    );
    assert.match(commandId, /^[0-9a-f-]{36}$/i);
    assert.equal(commandFile, path.join(tmpDir, `command-${commandId}.json`));
    const raw = fs.readFileSync(commandFile, "utf8");
    const env = JSON.parse(raw) as { status: string; command: string };
    assert.equal(env.status, "pending");
    assert.equal(env.command, "animate_bridge_status");
  });

  it("pruneStaleQueueFiles keeps fresh files and live pending commands", () => {
    const now = Date.now();
    const ago = (ms: number) => new Date(now - ms);
    const write = (name: string, body: unknown, ageMs: number) => {
      const p = path.join(tmpDir, name);
      fs.writeFileSync(p, typeof body === "string" ? body : JSON.stringify(body), "utf8");
      fs.utimesSync(p, ago(ageMs), ago(ageMs));
      return p;
    };
    const oldResult = write("result-old.json", {}, 20 * 60_000);
    const freshResult = write("result-fresh.json", {}, 60_000);
    const livePending = write("command-live.json", { status: "pending", expiresAtMs: now + 60_000 }, 30 * 60_000);
    const orphanPending = write("command-orphan.json", { status: "pending", expiresAtMs: now - 5 * 60_000 }, 6 * 60_000);
    const oldRunning = write("command-old-running.json", { status: "running" }, 2 * 60 * 60_000);
    const oldTmp = write("command-x.json.123.tmp", "{", 20 * 60_000);

    pruneStaleQueueFiles(tmpDir, now);

    assert.equal(fs.existsSync(oldResult), false);
    assert.equal(fs.existsSync(freshResult), true);
    assert.equal(fs.existsSync(livePending), true, "pending command inside its expiry must survive");
    assert.equal(fs.existsSync(orphanPending), false);
    assert.equal(fs.existsSync(oldRunning), false);
    assert.equal(fs.existsSync(oldTmp), false);
  });

  it("enqueueCommand sets createdAtMs/expiresAtMs before the client deadline and leaves no temp file", () => {
    const before = Date.now();
    const { envelope } = enqueueCommand("animate_list_layers", {}, { queueDir: tmpDir, timeoutMs: 10_000 });
    assert.ok(envelope.createdAtMs >= before);
    assert.ok(envelope.expiresAtMs > envelope.createdAtMs);
    assert.ok(envelope.expiresAtMs < envelope.createdAtMs + 10_000);
    assert.deepEqual(
      fs.readdirSync(tmpDir).filter((n) => n.endsWith(".tmp")),
      []
    );
  });

  it("enqueueAndAwaitResult withdraws a command that never started", async () => {
    const r = await enqueueAndAwaitResult("animate_list_layers", {}, { queueDir: tmpDir, timeoutMs: 400, pollMs: 50 });
    assert.equal(r.status, "error");
    assert.match(String(r.error?.message), /withdrawn and will not run/);
    assert.deepEqual(fs.readdirSync(tmpDir).filter((n) => n.startsWith("command-")), []);
  });

  it("enqueueAndAwaitResult keeps polling past a half-written result", async () => {
    const pending = enqueueAndAwaitResult("animate_list_layers", {}, { queueDir: tmpDir, timeoutMs: 3_000, pollMs: 30 });
    await new Promise((r) => setTimeout(r, 60));
    const cmd = fs.readdirSync(tmpDir).find((n) => n.startsWith("command-"))!;
    const id = cmd.slice("command-".length, -".json".length);
    const resultPath = path.join(tmpDir, `result-${id}.json`);
    fs.writeFileSync(resultPath, '{"protocolVersion":1,"commandId":"' + id, "utf8"); // truncated
    await new Promise((r) => setTimeout(r, 120));
    fs.writeFileSync(
      resultPath,
      JSON.stringify({ protocolVersion: 1, commandId: id, command: "animate_list_layers", status: "completed", data: { ok: 1 }, error: null, startedAt: null, completedAt: new Date().toISOString() }),
      "utf8"
    );
    const r = await pending;
    assert.equal(r.status, "completed");
    assert.equal(fs.existsSync(path.join(tmpDir, cmd)), false, "command file removed after result");
  });

  it("enqueueAndAwaitResult reports a still-running command without withdrawing it", async () => {
    const pending = enqueueAndAwaitResult("animate_publish_document", {}, { queueDir: tmpDir, timeoutMs: 500, pollMs: 30 });
    await new Promise((r) => setTimeout(r, 60));
    const cmd = fs.readdirSync(tmpDir).find((n) => n.startsWith("command-"))!;
    const p = path.join(tmpDir, cmd);
    const env = JSON.parse(fs.readFileSync(p, "utf8"));
    env.status = "running";
    fs.writeFileSync(p, JSON.stringify(env), "utf8");
    const r = await pending;
    assert.equal(r.status, "error");
    assert.match(String(r.error?.message), /still running/);
    assert.equal(fs.existsSync(p), true);
  });

  it("evaluateBridgeHealth accepts a recent ISO-8601 lastHeartbeatISO", () => {
    const now = new Date().toISOString();
    const r = evaluateBridgeHealth({
      protocolVersion: 1,
      lastHeartbeatISO: now
    } as BridgeHeartbeatState);
    assert.equal(r.healthy, true);
  });

  it("enqueueCommand accepts animate_list_frame_elements", () => {
    const { commandFile } = enqueueCommand(
      "animate_list_frame_elements",
      { frameNumber: 1 },
      { queueDir: tmpDir }
    );
    const raw = fs.readFileSync(commandFile, "utf8");
    const env = JSON.parse(raw) as { command: string };
    assert.equal(env.command, "animate_list_frame_elements");
  });

  it("enqueueCommand accepts animate_export_frame_snapshot", () => {
    const { commandFile } = enqueueCommand(
      "animate_export_frame_snapshot",
      { frameNumber: 1, outputPathPlatform: "/tmp/frame.png", format: "PNG" },
      { queueDir: tmpDir }
    );
    const raw = fs.readFileSync(commandFile, "utf8");
    const env = JSON.parse(raw) as { command: string };
    assert.equal(env.command, "animate_export_frame_snapshot");
  });

  it("enqueueCommand rejects unknown bridge commands", () => {
    assert.throws(
      () => enqueueCommand("animate_nonexistent_command", {}, { queueDir: tmpDir }),
      /Invalid bridge command/
    );
  });

  it("evaluateBridgeHealth rejects millis-only lastHeartbeatISO (JSFL fallback bug)", () => {
    const r = evaluateBridgeHealth({
      protocolVersion: 1,
      lastHeartbeatISO: "1777494010326"
    } as BridgeHeartbeatState);
    assert.equal(r.healthy, false);
    assert.match(String(r.reason), /invalid lastHeartbeatISO/);
  });
});
