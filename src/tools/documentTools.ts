import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { LONG_RESULT_TIMEOUT_MS } from "../bridge/protocol.js";
import { AbsolutePath, HexColor, documentName, frameNumber, sceneIndex } from "../schemas/common.js";
import { registerBridgeTool } from "./toolUtils.js";

export function registerDocumentTools(server: McpServer): void {
  registerBridgeTool(server, "animate_list_documents", {
    kind: "read",
    description: "List documents open in Animate with size, frame rate, type, save path and which one is active.",
    inputSchema: {}
  });

  registerBridgeTool(server, "animate_get_document_info", {
    kind: "read",
    description:
      "Get a document's size, frame rate, background, type, scenes (with layer and frame counts), active scene, playhead and selection count.",
    inputSchema: { ...documentName }
  });

  registerBridgeTool(server, "animate_create_document", {
    kind: "write",
    description: "Create a new document and make it active.",
    inputSchema: {
      documentType: z
        .enum(["htmlcanvas", "timeline"])
        .optional()
        .describe('"htmlcanvas" = HTML5 Canvas (default), "timeline" = ActionScript 3.0'),
      width: z.number().int().positive().optional(),
      height: z.number().int().positive().optional(),
      frameRate: z.number().positive().optional(),
      backgroundColorHex: HexColor.optional()
    }
  });

  registerBridgeTool(server, "animate_open_document", {
    kind: "write",
    description:
      "Open an .fla/.xfl file. Fails with an error (instead of a dialog) if the file does not exist. If the file needs fonts that aren't installed, Animate may still show its own missing-font dialog.",
    inputSchema: {
      filePathPlatform: AbsolutePath.optional().describe("Absolute path to the .fla"),
      fileUri: z.string().startsWith("file:").optional().describe("file:/// URI (alternative to filePathPlatform)")
    }
  });

  registerBridgeTool(server, "animate_save_document", {
    kind: "write",
    description:
      "Save a document. Never shows a dialog: a never-saved document needs saveAsPlatformPath, otherwise it saves in place.",
    inputSchema: {
      ...documentName,
      saveAsPlatformPath: AbsolutePath.optional().describe("Absolute path ending in .fla for Save As")
    }
  });

  registerBridgeTool(server, "animate_close_document", {
    kind: "destructive",
    description:
      'Close a document without any prompt. mode "save" (default) saves first and errors for never-saved documents; mode "discard" closes and throws away unsaved changes.',
    inputSchema: {
      ...documentName,
      mode: z.enum(["save", "discard"]).optional()
    }
  });

  registerBridgeTool(server, "animate_publish_document", {
    kind: "write",
    timeoutMs: LONG_RESULT_TIMEOUT_MS,
    description: "Publish with the document's current Publish Settings. The document must have been saved.",
    inputSchema: { ...documentName }
  });

  registerBridgeTool(server, "animate_export_document", {
    kind: "write",
    timeoutMs: LONG_RESULT_TIMEOUT_MS,
    description:
      "Export without dialogs using current export settings. PNG/SVG: the current frame, or every frame as numbered files with allFrames. SWF: ActionScript 3.0 documents only. VIDEO: records the main timeline (no Media Encoder). Missing output folders are created.",
    inputSchema: {
      ...documentName,
      format: z.enum(["PNG", "SVG", "SWF", "VIDEO"]),
      outputPathPlatform: AbsolutePath.describe("Absolute output file path"),
      allFrames: z.boolean().optional().describe("PNG/SVG only: export every frame (default: current frame only)"),
      frameCount: z.number().int().positive().optional().describe("VIDEO only: frames to record (default: all)"),
      transparent: z.boolean().optional().describe("VIDEO only: transparent background")
    }
  });

  registerBridgeTool(server, "animate_export_frame_snapshot", {
    kind: "write",
    timeoutMs: LONG_RESULT_TIMEOUT_MS,
    description:
      "Export one PNG or SVG image of the Stage at a scene frame, then restore the previous scene and playhead. Confirms the file was written.",
    inputSchema: {
      ...documentName,
      ...sceneIndex,
      frameNumber,
      outputPathPlatform: AbsolutePath.describe("Absolute path for the output image (.png/.svg added if missing)"),
      format: z.enum(["PNG", "SVG"]).optional().describe("Default PNG")
    }
  });
}
