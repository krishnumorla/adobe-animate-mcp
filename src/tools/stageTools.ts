import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import {
  BoundsSchema,
  HexColor,
  PointSchema,
  documentName,
  elementIndex,
  frameNumber,
  layerTargetDefault1,
  sceneIndex
} from "../schemas/common.js";
import { registerBridgeTool } from "./toolUtils.js";

/** Where drawing tools put new content. Locked, hidden and folder layers are rejected with an error. */
const drawTarget = {
  ...documentName,
  ...sceneIndex,
  ...layerTargetDefault1,
  frameNumber: frameNumber.optional().describe("1-based frame (default: current playhead)")
};

const elementTarget = {
  ...documentName,
  ...sceneIndex,
  ...layerTargetDefault1,
  frameNumber,
  elementIndex
};

export function registerStageTools(server: McpServer): void {
  registerBridgeTool(server, "animate_create_text", {
    kind: "write",
    description: "Add a static text field at x,y with optional font, size, color and alignment.",
    inputSchema: {
      ...drawTarget,
      text: z.string().min(1),
      x: z.number(),
      y: z.number(),
      width: z.number().positive().optional().describe("Default 240"),
      height: z.number().positive().optional().describe("Default 40"),
      font: z.string().optional().describe('Installed font name, e.g. "Arial"'),
      size: z.number().positive().optional().describe("Point size"),
      colorHex: HexColor.optional(),
      alignment: z.enum(["left", "center", "right", "justify"]).optional()
    }
  });

  registerBridgeTool(server, "animate_create_rectangle", {
    kind: "write",
    description: "Draw a rectangle using the current fill/stroke settings.",
    inputSchema: {
      ...drawTarget,
      bounds: BoundsSchema,
      cornerRadius: z.number().min(0).optional()
    }
  });

  registerBridgeTool(server, "animate_create_oval", {
    kind: "write",
    description: "Draw an oval inside bounds using the current fill/stroke settings.",
    inputSchema: { ...drawTarget, bounds: BoundsSchema }
  });

  registerBridgeTool(server, "animate_create_line", {
    kind: "write",
    description: "Draw a line between two points. strokeWidth applies to this line only; the toolbar setting is restored.",
    inputSchema: {
      ...drawTarget,
      from: PointSchema,
      to: PointSchema,
      strokeWidth: z.number().positive().max(200).optional()
    }
  });

  registerBridgeTool(server, "animate_set_element_properties", {
    kind: "write",
    description:
      "Change an element's transform, alpha, blend mode or instance name. Target it with frameNumber + elementIndex (+ layer, default 1), or omit frameNumber to edit the current selection (elementIndex picks within it). Invalid targets or properties return an error; nothing is changed in that case.",
    inputSchema: {
      ...documentName,
      ...sceneIndex,
      ...layerTargetDefault1,
      frameNumber: frameNumber.optional(),
      elementIndex: elementIndex.optional(),
      x: z.number().optional(),
      y: z.number().optional(),
      width: z.number().positive().optional(),
      height: z.number().positive().optional(),
      rotationDeg: z.number().optional(),
      alphaPercent: z.number().min(0).max(100).optional().describe("Symbol instances only"),
      blendMode: z
        .enum([
          "normal",
          "layer",
          "multiply",
          "screen",
          "overlay",
          "hardlight",
          "lighten",
          "darken",
          "difference",
          "add",
          "subtract",
          "invert",
          "alpha",
          "erase"
        ])
        .optional()
        .describe("Movie clip instances only"),
      name: z.string().optional().describe("Instance name (not for raw shapes)")
    }
  });

  registerBridgeTool(server, "animate_list_frame_elements", {
    kind: "read",
    description:
      "List elements on a layer (default 1) at a frame with elementIndex, type, position, size, rotation, alpha, library item, text and matrix.",
    inputSchema: {
      ...documentName,
      ...sceneIndex,
      ...layerTargetDefault1,
      frameNumber,
      includeMatrix: z.boolean().optional().describe("Default true")
    }
  });

  registerBridgeTool(server, "animate_get_element_properties", {
    kind: "read",
    description: "Read one element (same targeting as animate_list_frame_elements).",
    inputSchema: { ...elementTarget, includeMatrix: z.boolean().optional().describe("Default true") }
  });

  registerBridgeTool(server, "animate_set_filters", {
    kind: "write",
    description:
      'Replace the filters on a movie clip, button or text field. Target with frameNumber + elementIndex, or use the current selection. Filter objects use Animate\'s Filter fields, e.g. {"name":"dropShadowFilter","distance":5,"angle":45,"color":"#000000","blurX":4,"blurY":4,"strength":100,"quality":"medium"}. Pass [] to remove all filters.',
    inputSchema: {
      ...documentName,
      ...sceneIndex,
      ...layerTargetDefault1,
      frameNumber: frameNumber.optional(),
      elementIndex: elementIndex.optional(),
      filters: z.array(z.object({ name: z.string() }).passthrough())
    }
  });

  registerBridgeTool(server, "animate_select_elements", {
    kind: "write",
    description: "Select an element on the Stage (moves the playhead to that layer/frame). additive keeps the current selection.",
    inputSchema: { ...elementTarget, additive: z.boolean().optional() }
  });

  registerBridgeTool(server, "animate_delete_selection", {
    kind: "destructive",
    description: "Delete the currently selected Stage elements. Errors if nothing is selected.",
    inputSchema: { ...documentName }
  });
}
