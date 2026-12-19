import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as fs from "fs";
import * as path from "path";
import { z } from "zod";

import { ANIMATE_ALLOWED_NAMED_SCRIPTS } from "../bridge/commands.js";
import {
  evaluateBridgeHealth,
  readBridgeLogTail,
  readBridgeStatusFromDisk,
  readLatestResultFile,
  readResultFileById
} from "../bridge/protocol.js";
import { getBridgeQueueDir } from "../bridge/paths.js";
import { jsonText, registerBridgeTool, registerTool } from "./toolUtils.js";

const HELP_TEXT = `# Adobe Animate MCP

## Requirements
- Adobe Animate 2020+ with CEP extensions enabled
- Node.js 18+
- The **Adobe Animate MCP Bridge** panel open in Animate (Window > Extensions)

## How calls run
Each tool call becomes a command file in ~/Documents/animate-mcp-bridge/. The panel runs one command at a time inside Animate and writes a result file.
- Tool failures come back with isError and a message saying what to fix. Nothing is silently ignored.
- No tool opens a dialog in Animate. Save/close/export use explicit paths and modes instead.
- If a call times out before Animate starts it, the command is withdrawn and will not run later.
- Export and publish may take up to 10 minutes.

## Indexing conventions
- sceneIndex, layerIndex, frameNumber, startFrameNumber, endFrameNumber, newLayerIndex: **1-based**, as shown in Animate's UI (top layer = 1).
- elementIndex: **0-based** position in the frame's element list from animate_list_frame_elements.
- Element and drawing tools default to layer 1 when no layer is given. Destructive layer tools (rename, delete, clear frames, layer properties) require layerIndex or layerName.

## Typical workflows
- Inspect: animate_get_document_info > animate_list_layers > animate_list_frames > animate_list_frame_elements
- Animate an object: draw/place it > animate_select_elements > animate_create_symbol_from_selection > animate_insert_frame to extend the layer > animate_insert_keyframe at the end frame > animate_set_element_properties on the end keyframe > animate_create_classic_tween
- Verify visually: animate_export_frame_snapshot (PNG) at any frame
`;

function queueSnapshot(queueDir: string): {
  commandFiles: number;
  pendingCommands: number;
  runningCommands: number;
  resultFiles: number;
} {
  const snap = { commandFiles: 0, pendingCommands: 0, runningCommands: 0, resultFiles: 0 };
  try {
    if (!fs.existsSync(queueDir)) return snap;
    for (const name of fs.readdirSync(queueDir)) {
      if (!name.endsWith(".json")) continue;
      if (name.startsWith("command-")) {
        snap.commandFiles += 1;
        try {
          const parsed = JSON.parse(fs.readFileSync(path.join(queueDir, name), "utf8")) as { status?: string };
          if (parsed.status === "pending") snap.pendingCommands += 1;
          if (parsed.status === "running") snap.runningCommands += 1;
        } catch {
          /* ignore malformed */
        }
      } else if (name.startsWith("result-")) {
        snap.resultFiles += 1;
      }
    }
  } catch {
    /* ignore */
  }
  return snap;
}

export function registerDiagnosticsTools(server: McpServer): void {
  registerTool(
    server,
    "animate_bridge_status",
    {
      description:
        "Check whether the Animate bridge panel is alive (heartbeat age), how many commands are queued or running, and the recent bridge log. Call this first if other tools time out.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async () => {
      const state = readBridgeStatusFromDisk();
      const queueDir = getBridgeQueueDir();
      const health = evaluateBridgeHealth(state);
      return jsonText({
        healthy: health.healthy,
        reason: health.reason,
        lastHeartbeatISO: health.lastHeartbeatISO ?? state?.lastHeartbeatISO,
        state,
        queueDir,
        queueSnapshot: queueSnapshot(queueDir),
        logTail: readBridgeLogTail(6000)
      });
    }
  );

  registerTool(
    server,
    "animate_get_help",
    {
      description: "How this MCP works: requirements, indexing rules (1-based frames/layers/scenes) and typical workflows.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async () => jsonText(HELP_TEXT)
  );

  registerTool(
    server,
    "animate_get_results",
    {
      description:
        "Read a bridge result by commandId (e.g. after a timeout said the command was still running), or the latest result. Results are kept for 15 minutes.",
      inputSchema: {
        commandId: z.string().uuid().optional().describe("commandId from an earlier tool response")
      },
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async ({ commandId }: { commandId?: string }) => {
      if (commandId) {
        const r = readResultFileById(commandId);
        if (!r) return jsonText({ error: "No result yet (still running, never ran, or older than 15 minutes).", commandId }, true);
        return jsonText(r, r.status !== "completed");
      }
      const latest = readLatestResultFile();
      if (!latest) return jsonText({ message: "No result files found in the bridge queue directory." });
      return jsonText({ file: latest.file, result: latest.result });
    }
  );

  registerBridgeTool(server, "animate_run_named_script", {
    kind: "read",
    description:
      "Run a bundled named check inside Animate. Currently only heartbeat_smoke_test, which reports the Animate version and open document count end to end.",
    inputSchema: {
      scriptName: z.enum(ANIMATE_ALLOWED_NAMED_SCRIPTS)
    }
  });
}
