import { z } from "zod";

/**
 * Shared argument shapes. Every index in the public API is 1-based (scenes, layers, frames)
 * except elementIndex, which is the 0-based position in a frame's element list
 * as returned by animate_list_frame_elements.
 */

export const documentName = {
  documentName: z
    .string()
    .optional()
    .describe("Open document name (e.g. \"intro.fla\" or \"intro\"); defaults to the active document")
};

export const sceneIndex = {
  sceneIndex: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe("1-based scene index (Scenes panel order); defaults to the active scene. Switches the active scene.")
};

export const layerTarget = {
  layerIndex: z.number().int().min(1).optional().describe("1-based layer index, top layer = 1"),
  layerName: z.string().optional().describe("Layer name (used instead of layerIndex when given)")
};

export const layerTargetDefault1 = {
  layerIndex: z.number().int().min(1).optional().describe("1-based layer index, top layer = 1 (default 1)"),
  layerName: z.string().optional().describe("Layer name (used instead of layerIndex when given)")
};

export const frameNumber = z.number().int().min(1).describe("1-based frame number as shown on the timeline");

export const elementIndex = z
  .number()
  .int()
  .min(0)
  .describe("0-based index into the frame's elements, from animate_list_frame_elements");

export const PointSchema = z.object({ x: z.number(), y: z.number() });

export const BoundsSchema = z
  .object({
    left: z.number(),
    top: z.number(),
    right: z.number(),
    bottom: z.number()
  })
  .describe("Stage pixels; right > left and bottom > top");

export const HexColor = z.string().regex(/^#[0-9a-fA-F]{6}$/, "Use #RRGGBB");

export const LibraryPathString = z
  .string()
  .min(1)
  .describe('Library path separated by slashes, e.g. "folder/subfolder/SymbolName"');

export const AbsolutePath = z
  .string()
  .min(1)
  .refine((p) => p.startsWith("/") || /^[A-Za-z]:[\\/]/.test(p) || p.startsWith("\\\\"), {
    message: "Must be an absolute path"
  });

export const SymbolType = z.enum(["movie clip", "graphic", "button"]);
