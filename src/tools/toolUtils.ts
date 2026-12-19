import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ZodRawShape } from "zod";

import type { AnimateBridgeCommandId } from "../bridge/commands.js";
import { DEFAULT_RESULT_TIMEOUT_MS, enqueueAndAwaitResult, type BridgeResultEnvelope } from "../bridge/protocol.js";

type TextContent = { type: "text"; text: string };
export type ToolResult = { content: TextContent[]; isError?: boolean };

/** Shared MCP response helper for structured JSON. */
export function jsonText(obj: unknown, isError = false): ToolResult {
  const out: ToolResult = {
    content: [{ type: "text", text: typeof obj === "string" ? obj : JSON.stringify(obj, null, 2) }]
  };
  if (isError) out.isError = true;
  return out;
}

/** Bridge errors are returned with isError so MCP clients don't treat a failure as success. */
export function bridgeResultToTool(result: BridgeResultEnvelope): ToolResult {
  return jsonText(result, result.status !== "completed");
}

export type ToolKind = "read" | "write" | "destructive";

const ANNOTATIONS: Record<ToolKind, { readOnlyHint: boolean; destructiveHint: boolean }> = {
  read: { readOnlyHint: true, destructiveHint: false },
  write: { readOnlyHint: false, destructiveHint: false },
  destructive: { readOnlyHint: false, destructiveHint: true }
};

/**
 * server.registerTool through a simplified signature. The SDK's generic inference over Zod shapes is
 * too deep for tsc (TS2589); arguments are still validated against inputSchema by the SDK at runtime.
 */
export function registerTool(
  server: McpServer,
  name: string,
  config: { description: string; inputSchema: ZodRawShape; annotations: Record<string, boolean> },
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  cb: (args: any) => Promise<ToolResult>
): void {
  const register = server.registerTool.bind(server) as unknown as (
    n: string,
    c: typeof config,
    handler: typeof cb
  ) => void;
  register(name, config, cb);
}

/**
 * Register an MCP tool that forwards its validated arguments to the Animate bridge command of the same name.
 */
export function registerBridgeTool(
  server: McpServer,
  name: AnimateBridgeCommandId,
  opts: {
    description: string;
    inputSchema: ZodRawShape;
    kind: ToolKind;
    timeoutMs?: number;
  }
): void {
  registerTool(
    server,
    name,
    {
      description: opts.description,
      inputSchema: opts.inputSchema,
      annotations: { ...ANNOTATIONS[opts.kind], openWorldHint: false }
    },
    async (args: Record<string, unknown>) =>
      bridgeResultToTool(
        await enqueueAndAwaitResult(name, args ?? {}, { timeoutMs: opts.timeoutMs ?? DEFAULT_RESULT_TIMEOUT_MS })
      )
  );
}
