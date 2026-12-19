import { randomUUID } from "crypto";
import * as fs from "fs";
import * as path from "path";

import { assertAllowedAnimateCommand } from "./commands.js";
import {
  ANIMATE_BRIDGE_DIR_NAME,
  commandFilePath,
  getBridgeQueueDir,
  logFilePath,
  resultFilePath,
  stateFilePath
} from "./paths.js";

export const PROTOCOL_VERSION = 1 as const;

export type BridgeCommandEnvelope = {
  protocolVersion: number;
  commandId: string;
  command: string;
  args: Record<string, unknown>;
  createdAt: string;
  /** Epoch ms; the bridge runs the oldest pending command first. */
  createdAtMs: number;
  /** Epoch ms after which the bridge must not start this command (the client has stopped waiting). */
  expiresAtMs: number;
  status: "pending" | "running" | "completed" | "error";
};

export type BridgeResultEnvelope =
  | {
      protocolVersion: number;
      commandId: string;
      command: string;
      status: "completed";
      data: unknown;
      error: null;
      startedAt: string | null;
      completedAt: string;
    }
  | {
      protocolVersion: number;
      commandId: string;
      command: string;
      status: "error";
      data: null;
      error: { message: string; detail?: unknown };
      startedAt: string | null;
      completedAt: string;
    };

export type BridgeHeartbeatState = {
  protocolVersion: number;
  lastHeartbeatISO: string;
  animateBridgeVersion?: string;
  animateVersion?: string;
  bridgePanelActive?: boolean;
  lastCommandExecuted?: string | null;
  extensionRootHintFromPanel?: string;
  bridgeJsflUriHintFromPanel?: string;
  bridgeJsflPlatformPathHintFromPanel?: string;
  bridgeQueueRootPlatformHintFromPanel?: string;
  notes?: string;
};

export const DEFAULT_RESULT_TIMEOUT_MS = 120_000;
/** Long-running commands (export, publish) get this much time. */
export const LONG_RESULT_TIMEOUT_MS = 600_000;
/** Commands are expired this long before the client gives up, so Animate never starts work nobody is waiting for. */
const EXPIRY_MARGIN_MS = 3_000;
/** Result files are kept this long so animate_get_results can still read them. */
const RESULT_RETENTION_MS = 15 * 60_000;
/** Leftover non-pending command files (from older bridge versions or crashes) are removed after this. */
const STALE_COMMAND_MS = 60 * 60_000;
const STALE_TMP_MS = 10 * 60_000;
const HEARTBEAT_STALE_MS = 45_000;

function tryReadJsonFile<T>(filePath: string): T | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, "utf8");
    if (!raw.trim()) return null;
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

/** Write via temp file + rename so the bridge never reads a half-written command. */
function writeFileAtomic(filePath: string, text: string): void {
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, "utf8");
  fs.renameSync(tmp, filePath);
}

function safeUnlink(filePath: string): void {
  try {
    fs.unlinkSync(filePath);
  } catch {
    /* already gone */
  }
}

/**
 * Keeps the bridge folder small so the panel's polling stays cheap:
 * - result files older than RESULT_RETENTION_MS
 * - pending command files whose expiry passed (their client is gone)
 * - non-pending command files older than STALE_COMMAND_MS
 * - temp files older than STALE_TMP_MS
 * Pending commands that are still within their expiry are never touched.
 */
