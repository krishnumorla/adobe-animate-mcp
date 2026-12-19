/**
 * Runs the real src/host/bridge.jsfl against an in-memory Animate mock, through the same file
 * queue the MCP server uses (enqueueAndAwaitResult -> command file -> pollOnePendingCommand -> result file).
 * The mock throws "DIALOG: ..." for any call that would open a modal dialog in real Animate.
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { enqueueAndAwaitResult, type BridgeResultEnvelope } from "../src/bridge/protocol.js";
import { Layer, instance, loadBridge, shape } from "./helpers/animateMock.js";

const JSFL = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "host", "bridge.jsfl");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let queueDir: string;
let outDir: string;
let bridge: ReturnType<typeof loadBridge>;
let panelCtx: string;
const seenResults: BridgeResultEnvelope[] = [];

/** Enqueue like the MCP server and pump the bridge like the CEP panel, one call at a time. */
async function call(command: string, args: Record<string, unknown> = {}): Promise<BridgeResultEnvelope> {
  let done = false;
  const p = enqueueAndAwaitResult(command, args, { queueDir, timeoutMs: 5_000, pollMs: 5 }).finally(() => {
    done = true;
  });
  while (!done) {
    bridge.ctx.pollOnePendingCommand(panelCtx);
    await sleep(5);
  }
  const r = await p;
  seenResults.push(r);
  return r;
}

async function ok(command: string, args: Record<string, unknown> = {}): Promise<any> {
  const r = await call(command, args);
  assert.equal(r.status, "completed", `${command} failed: ${JSON.stringify(r.error)}`);
  return r.data;
}

async function fails(command: string, args: Record<string, unknown>, re: RegExp): Promise<string> {
  const r = await call(command, args);
  assert.equal(r.status, "error", `${command} should fail but returned ${JSON.stringify(r.data)}`);
  const msg = String(r.error?.message);
  assert.doesNotMatch(msg, /DIALOG/, `${command} would have opened a dialog: ${msg}`);
  assert.match(msg, re);
  return msg;
}

function newDoc(type = "htmlcanvas") {
  return bridge.fl.createDocument(type);
}

beforeEach(() => {
  queueDir = fs.mkdtempSync(path.join(os.tmpdir(), "animate-bridge-q-"));
  outDir = fs.mkdtempSync(path.join(os.tmpdir(), "animate-bridge-out-"));
  bridge = loadBridge(JSFL);
  panelCtx = JSON.stringify({ bridgeQueueRootPlatform: queueDir });
});

afterEach(() => {
  fs.rmSync(queueDir, { recursive: true, force: true });
  fs.rmSync(outDir, { recursive: true, force: true });
  for (const r of seenResults) {
    assert.doesNotMatch(String(r.error?.message ?? ""), /DIALOG/, `${r.command} hit a dialog`);
  }
  seenResults.length = 0;
});

