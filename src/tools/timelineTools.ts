import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { documentName, frameNumber, layerTarget, layerTargetDefault1, sceneIndex } from "../schemas/common.js";
import { registerBridgeTool } from "./toolUtils.js";

export function registerTimelineTools(server: McpServer): void {
  /* Scenes */

  registerBridgeTool(server, "animate_list_scenes", {
    kind: "read",
    description: "List scenes with 1-based sceneIndex and which one is active.",
    inputSchema: { ...documentName }
  });

  registerBridgeTool(server, "animate_add_scene", {
    kind: "write",
    description: "Add a scene after the current one and make it active.",
    inputSchema: { ...documentName, name: z.string().min(1).optional() }
  });

  registerBridgeTool(server, "animate_rename_scene", {
    kind: "write",
    description: "Rename a scene.",
    inputSchema: {
      ...documentName,
      sceneIndex: z.number().int().min(1).describe("1-based scene index"),
      newSceneName: z.string().min(1)
    }
  });

  registerBridgeTool(server, "animate_set_active_scene", {
    kind: "write",
    description: "Make a scene the active (edited) scene.",
    inputSchema: { ...documentName, sceneIndex: z.number().int().min(1).describe("1-based scene index") }
  });

  /* Layers */

  registerBridgeTool(server, "animate_list_layers", {
    kind: "read",
    description: "List layers (1-based layerIndex, top = 1) with type, visibility, lock, outline, color and frame count.",
    inputSchema: { ...documentName, ...sceneIndex }
  });

  registerBridgeTool(server, "animate_create_layer", {
    kind: "write",
    description: "Add a layer above the current layer. Returns its layerIndex.",
    inputSchema: {
      ...documentName,
      ...sceneIndex,
      name: z.string().optional(),
      layerType: z.enum(["normal", "guide", "guided", "mask", "masked", "folder"]).optional()
    }
  });

  registerBridgeTool(server, "animate_rename_layer", {
    kind: "write",
    description: "Rename a layer (layerIndex or layerName required).",
    inputSchema: { ...documentName, ...sceneIndex, ...layerTarget, newName: z.string().min(1) }
  });

  registerBridgeTool(server, "animate_reorder_layer", {
    kind: "write",
    description: "Move a layer so it ends up at newLayerIndex (1-based, top = 1). Returns its final position.",
    inputSchema: {
      ...documentName,
      ...sceneIndex,
      ...layerTarget,
      newLayerIndex: z.number().int().min(1)
    }
  });

  registerBridgeTool(server, "animate_delete_layer", {
    kind: "destructive",
    description: "Delete a layer and its content (layerIndex or layerName required). The last layer cannot be deleted.",
    inputSchema: { ...documentName, ...sceneIndex, ...layerTarget }
  });

  registerBridgeTool(server, "animate_set_layer_properties", {
    kind: "write",
    description:
      "Set visibility, lock, outline mode, outline color and/or layer parent (Animate 2020+) on a layer (layerIndex or layerName required).",
    inputSchema: {
      ...documentName,
      ...sceneIndex,
      ...layerTarget,
      visible: z.boolean().optional(),
      locked: z.boolean().optional(),
      outline: z.boolean().optional().describe("Show layer contents as outlines"),
      color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional().describe("Layer outline color #RRGGBB"),
      parentLayerIndex: z.number().int().min(1).optional().describe("1-based index of the parent layer"),
      parentAtFrameNumber: z.number().int().min(1).optional().describe("Frame where parenting applies (default 1)")
    }
  });

  /* Frames */

  registerBridgeTool(server, "animate_list_frames", {
    kind: "read",
    description:
      "List frames on a layer: keyframe flags, keyframe span, label, tween type and element count (default 30 frames, max 500).",
    inputSchema: {
      ...documentName,
      ...sceneIndex,
      ...layerTargetDefault1,
      startFrameNumber: z.number().int().min(1).optional().describe("Default 1"),
      frameCount: z.number().int().positive().max(500).optional()
    }
  });

  registerBridgeTool(server, "animate_insert_frame", {
    kind: "write",
    description: "Insert regular frames at frameNumber on one layer (default layer 1) or on all layers.",
    inputSchema: {
      ...documentName,
      ...sceneIndex,
      ...layerTargetDefault1,
      frameNumber,
      count: z.number().int().positive().optional().describe("Default 1"),
      allLayers: z.boolean().optional().describe("Insert into every layer (extends the whole timeline)")
    }
  });

  registerBridgeTool(server, "animate_insert_keyframe", {
    kind: "write",
    description: "Insert a keyframe that copies the previous content (like F6). Extends the layer if needed.",
    inputSchema: { ...documentName, ...sceneIndex, ...layerTargetDefault1, frameNumber }
  });

  registerBridgeTool(server, "animate_insert_blank_keyframe", {
    kind: "write",
    description: "Insert one or more consecutive blank keyframes starting at frameNumber (like F7).",
    inputSchema: {
      ...documentName,
      ...sceneIndex,
      ...layerTargetDefault1,
      frameNumber,
      count: z.number().int().positive().optional().describe("Default 1")
    }
  });

  registerBridgeTool(server, "animate_clear_frames", {
    kind: "destructive",
    description: "Delete the content of frames startFrameNumber..endFrameNumber (inclusive) on one layer (layer required).",
    inputSchema: {
      ...documentName,
      ...sceneIndex,
      ...layerTarget,
      startFrameNumber: z.number().int().min(1),
      endFrameNumber: z.number().int().min(1)
    }
  });

  registerBridgeTool(server, "animate_set_frame_label", {
    kind: "write",
    description: "Set a frame label, comment or anchor on the keyframe containing frameNumber. Empty label clears it.",
    inputSchema: {
      ...documentName,
      ...sceneIndex,
      ...layerTargetDefault1,
      frameNumber,
      label: z.string(),
      labelType: z.enum(["name", "comment", "anchor"]).optional().describe("Default name")
    }
  });

  registerBridgeTool(server, "animate_set_frame_action_script", {
    kind: "write",
    description:
      "Set the frame script on the keyframe containing frameNumber (ActionScript in AS3 documents, JavaScript in HTML5 Canvas documents). Replaces the existing script.",
    inputSchema: { ...documentName, ...sceneIndex, ...layerTargetDefault1, frameNumber, script: z.string() }
  });

  registerBridgeTool(server, "animate_create_classic_tween", {
    kind: "write",
    description:
      "Classic tween from the keyframe at startFrameNumber to the keyframe at endFrameNumber (both must be keyframes; insert and transform the end keyframe first).",
    inputSchema: {
      ...documentName,
      ...sceneIndex,
      ...layerTargetDefault1,
      startFrameNumber: z.number().int().min(1),
      endFrameNumber: z.number().int().min(1)
    }
  });

  registerBridgeTool(server, "animate_create_motion_tween", {
    kind: "write",
    description:
      "Motion tween span from startFrameNumber to endFrameNumber. The start keyframe must hold exactly one symbol instance or text field, and the layer must already reach endFrameNumber (use animate_insert_frame).",
    inputSchema: {
      ...documentName,
      ...sceneIndex,
      ...layerTargetDefault1,
      startFrameNumber: z.number().int().min(1),
      endFrameNumber: z.number().int().min(1)
    }
  });
}