export function pruneStaleQueueFiles(queueDir: string, now = Date.now()): void {
  let names: string[];
  try {
    if (!fs.existsSync(queueDir)) return;
    names = fs.readdirSync(queueDir);
  } catch {
    return;
  }
  for (const name of names) {
    const full = path.join(queueDir, name);
    try {
      const age = now - fs.statSync(full).mtimeMs;
      if (name.endsWith(".tmp")) {
        if (age > STALE_TMP_MS) safeUnlink(full);
      } else if (name.startsWith("result-") && name.endsWith(".json")) {
        if (age > RESULT_RETENTION_MS) safeUnlink(full);
      } else if (name.startsWith("command-") && name.endsWith(".json")) {
        const env = tryReadJsonFile<Partial<BridgeCommandEnvelope>>(full);
        if (!env) {
          if (age > STALE_TMP_MS) safeUnlink(full);
        } else if (env.status === "pending") {
          const expires = typeof env.expiresAtMs === "number" ? env.expiresAtMs : undefined;
          if (expires !== undefined ? now > expires + 60_000 : age > STALE_COMMAND_MS) safeUnlink(full);
        } else if (age > STALE_COMMAND_MS) {
          safeUnlink(full);
        }
      }
    } catch {
      /* ignore single file failures */
    }
  }
}

export function enqueueCommand(
  command: string,
  args: Record<string, unknown> = {},
  options?: { queueDir?: string; timeoutMs?: number }
): { commandId: string; commandFile: string; envelope: BridgeCommandEnvelope } {
  assertAllowedAnimateCommand(command);
  const queueDir = options?.queueDir ?? getBridgeQueueDir();
  fs.mkdirSync(queueDir, { recursive: true });
  pruneStaleQueueFiles(queueDir);

  const timeoutMs = options?.timeoutMs ?? DEFAULT_RESULT_TIMEOUT_MS;
  const now = Date.now();
  const commandId = randomUUID();
  const envelope: BridgeCommandEnvelope = {
    protocolVersion: PROTOCOL_VERSION,
    commandId,
    command,
    args,
    createdAt: new Date(now).toISOString(),
    createdAtMs: now,
    expiresAtMs: now + Math.max(1_000, timeoutMs - EXPIRY_MARGIN_MS),
    status: "pending"
  };

  const commandFile = commandFilePath(queueDir, commandId);
  writeFileAtomic(commandFile, JSON.stringify(envelope, null, 2));
  return { commandId, commandFile, envelope };
}

function errorEnvelope(
  commandId: string,
  command: string,
  message: string,
  detail?: unknown
): BridgeResultEnvelope {
  return {
    protocolVersion: PROTOCOL_VERSION,
    commandId,
    command,
    status: "error",
    data: null,
    error: detail === undefined ? { message } : { message, detail },
    startedAt: null,
    completedAt: new Date().toISOString()
  };
}