describe("bridge.jsfl static checks", () => {
  it("never calls alert/confirm/prompt/fl.trace", () => {
    const src = fs.readFileSync(JSFL, "utf8").replace(/\/\/.*$/gm, "");
    assert.doesNotMatch(src, /\balert\s*\(|\bconfirm\s*\(|\bprompt\s*\(|fl\.trace\s*\(/);
  });

  it("routes exactly the commands the server allows", async () => {
    const { ANIMATE_BRIDGE_COMMAND_IDS } = await import("../src/bridge/commands.js");
    const routed = Object.keys(bridge.ctx.COMMANDS).sort();
    const node = ANIMATE_BRIDGE_COMMAND_IDS.filter(
      (c: string) => !["animate_bridge_status", "animate_get_help", "animate_get_results"].includes(c)
    ).sort();
    assert.deepEqual(routed, node);
  });
});

describe("queue handling", () => {
  it("heartbeat writes a healthy state.json", () => {
    bridge.ctx.heartbeat(panelCtx);
    const st = JSON.parse(fs.readFileSync(path.join(queueDir, "state.json"), "utf8"));
    assert.match(st.lastHeartbeatISO, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    assert.equal(st.animateBridgeVersion, "1.1.0");
  });

  it("deletes command files after running and disables the idle warning only while running", async () => {
    newDoc();
    await ok("animate_list_layers");
    assert.deepEqual(fs.readdirSync(queueDir).filter((n) => n.startsWith("command-")), []);
    assert.deepEqual(bridge.fl.idleCalls, [false, true]);
  });

  it("a corrupt command file does not block later commands", async () => {
    newDoc();
    fs.writeFileSync(path.join(queueDir, "command-00000000-bad.json"), "{not json");
    const data = await ok("animate_list_layers");
    assert.equal(data.layers.length, 1);
    assert.equal(fs.existsSync(path.join(queueDir, "command-00000000-bad.json")), false);
  });

  it("expired commands are not executed", () => {
    const doc = newDoc();
    const env = {
      protocolVersion: 1,
      commandId: "11111111-1111-1111-1111-111111111111",
      command: "animate_add_scene",
      args: {},
      createdAt: new Date().toISOString(),
      createdAtMs: Date.now() - 10_000,
      expiresAtMs: Date.now() - 1_000,
      status: "pending"
    };
    fs.writeFileSync(path.join(queueDir, `command-${env.commandId}.json`), JSON.stringify(env));
    assert.equal(bridge.ctx.pollOnePendingCommand(panelCtx), "idle");
    assert.equal(doc.timelines.length, 1, "scene must not be added");
    const res = JSON.parse(fs.readFileSync(path.join(queueDir, `result-${env.commandId}.json`), "utf8"));
    assert.equal(res.status, "error");
    assert.match(res.error.message, /expired/);
  });

  it("runs the oldest pending command first", () => {
    newDoc();
    const mk = (id: string, createdAtMs: number, name: string) =>
      fs.writeFileSync(
        path.join(queueDir, `command-${id}.json`),
        JSON.stringify({
          protocolVersion: 1,
          commandId: id,
          command: "animate_create_layer",
          args: { name },
          createdAt: "",
          createdAtMs,
          expiresAtMs: Date.now() + 60_000,
          status: "pending"
        })
      );
    mk("ffffffff-0000-0000-0000-000000000000", 1000, "first");
    mk("00000000-0000-0000-0000-000000000000", 2000, "second");
    assert.equal(bridge.ctx.pollOnePendingCommand(panelCtx), "ffffffff-0000-0000-0000-000000000000");
  });

  it("unknown commands return an error", () => {
    assert.throws(() => bridge.ctx.routeCommand("animate_eval", {}), /Unknown command/);
  });
});

describe("documents: save / close / publish never open dialogs", () => {
  it("save of an untitled doc requires a path; Save As works and creates folders", async () => {
    newDoc();
    await fails("animate_save_document", {}, /never been saved/);
    const target = path.join(outDir, "nested", "dir", "scene.fla");
    const d = await ok("animate_save_document", { saveAsPlatformPath: target });
    assert.equal(d.saved, true);
    assert.equal(fs.existsSync(target), true);
    await ok("animate_save_document", {});
  });

  it("close: save mode refuses untitled, discard closes without prompt", async () => {
    newDoc();
    await fails("animate_close_document", {}, /never been saved/);
    assert.equal(bridge.fl.documents.length, 1);
    await ok("animate_close_document", { mode: "discard" });
    assert.equal(bridge.fl.documents.length, 0);
  });

  it("close: save mode saves then closes", async () => {
    const doc = newDoc();
    await ok("animate_save_document", { saveAsPlatformPath: path.join(outDir, "a.fla") });
    await ok("animate_close_document", {});
    assert.equal(doc.closed, true);
  });

  it("publish requires a saved doc", async () => {
    const doc = newDoc();
    await fails("animate_publish_document", {}, /Save the document/);
    await ok("animate_save_document", { saveAsPlatformPath: path.join(outDir, "p.fla") });
    await ok("animate_publish_document", {});
    assert.equal(doc.published, 1);
  });

  it("create and open documents", async () => {
    const d = await ok("animate_create_document", { documentType: "timeline", width: 1280, height: 720, backgroundColorHex: "#112233" });
    assert.equal(d.type, "timeline");
    assert.equal(d.width, 1280);
    await fails("animate_open_document", { filePathPlatform: path.join(outDir, "missing.fla") }, /File not found/);
    const fla = path.join(outDir, "real.fla");
    fs.writeFileSync(fla, "x");
    const o = await ok("animate_open_document", { filePathPlatform: fla });
    assert.equal(o.name, "real.fla");
    const list = await ok("animate_list_documents");
    assert.equal(list.documents.length, 2);
  });
});

describe("exports", () => {
  it("frame snapshot exports exactly one frame and restores scene + playhead", async () => {
    const doc = newDoc();
    doc.timelines[0].layers[0] = new Layer("L", 10);
    doc.addNewScene("Two");
    doc.timelines[1].layers[0] = new Layer("L2", 5);
    doc.editScene(0);
    doc.getTimeline().currentFrame = 2;

    const out = path.join(outDir, "snaps", "f4.png");
    const d = await ok("animate_export_frame_snapshot", { sceneIndex: 2, frameNumber: 4, outputPathPlatform: out });
    assert.equal(fs.existsSync(out), true);
    assert.equal(doc.exports.length, 1);
    assert.deepEqual([doc.exports[0].scene, doc.exports[0].frame], [1, 3]);
    assert.equal(d.frameNumber, 4);
    assert.equal(doc.currentTimeline, 0);
    assert.equal(doc.getTimeline().currentFrame, 2);

    await fails("animate_export_frame_snapshot", { frameNumber: 99, outputPathPlatform: out }, /out of range/);
    assert.equal(doc.getTimeline().currentFrame, 2, "restored after a failure too");
  });

  it("SVG snapshot passes a path without extension and writes .svg", async () => {
    newDoc();
    const out = path.join(outDir, "frame.svg");
    await ok("animate_export_frame_snapshot", { frameNumber: 1, outputPathPlatform: out, format: "SVG" });
    assert.equal(fs.existsSync(out), true);
  });

  it("export_document: PNG current frame, PNG sequence, SWF only for AS3, video without Media Encoder", async () => {
    const doc = newDoc();
    doc.timelines[0].layers[0] = new Layer("L", 3);
    await ok("animate_export_document", { format: "PNG", outputPathPlatform: path.join(outDir, "one.png") });
    assert.equal(doc.exports.filter((e: any) => e.kind === "png").length, 1);
    await ok("animate_export_document", { format: "PNG", allFrames: true, outputPathPlatform: path.join(outDir, "seq.png") });
    assert.equal(doc.exports.filter((e: any) => e.kind === "png-seq").length, 3);
    await fails("animate_export_document", { format: "SWF", outputPathPlatform: path.join(outDir, "a.swf") }, /ActionScript 3.0/);
    await ok("animate_export_document", { format: "VIDEO", outputPathPlatform: path.join(outDir, "v.mov") });

    newDoc("timeline");
    await ok("animate_export_document", { format: "SWF", outputPathPlatform: path.join(outDir, "b.swf") });
  });
});

describe("scenes and layers", () => {
  it("scene index validation", async () => {
    newDoc();
    await fails("animate_set_active_scene", { sceneIndex: 3 }, /out of range/);
    await fails("animate_rename_scene", { sceneIndex: 2, newSceneName: "x" }, /out of range/);
    await ok("animate_add_scene", { name: "Outro" });
    const s = await ok("animate_list_scenes");
    assert.deepEqual(s.scenes.map((x: any) => x.name), ["Scene 1", "Outro"]);
  });

  it("create returns the new index; reorder moves the layer to the requested 1-based index", async () => {
    const doc = newDoc();
    const tl = doc.getTimeline();
    tl.layers = [new Layer("A"), new Layer("B"), new Layer("C"), new Layer("D")];
    const c = await ok("animate_create_layer", { name: "New", layerType: "guide" });
    assert.equal(tl.layers[c.layerIndex - 1].name, "New");
    assert.equal(tl.layers[c.layerIndex - 1].layerType, "guide");
    await ok("animate_delete_layer", { layerName: "New" });

    const down = await ok("animate_reorder_layer", { layerName: "A", newLayerIndex: 3 });
    assert.equal(down.layerIndex, 3);
    assert.deepEqual(tl.layers.map((l: Layer) => l.name), ["B", "C", "A", "D"]);
    const up = await ok("animate_reorder_layer", { layerName: "D", newLayerIndex: 1 });
    assert.equal(up.layerIndex, 1);
    assert.deepEqual(tl.layers.map((l: Layer) => l.name), ["D", "B", "C", "A"]);
  });

  it("destructive layer tools need an explicit layer; last layer can't be deleted", async () => {
    newDoc();
    await fails("animate_delete_layer", {}, /Specify the target layer/);
    await fails("animate_delete_layer", { layerIndex: 1 }, /only layer/);
    await fails("animate_rename_layer", { newName: "x" }, /Specify the target layer/);
  });

  it("layer properties apply outline, color and parenting", async () => {
    const doc = newDoc();
    const tl = doc.getTimeline();
    tl.layers = [new Layer("Arm", 5), new Layer("Body", 5)];
    const d = await ok("animate_set_layer_properties", {
      layerName: "Arm",
      outline: true,
      locked: true,
      color: "#FF0000",
      parentLayerIndex: 2
    });
    assert.equal(d.outline, true);
    assert.equal(tl.layers[0].locked, true);
    assert.equal(tl.layers[0].rigParents[0], tl.layers[1]);
    await fails("animate_set_layer_properties", { layerIndex: 9, visible: false }, /out of range/);
  });
});

describe("frames and tweens", () => {
  it("insert frames/keyframes and clear an inclusive range on the requested layer", async () => {
    const doc = newDoc();
    const tl = doc.getTimeline();
    tl.layers = [new Layer("Top", 1), new Layer("Art", 1, [shape()])];
    await ok("animate_insert_frame", { layerName: "Art", frameNumber: 1, count: 9 });
    assert.equal(tl.layers[1].frameCount, 10);
    assert.equal(tl.layers[0].frameCount, 1, "other layers untouched");
    await ok("animate_insert_keyframe", { layerName: "Art", frameNumber: 5 });
    const frames = await ok("animate_list_frames", { layerName: "Art", frameCount: 10 });
    assert.equal(frames.frames[4].isKeyframe, true);
    assert.equal(frames.frames[5].keyframeNumber, 5);

    await fails("animate_clear_frames", { startFrameNumber: 1, endFrameNumber: 4 }, /Specify the target layer/);
    await ok("animate_clear_frames", { layerName: "Art", startFrameNumber: 2, endFrameNumber: 4 });
    assert.deepEqual(tl.lastClear, [1, 4], "0-based start, exclusive end covering UI frames 2..4");
    assert.equal(tl.currentLayer, 1);
  });

  it("frame labels use labelType and empty label clears", async () => {
    const doc = newDoc();
    doc.getTimeline().layers = [new Layer("L", 5)];
    const d = await ok("animate_set_frame_label", { frameNumber: 3, label: "todo", labelType: "comment" });
    assert.equal(d.labelType, "comment");
    const c = await ok("animate_set_frame_label", { frameNumber: 3, label: "" });
    assert.equal(c.labelType, "none");
    await fails("animate_set_frame_label", { frameNumber: 6, label: "x" }, /past the end/);
  });

  it("classic tween requires start and end keyframes and passes the right range", async () => {
    const doc = newDoc();
    const tl = doc.getTimeline();
    const item = { name: "Ball", itemType: "graphic" };
    tl.layers = [new Layer("L", 20, [instance(item)])];
    await fails("animate_create_classic_tween", { startFrameNumber: 1, endFrameNumber: 20 }, /needs an end keyframe/);
    await fails("animate_create_classic_tween", { startFrameNumber: 2, endFrameNumber: 20 }, /not a keyframe/);
    await ok("animate_insert_keyframe", { frameNumber: 20 });
    const d = await ok("animate_create_classic_tween", { startFrameNumber: 1, endFrameNumber: 20 });
    assert.equal(d.tweenType, "motion");
    assert.equal(tl.layers[0].spans[1].tweenType, "none", "end keyframe itself not tweened");
  });

  it("motion tween refuses shapes up front (no convert-to-symbol dialog) and spans through endFrameNumber", async () => {
    const doc = newDoc();
    const tl = doc.getTimeline();
    tl.layers = [new Layer("Shape", 24, [shape()]), new Layer("Sym", 24, [instance({ name: "Car", itemType: "movie clip" })])];
    await fails("animate_create_motion_tween", { layerName: "Shape", startFrameNumber: 1, endFrameNumber: 24 }, /symbol instance or text/);
    await fails("animate_create_motion_tween", { layerName: "Sym", startFrameNumber: 1, endFrameNumber: 30 }, /past the end/);
    const d = await ok("animate_create_motion_tween", { layerName: "Sym", startFrameNumber: 1, endFrameNumber: 24 });
    assert.equal(d.tweenType, "motion object");
    assert.deepEqual(tl.lastMotionObject, [0, 24]);
  });
});

describe("library", () => {
  it("rename targets the given item, not whatever is selected", async () => {
    const doc = newDoc();
    doc.library.newFolder("chars");
    doc.library.addNewItem("movie clip", "chars/Hero");
    doc.library.addNewItem("graphic", "Other");
    doc.library.selectItem("Other");
    const d = await ok("animate_rename_library_item", { libraryPath: "chars/Hero", newName: "Villain" });
    assert.equal(d.newPath, "chars/Villain");
    assert.equal(doc.library.itemExists("Other"), true);
    assert.equal(doc.library.itemExists("chars/Villain"), true);
    await fails("animate_rename_library_item", { libraryPath: "nope", newName: "x" }, /not found/);
  });

  it("list filters by folder and type", async () => {
    const doc = newDoc();
    doc.library.newFolder("a/b");
    doc.library.addNewItem("graphic", "a/One");
    doc.library.addNewItem("graphic", "a/b/Two");
    doc.library.addNewItem("graphic", "Root");
    assert.equal((await ok("animate_list_library_items", { folderPath: "a" })).count, 3);
    assert.equal((await ok("animate_list_library_items", { folderPath: "a", recursive: false })).count, 2);
    assert.equal((await ok("animate_list_library_items", { foldersOnly: true })).count, 2);
  });

  it("symbols: empty, duplicate, from selection with registration point, place on a frame", async () => {
    const doc = newDoc();
    await ok("animate_create_empty_symbol", { name: "Btn", symbolType: "button" });
    await fails("animate_create_empty_symbol", { name: "Btn", symbolType: "button" }, /already exists/);
    await fails("animate_create_symbol_from_selection", { name: "S", symbolType: "graphic" }, /Nothing is selected/);
    await ok("animate_create_rectangle", { bounds: { left: 0, top: 0, right: 10, bottom: 10 } });
    await ok("animate_select_elements", { frameNumber: 1, elementIndex: 0 });
    const s = await ok("animate_create_symbol_from_selection", { name: "Box", symbolType: "movie clip", registrationPoint: "top left" });
    assert.equal(s.registrationPoint, "top left");
    doc.getTimeline().layers[0] = Object.assign(doc.getTimeline().layers[0], {});
    await ok("animate_insert_frame", { frameNumber: 1, count: 4 });
    const p = await ok("animate_place_library_item", { libraryPath: "Btn", x: 5, y: 6, frameNumber: 3 });
    assert.equal(p.frameNumber, 3);
    assert.equal(typeof p.elementIndex, "number");
    await fails("animate_place_library_item", { libraryPath: "Missing", x: 0, y: 0 }, /not found/);
    await ok("animate_delete_library_item", { libraryPath: "Btn" });
    assert.equal(doc.library.itemExists("Btn"), false);
  });
});

describe("stage", () => {
  it("text applies font, size, color, alignment", async () => {
    const doc = newDoc();
    const d = await ok("animate_create_text", { text: "Hello", x: 10, y: 20, font: "Arial", size: 32, colorHex: "#FF0000", alignment: "center" });
    const el = doc.getTimeline().layers[0].spans[0].elements[d.elementIndex];
    assert.deepEqual(el.attrs, { face: "Arial", size: 32, fillColor: "#FF0000", alignment: "center" });
    assert.equal(el.textType, "static");
  });

  it("drawing honours scene/layer/frame and refuses locked or hidden layers", async () => {
    const doc = newDoc();
    const tl = doc.getTimeline();
    tl.layers = [new Layer("Top", 5), new Layer("Bottom", 5)];
    await ok("animate_insert_keyframe", { layerName: "Bottom", frameNumber: 3 });
    await ok("animate_create_oval", { layerName: "Bottom", frameNumber: 3, bounds: { left: 0, top: 0, right: 20, bottom: 20 } });
    assert.equal(tl.layers[1].spanAt(2).elements.length, 1);
    assert.equal(tl.layers[0].spanAt(2).elements.length, 0);
    tl.layers[0].locked = true;
    await fails("animate_create_rectangle", { layerIndex: 1, bounds: { left: 0, top: 0, right: 5, bottom: 5 } }, /locked/);
    tl.layers[0].locked = false;
    tl.layers[0].visible = false;
    await fails("animate_create_rectangle", { layerIndex: 1, bounds: { left: 0, top: 0, right: 5, bottom: 5 } }, /hidden/);
    await fails("animate_create_rectangle", { layerIndex: 2, bounds: { left: 5, top: 0, right: 1, bottom: 5 } }, /right > left/);
  });

  it("line strokeWidth applies to the line and restores the toolbar stroke", async () => {
    const doc = newDoc();
    await ok("animate_create_line", { from: { x: 0, y: 0 }, to: { x: 10, y: 10 }, strokeWidth: 8 });
    assert.equal(doc.getTimeline().layers[0].spans[0].elements[0].thickness, 8);
    assert.equal(doc.stroke.thickness, 1);
  });

  it("element properties: out-of-range is an error, invalid props change nothing", async () => {
    const doc = newDoc();
    const mc = instance({ name: "Car", itemType: "movie clip" }, 0, 0);
    const sh = shape(0, 0);
    doc.getTimeline().layers = [new Layer("L", 1, [sh, mc])];
    await fails("animate_set_element_properties", { frameNumber: 1, elementIndex: 5, x: 1 }, /out of range/);
    await fails("animate_set_element_properties", { frameNumber: 1, elementIndex: 0, x: 99, alphaPercent: 50 }, /only applies to symbol instances/);
    assert.equal(sh.x, 0, "nothing applied when validation fails");
    const d = await ok("animate_set_element_properties", {
      frameNumber: 1,
      elementIndex: 1,
      x: 40,
      alphaPercent: 30,
      blendMode: "multiply",
      name: "car_mc"
    });
    assert.equal(mc.x, 40);
    assert.equal(mc.colorMode, "alpha");
    assert.equal(mc.colorAlphaPercent, 30);
    assert.equal(mc.blendMode, "multiply");
    assert.equal(d.element.name, "car_mc");
    await fails("animate_set_element_properties", { x: 1 }, /select an element first/);
  });

  it("list/get element geometry agree", async () => {
    const doc = newDoc();
    doc.getTimeline().layers = [new Layer("L", 3, [shape(1, 2, 3, 4)])];
    const list = await ok("animate_list_frame_elements", { frameNumber: 2 });
    assert.equal(list.keyframeNumber, 1);
    const one = await ok("animate_get_element_properties", { frameNumber: 2, elementIndex: 0 });
    assert.deepEqual([one.x, one.y, one.width, one.height], [1, 2, 3, 4]);
    await fails("animate_get_element_properties", { frameNumber: 2, elementIndex: 1 }, /out of range/);
  });

  it("select, filters and delete selection", async () => {
    const doc = newDoc();
    const mc = instance({ name: "Car", itemType: "movie clip" });
    const sh = shape();
    doc.getTimeline().layers = [new Layer("L", 1, [mc, sh])];
    await fails("animate_delete_selection", {}, /Nothing is selected/);
    const s = await ok("animate_select_elements", { frameNumber: 1, elementIndex: 0 });
    assert.equal(s.selectionCount, 1);
    const s2 = await ok("animate_select_elements", { frameNumber: 1, elementIndex: 1, additive: true });
    assert.equal(s2.selectionCount, 2);
    await fails("animate_set_filters", { filters: [{ name: "blurFilter" }] }, /Filters apply to/);
    await ok("animate_set_filters", { frameNumber: 1, elementIndex: 0, filters: [{ name: "blurFilter", blurX: 4, blurY: 4 }] });
    assert.equal(mc.filters[0].name, "blurFilter");
    await ok("animate_select_elements", { frameNumber: 1, elementIndex: 1 });
    const del = await ok("animate_delete_selection", {});
    assert.equal(del.deleted, 1);
    assert.equal(doc.getTimeline().layers[0].spans[0].elements.length, 1);
  });

  it("named smoke test", async () => {
    const d = await ok("animate_run_named_script", { scriptName: "heartbeat_smoke_test" });
    assert.equal(d.ok, true);
  });
});
