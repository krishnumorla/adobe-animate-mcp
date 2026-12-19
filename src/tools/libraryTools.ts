import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import {
  LibraryPathString,
  SymbolType,
  documentName,
  frameNumber,
  layerTargetDefault1,
  sceneIndex
} from "../schemas/common.js";
import { registerBridgeTool } from "./toolUtils.js";

export function registerLibraryTools(server: McpServer): void {
  registerBridgeTool(server, "animate_list_library_items", {
    kind: "read",
    description: "List library items (full path and type), optionally inside one folder.",
    inputSchema: {
      ...documentName,
      folderPath: z.string().optional().describe('Only items inside this folder, e.g. "characters"'),
      recursive: z.boolean().optional().describe("Include sub-folders (default true)"),
      foldersOnly: z.boolean().optional().describe("Only return folders")
    }
  });

  registerBridgeTool(server, "animate_create_symbol_from_selection", {
    kind: "write",
    description: "Convert the current Stage selection into a new library symbol (select with animate_select_elements first).",
    inputSchema: {
      ...documentName,
      name: z.string().min(1),
      symbolType: SymbolType,
      registrationPoint: z
        .enum([
          "top left",
          "top center",
          "top right",
          "center left",
          "center",
          "center right",
          "bottom left",
          "bottom center",
          "bottom right"
        ])
        .optional()
        .describe("Default center")
    }
  });

  registerBridgeTool(server, "animate_create_empty_symbol", {
    kind: "write",
    description: "Create an empty movie clip, graphic or button in the library (slash path puts it in a folder).",
    inputSchema: { ...documentName, name: z.string().min(1), symbolType: SymbolType }
  });

  registerBridgeTool(server, "animate_place_library_item", {
    kind: "write",
    description:
      "Place a library item centred at x,y on a layer (default 1) and frame (default: playhead). Returns the new elementIndex.",
    inputSchema: {
      ...documentName,
      ...sceneIndex,
      ...layerTargetDefault1,
      frameNumber: frameNumber.optional(),
      libraryPath: LibraryPathString,
      x: z.number(),
      y: z.number()
    }
  });

  registerBridgeTool(server, "animate_rename_library_item", {
    kind: "write",
    description: "Rename a library item. newName is the plain name; the item stays in its folder.",
    inputSchema: {
      ...documentName,
      libraryPath: LibraryPathString,
      newName: z.string().min(1).regex(/^[^/]+$/, "newName cannot contain /")
    }
  });

  registerBridgeTool(server, "animate_delete_library_item", {
    kind: "destructive",
    description: "Delete a library item (or a folder and everything in it). Instances on Stage are removed too.",
    inputSchema: { ...documentName, libraryPath: LibraryPathString }
  });

  registerBridgeTool(server, "animate_create_library_folder", {
    kind: "write",
    description: 'Create a library folder; nested paths like "folder/sub" create missing parents.',
    inputSchema: { ...documentName, folderPath: z.string().min(1) }
  });
}