/** Polls until result-{id}.json exists and parses as a result for this command, or the deadline passes. */
async function pollForResult(
  resultPath: string,
  commandId: string,
  deadline: number,
  pollMs: number
): Promise<BridgeResultEnvelope | null> {
  for (;;) {
    const parsed = tryReadJsonFile<BridgeResultEnvelope>(resultPath);
    // A file that is still being written fails to parse; keep polling instead of failing.
    if (parsed && parsed.commandId === commandId && (parsed.status === "completed" || parsed.status === "error")) {
      return parsed;
    }
    if (Date.now() >= deadline) return null;
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

/**
 * Writes a command file and waits for the bridge's result.
 * On timeout, a command that never started is withdrawn so it cannot run later by surprise.
 */
export async function enqueueAndAwaitResult(
  command: string,
  args: Record<string, unknown>,
  opts?: { timeoutMs?: number; pollMs?: number; queueDir?: string }
): Promise<BridgeResultEnvelope> {
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_RESULT_TIMEOUT_MS;
  const pollMs = opts?.pollMs ?? 150;
  const queueDir = opts?.queueDir ?? getBridgeQueueDir();

  const { commandId, commandFile } = enqueueCommand(command, args, { queueDir, timeoutMs });
  const resultPath = resultFilePath(queueDir, commandId);

  const result = await pollForResult(resultPath, commandId, Date.now() + timeoutMs, pollMs);
  if (result) {
    safeUnlink(commandFile);
    return result;
  }

  // Timed out. Withdraw the command if Animate never picked it up.
  const env = tryReadJsonFile<BridgeCommandEnvelope>(commandFile);
  let state: "not-started" | "running" | "unknown" = "unknown";
  if (env?.status === "pending") {
    safeUnlink(commandFile);
    state = "not-started";
  } else if (env?.status === "running") {
    state = "running";
  }

  // The bridge may have finished in the instant between the last poll and now.
  const late = tryReadJsonFile<BridgeResultEnvelope>(resultPath);
  if (late && late.commandId === commandId) return late;

  const message =
    state === "running"
      ? `Animate is still running this command after ${Math.round(timeoutMs / 1000)}s. Call animate_get_results with this commandId later to read the outcome; do not resend it.`
      : `Timed out after ${Math.round(timeoutMs / 1000)}s waiting for Animate. The command was withdrawn and will not run.`;
  return errorEnvelope(commandId, command, message, {
    commandId,
    commandState: state,
    hint: `Check animate_bridge_status. Animate must be open with Window > Extensions > Adobe Animate MCP Bridge visible, and no modal dialog open. Queue: ~/Documents/${ANIMATE_BRIDGE_DIR_NAME}/`,
    queueDir
  });
}

export function readBridgeStatusFromDisk(): BridgeHeartbeatState | null {
  return tryReadJsonFile<BridgeHeartbeatState>(stateFilePath(getBridgeQueueDir()));
}

/** Interprets whether the panel looks healthy from state.json age. */
export function evaluateBridgeHealth(state: BridgeHeartbeatState | null): {
  healthy: boolean;
  reason?: string;
  lastHeartbeatISO?: string;
} {
  if (!state || !state.lastHeartbeatISO) {
    return {
      healthy: false,
      reason:
        "No state.json from the Animate CEP bridge. Install the extension and open Window > Extensions > Adobe Animate MCP Bridge."
    };
  }
  const t = Date.parse(state.lastHeartbeatISO);
  if (Number.isNaN(t)) {
    return { healthy: false, reason: "state.json has invalid lastHeartbeatISO." };
  }
  const ageMs = Date.now() - t;
  if (ageMs > HEARTBEAT_STALE_MS) {
    return {
      healthy: false,
      reason: `Last heartbeat is stale (${Math.round(ageMs / 1000)}s ago; expected < ${HEARTBEAT_STALE_MS / 1000}s). The panel may be closed, Animate may be busy with a long export, or a dialog may be open in Animate.`,
      lastHeartbeatISO: state.lastHeartbeatISO
    };
  }
  return { healthy: true, lastHeartbeatISO: state.lastHeartbeatISO };
}

export function readResultFileById(commandId: string): BridgeResultEnvelope | null {
  return tryReadJsonFile<BridgeResultEnvelope>(resultFilePath(getBridgeQueueDir(), commandId));
}

export function readLatestResultFile(): { file: string; result: BridgeResultEnvelope } | null {
  const queueDir = getBridgeQueueDir();
  if (!fs.existsSync(queueDir)) return null;
  const candidates = fs
    .readdirSync(queueDir)
    .filter((n) => n.startsWith("result-") && n.endsWith(".json"))
    .map((n) => {
      const full = path.join(queueDir, n);
      try {
        return { full, mtime: fs.statSync(full).mtimeMs };
      } catch {
        return null;
      }
    })
    .filter((x): x is { full: string; mtime: number } => x !== null)
    .sort((a, b) => b.mtime - a.mtime);
  const top = candidates[0];
  if (!top) return null;
  const parsed = tryReadJsonFile<BridgeResultEnvelope>(top.full);
  return parsed ? { file: top.full, result: parsed } : null;
}

export function readBridgeLogTail(maxBytes = 16_384): string | null {
  const p = logFilePath(getBridgeQueueDir());
  if (!fs.existsSync(p)) return null;
  try {
    const buf = fs.readFileSync(p);
    return (buf.length <= maxBytes ? buf : buf.subarray(buf.length - maxBytes)).toString("utf8");
  } catch {
    return null;
  }
}
