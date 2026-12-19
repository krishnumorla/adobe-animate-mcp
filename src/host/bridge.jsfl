// Adobe Animate MCP — JSFL bridge (ES3 / SpiderMonkey)
//
// The CEP panel calls, on a timer and never while a previous call is still running:
//   fl.runScript(bridgeUri, "pollOnePendingCommand", panelContextJson)
//   fl.runScript(bridgeUri, "heartbeat", panelContextJson)
//
// Rules this file follows so Animate never blocks on a modal dialog:
//   - Every export/save/close/publish call passes the arguments that suppress dialogs
//     (see Adobe's JSFL docs: exportPNG/exportSVG/exportSWF need bCurrentSettings=true,
//     close/closeDocument need bPromptToSaveChanges=false, fl.saveDocument instead of document.save).
//   - No alert(), confirm(), prompt() or fl.trace() anywhere.
//   - fl.showIdleMessage(false) while a command runs, so long exports don't raise the
//     "script is running slowly" dialog.
//   - Invalid input throws an Error, which becomes an error result for the MCP client.
//     Nothing is silently clamped or ignored.

(function setupJsonPolyfill() {
  if (typeof JSON !== "undefined" && JSON.parse && JSON.stringify) return;
  JSON = {};
  JSON.parse = function (text) {
    return eval("(" + text + ")");
  };
  JSON.stringify = function (val) {
    function esc(s) {
      return String(s)
        .replace(/\\/g, "\\\\")
        .replace(/"/g, '\\"')
        .replace(/\n/g, "\\n")
        .replace(/\r/g, "\\r")
        .replace(/\t/g, "\\t");
    }
    function toJson(v) {
      if (v === null || v === undefined) return "null";
      var t = typeof v;
      if (t === "boolean") return String(v);
      if (t === "number") return isFinite(v) ? String(v) : "null";
      if (t === "string") return '"' + esc(v) + '"';
      if (v.constructor === Array) {
        var a = [];
        for (var i = 0; i < v.length; i++) a.push(toJson(v[i]));
        return "[" + a.join(",") + "]";
      }
      if (t === "object") {
        var p = [];
        for (var k in v) {
          if (!v.hasOwnProperty(k)) continue;
          if (typeof v[k] === "function" || v[k] === undefined) continue;
          p.push('"' + esc(k) + '":' + toJson(v[k]));
        }
        return "{" + p.join(",") + "}";
      }
      return "null";
    }
    return toJson(val);
  };
})();

var BRIDGE_VERSION = "1.1.0";
var PROTOCOL_VERSION = 1;
var MAX_LOG_BYTES = 512 * 1024;

// ---------------------------------------------------------------------------
// Queue folder, files, logging
// ---------------------------------------------------------------------------

/** Queue folder (platform path, no trailing slash). Set from the CEP panel context. */
var _bridgeQueueRootPlatform = "";

function applyPanelContext(raw) {
  if (raw === undefined || raw === null) return null;
  var s = String(raw);
  if (!s.length) return null;
  var ctx = null;
  try {
    ctx = JSON.parse(s);
  } catch (e) {
    return null;
  }
  if (ctx && ctx.bridgeQueueRootPlatform) {
    _bridgeQueueRootPlatform = String(ctx.bridgeQueueRootPlatform).replace(/\\/g, "/").replace(/\/+$/, "");
  }
  return ctx;
}

function bridgeRootUri() {
  var base = _bridgeQueueRootPlatform;
  if (!base || !String(base).length) {
    throw new Error(
      "MCP bridge queue path unset. Reopen Window > Extensions > Adobe Animate MCP Bridge (reinstall the extension if this persists)."
    );
  }
  return FLfile.platformPathToURI(String(base).replace(/\\/g, "/").replace(/\/+$/, "") + "/");
}

function ensureBridgeDir() {
  var uri = bridgeRootUri();
  if (!FLfile.exists(uri)) FLfile.createFolder(uri);
}

function isoPad2(n) {
  return n < 10 ? "0" + n : String(n);
}

function isoNow() {
  var d = new Date();
  var ms = d.getUTCMilliseconds();
  var ms3 = ms < 10 ? "00" + ms : ms < 100 ? "0" + ms : String(ms);
  return (
    d.getUTCFullYear() + "-" + isoPad2(d.getUTCMonth() + 1) + "-" + isoPad2(d.getUTCDate()) +
    "T" + isoPad2(d.getUTCHours()) + ":" + isoPad2(d.getUTCMinutes()) + ":" + isoPad2(d.getUTCSeconds()) +
    "." + ms3 + "Z"
  );
}

function logLine(msg) {
  try {
    var uri = bridgeRootUri() + "logs.txt";
    if (FLfile.exists(uri) && FLfile.getSize(uri) > MAX_LOG_BYTES) {
      var old = bridgeRootUri() + "logs.old.txt";
      if (FLfile.exists(old)) FLfile.remove(old);
      FLfile.copy(uri, old);
      FLfile.remove(uri);
    }
    FLfile.write(uri, isoNow() + " " + msg + "\r\n", "append");
  } catch (e) {}
}

/** Write to a temp file, then copy into place, so readers never see a half-written file. */
function writeFileAtomic(uri, text) {
  var tmp = uri + ".tmp";
  if (FLfile.exists(tmp)) FLfile.remove(tmp);
  if (!FLfile.write(tmp, text)) throw new Error("Could not write " + tmp);
  if (FLfile.exists(uri)) FLfile.remove(uri);
  if (!FLfile.copy(tmp, uri)) {
    // Fall back to a direct write if copy is unavailable for some reason.
    FLfile.write(uri, text);
  }
  FLfile.remove(tmp);
}

function errMessage(e) {
  return String(e && e.message ? e.message : e);
}

function nowMs() {
  return new Date().getTime();
}

// ---------------------------------------------------------------------------
// Heartbeat / state
// ---------------------------------------------------------------------------

function writeState(ctx, lastCmd) {
  var state = {
    protocolVersion: PROTOCOL_VERSION,
    lastHeartbeatISO: isoNow(),
    animateBridgeVersion: BRIDGE_VERSION,
    animateVersion: typeof fl.version === "string" ? fl.version : String(fl.version),
    bridgePanelActive: true,
    lastCommandExecuted: lastCmd || null,
    extensionRootHintFromPanel: ctx && ctx.extensionRootPlatform ? String(ctx.extensionRootPlatform) : "",
    bridgeJsflUriHintFromPanel: ctx && ctx.bridgeJsflUri ? String(ctx.bridgeJsflUri) : "",
    bridgeJsflPlatformPathHintFromPanel: ctx && ctx.bridgeJsflPlatformPath ? String(ctx.bridgeJsflPlatformPath) : "",
    bridgeQueueRootPlatformHintFromPanel: ctx && ctx.bridgeQueueRootPlatform ? String(ctx.bridgeQueueRootPlatform) : ""
  };
  writeFileAtomic(bridgeRootUri() + "state.json", JSON.stringify(state, null, 2));
  return state;
}

function heartbeat(panelCtxJson) {
  try {
    var ctx = applyPanelContext(panelCtxJson);
    ensureBridgeDir();
    return JSON.stringify(writeState(ctx, null));
  } catch (e) {
    logLine("heartbeat err: " + errMessage(e));
    return "error";
  }
}

// ---------------------------------------------------------------------------
// Queue processing
// ---------------------------------------------------------------------------

function isCommandFileName(fname) {
  return fname.indexOf("command-") === 0 && fname.length > 13 && fname.lastIndexOf(".json") === fname.length - 5;
}

function writeResultEnvelope(env, status, data, error, startedAt) {
  var out = {
    protocolVersion: PROTOCOL_VERSION,
    commandId: env.commandId,
    command: env.command,
    status: status,
    data: status === "completed" ? (data === undefined ? null : data) : null,
    error: status === "completed" ? null : error,
    startedAt: startedAt,
    completedAt: isoNow()
  };
  writeFileAtomic(bridgeRootUri() + "result-" + env.commandId + ".json", JSON.stringify(out, null, 2));
}

function markCommand(uri, env, status) {
  try {
    env.status = status;
    writeFileAtomic(uri, JSON.stringify(env, null, 2));
  } catch (e) {}
}

/**
 * Process the oldest pending command in the queue (one per call).
 * Corrupt command files are deleted; expired ones get an error result and are deleted.
 * Neither can block the rest of the queue.
 */
function pollOnePendingCommand(panelCtxJson) {
  var ctx = null;
  try {
    ctx = applyPanelContext(panelCtxJson);
    ensureBridgeDir();
  } catch (eCtx) {
    return "no-dir";
  }

  var folderUri = bridgeRootUri();
  var listing = FLfile.listFolder(folderUri, "files") || [];
  var best = null;

  for (var i = 0; i < listing.length; i++) {
    var fname = listing[i];
    if (!isCommandFileName(fname)) continue;
    var uri = folderUri + fname;
    var env = null;
    try {
      var txt = FLfile.read(uri);
      if (!txt) continue;
      env = JSON.parse(txt);
    } catch (eParse) {
      logLine("removing unreadable command file " + fname + ": " + errMessage(eParse));
      try {
        FLfile.remove(uri);
      } catch (eRm) {}
      continue;
    }
    if (!env || !env.commandId || !env.command) {
      logLine("removing invalid command envelope " + fname);
      try {
        FLfile.remove(uri);
      } catch (eRm2) {}
      continue;
    }
    if (env.status !== "pending") continue;

    if (typeof env.expiresAtMs === "number" && nowMs() > env.expiresAtMs) {
      try {
        writeResultEnvelope(env, "error", null, {
          message: "Command expired before Animate could run it (the MCP client stopped waiting). It was not executed."
        }, null);
      } catch (eExp) {}
      try {
        FLfile.remove(uri);
      } catch (eRm3) {}
      logLine("expired " + env.command + " " + env.commandId);
      continue;
    }

    var created = typeof env.createdAtMs === "number" ? env.createdAtMs : 0;
    if (!best || created < best.created) {
      best = { uri: uri, env: env, created: created };
    }
  }

  if (!best) return "idle";
  runCommand(best.uri, best.env, ctx);
  return best.env.commandId;
}

function runCommand(uri, env, ctx) {
  markCommand(uri, env, "running");
  var startedAt = isoNow();
  var idleDisabled = false;
  try {
    try {
      fl.showIdleMessage(false);
      idleDisabled = true;
    } catch (eIdle) {}
    var data = routeCommand(String(env.command), env.args || {});
    writeResultEnvelope(env, "completed", data, null, startedAt);
    logLine("ok " + env.command);
  } catch (e) {
    try {
      writeResultEnvelope(env, "error", null, { message: errMessage(e) }, startedAt);
    } catch (eW) {
      logLine("could not write error result: " + errMessage(eW));
    }
    logLine("ERR " + env.command + " " + errMessage(e));
  } finally {
    if (idleDisabled) {
      try {
        fl.showIdleMessage(true);
      } catch (eIdle2) {}
    }
    try {
      FLfile.remove(uri);
    } catch (eRm) {}
    try {
      writeState(ctx, env.command);
    } catch (eSt) {}
  }
}

// ---------------------------------------------------------------------------
// Argument helpers
// ---------------------------------------------------------------------------

function has(args, key) {
  return args && args[key] !== undefined && args[key] !== null && String(args[key]) !== "";
}

function intArg(args, key, label) {
  var n = Number(args[key]);
  if (!has(args, key) || isNaN(n) || Math.floor(n) !== n) {
    throw new Error((label || key) + " must be an integer.");
  }
  return n;
}

function toUri(pathOrUri) {
  var s = String(pathOrUri || "");
  if (!s.length) throw new Error("A file path is required.");
  if (/^file:/i.test(s)) return s;
  return FLfile.platformPathToURI(s.replace(/\\/g, "/"));
}

/** Create missing parent folders so exports never fail (or prompt) on a missing directory. */
function ensureParentFolder(uri) {
  var idx = uri.lastIndexOf("/");
  if (idx <= "file:///".length) return;
  var dir = uri.substring(0, idx);
  if (!FLfile.exists(dir)) {
    if (!FLfile.createFolder(dir)) throw new Error("Could not create output folder: " + dir);
  }
}

// ---------------------------------------------------------------------------
// Document / timeline / layer / frame resolution
// ---------------------------------------------------------------------------

function documentBaseName(full) {
  var s = String(full || "").replace(/\\/g, "/");
  var slash = s.lastIndexOf("/");
  return slash >= 0 ? s.substring(slash + 1) : s;
}

function findDom(args) {
  if (!fl.documents || fl.documents.length === 0) {
    throw new Error("No documents open in Animate.");
  }
  if (!has(args, "documentName")) {
    var active = fl.getDocumentDOM();
    if (!active) throw new Error("No active document.");
    return active;
  }
  var needle = documentBaseName(String(args.documentName)).toLowerCase();
  var stripped = needle.replace(/\.(fla|xfl)$/i, "");
  for (var i = 0; i < fl.documents.length; i++) {
    var dn = String(fl.documents[i].name);
    var base = documentBaseName(dn).toLowerCase();
    if (dn === args.documentName || base === needle || base.replace(/\.(fla|xfl)$/i, "") === stripped) {
      return fl.documents[i];
    }
  }
  throw new Error('Document "' + args.documentName + '" is not open.');
}

/** Switch to the 1-based sceneIndex if given; returns the active timeline. */
function applyScene(dom, args) {
  if (!has(args, "sceneIndex")) return dom.getTimeline();
  var idx = intArg(args, "sceneIndex") - 1;
  if (idx < 0 || idx >= dom.timelines.length) {
    throw new Error("sceneIndex " + args.sceneIndex + " out of range (document has " + dom.timelines.length + " scene(s)).");
  }
  if (dom.currentTimeline !== idx) dom.editScene(idx);
  return dom.getTimeline();
}

/**
 * Resolve a 0-based layer index from layerName or 1-based layerIndex.
 * When neither is given: layer 1 if required is false, otherwise an error.
 */
function resolveLayer(tl, args, required) {
  if (has(args, "layerName")) {
    for (var L = 0; L < tl.layers.length; L++) {
      if (tl.layers[L].name === args.layerName) return L;
    }
    throw new Error('Layer "' + args.layerName + '" not found.');
  }
  if (has(args, "layerIndex")) {
    var ui = intArg(args, "layerIndex");
    if (ui < 1 || ui > tl.layers.length) {
      throw new Error("layerIndex " + ui + " out of range (timeline has " + tl.layers.length + " layer(s)).");
    }
    return ui - 1;
  }
  if (required) throw new Error("Specify the target layer with layerIndex or layerName.");
  if (tl.layers.length === 0) throw new Error("Timeline has no layers.");
  return 0;
}

/** 0-based frame index from a 1-based argument, checked against the layer length. */
function resolveFrame(layer, args, key, allowPastEnd) {
  var ui = intArg(args, key);
  if (ui < 1) throw new Error(key + " must be >= 1.");
  var fi = ui - 1;
  if (!allowPastEnd && fi >= layer.frameCount) {
    throw new Error(key + " " + ui + " is past the end of layer \"" + layer.name + "\" (" + layer.frameCount + " frame(s)).");
  }
  return fi;
}

/** Make a layer the current layer (and optionally move the playhead) so Stage operations land there. */
function focusLayer(tl, li, fi) {
  tl.setSelectedLayers(li, true);
  tl.currentLayer = li;
  if (fi !== undefined && fi !== null) tl.currentFrame = fi;
}

function requireEditableLayer(layer) {
  if (layer.layerType === "folder") throw new Error('Layer "' + layer.name + '" is a folder and cannot hold content.');
  if (layer.locked) {
    throw new Error('Layer "' + layer.name + '" is locked. Unlock it with animate_set_layer_properties (locked: false).');
  }
  if (!layer.visible) {
    throw new Error('Layer "' + layer.name + '" is hidden. Show it with animate_set_layer_properties (visible: true).');
  }
}

/** Scene + layer (default layer 1) + frame targeting for Stage drawing commands. */
function focusDrawTarget(dom, args) {
  var tl = applyScene(dom, args);
  var li = resolveLayer(tl, args, false);
  var layer = tl.layers[li];
  requireEditableLayer(layer);
  var fi = has(args, "frameNumber") ? resolveFrame(layer, args, "frameNumber", false) : tl.currentFrame;
  if (fi >= layer.frameCount) {
    throw new Error('The playhead is past the end of layer "' + layer.name + '". Pass frameNumber.');
  }
  dom.selectNone();
  focusLayer(tl, li, fi);
  return { tl: tl, li: li, fi: fi, layer: layer };
}

function isKeyframe(layer, fi) {
  return layer.frames[fi].startFrame === fi;
}

/** Elements on layer/frame, using the same targeting as every element command (layer defaults to 1). */
function resolveLayerFrameElements(dom, args) {
  var tl = applyScene(dom, args);
  var li = resolveLayer(tl, args, false);
  var layer = tl.layers[li];
  var fi = resolveFrame(layer, args, "frameNumber", false);
  var frame = layer.frames[fi];
  return {
    tl: tl,
    li: li,
    fi: fi,
    layer: layer,
    sceneIndexUi: dom.currentTimeline + 1,
    layerIndexUi: li + 1,
    layerName: layer.name ? String(layer.name) : "",
    frameNumberUi: fi + 1,
    keyframeNumber: frame.startFrame + 1,
    elementsArray: frame.elements || []
  };
}

function requireElement(ctx, args) {
  var ei = intArg(args, "elementIndex");
  if (!ctx.elementsArray.length) {
    throw new Error("No elements on layer \"" + ctx.layerName + "\" at frame " + ctx.frameNumberUi + ".");
  }
  if (ei < 0 || ei >= ctx.elementsArray.length) {
    throw new Error(
      "elementIndex " + ei + " out of range (" + ctx.elementsArray.length + " element(s) on that frame; valid 0.." +
        (ctx.elementsArray.length - 1) + ")."
    );
  }
  return ctx.elementsArray[ei];
}

// ---------------------------------------------------------------------------
// Element snapshots
// ---------------------------------------------------------------------------

function snapshotMatrix(el) {
  try {
    var m = el.matrix;
    if (!m) return undefined;
    return { a: m.a, b: m.b, c: m.c, d: m.d, tx: m.tx, ty: m.ty };
  } catch (em) {}
  return undefined;
}

function snapshotElement(el, elementIndex, includeMatrix) {
  var out = { elementIndex: elementIndex };
  var props = [
    ["elementType", "elementType"],
    ["instanceType", "instanceType"],
    ["symbolType", "symbolType"],
    ["colorMode", "colorMode"],
    ["blendMode", "blendMode"],
    ["textType", "textType"]
  ];
  for (var p = 0; p < props.length; p++) {
    try {
      if (el[props[p][0]] !== undefined && el[props[p][0]] !== null) out[props[p][1]] = String(el[props[p][0]]);
    } catch (e) {}
  }
  var nums = [
    ["x", "x"],
    ["y", "y"],
    ["width", "width"],
    ["height", "height"],
    ["rotation", "rotationDeg"],
    ["colorAlphaPercent", "alphaPercent"]
  ];
  for (var n = 0; n < nums.length; n++) {
    try {
      if (typeof el[nums[n][0]] === "number" && !isNaN(el[nums[n][0]])) out[nums[n][1]] = el[nums[n][0]];
    } catch (e2) {}
  }
  try {
    if (el.elementType !== "shape" && el.name !== undefined && el.name !== null) out.name = String(el.name);
  } catch (e3) {}
  try {
    if (el.libraryItem && el.libraryItem.name) out.libraryItemName = String(el.libraryItem.name);
  } catch (e4) {}
  try {
    if (el.elementType === "text" && typeof el.getTextString === "function") out.text = String(el.getTextString());
  } catch (e5) {}
  if (includeMatrix) {
    var mm = snapshotMatrix(el);
    if (mm) out.matrix = mm;
  }
  return out;
}

function boolArg(args, key, dflt) {
  return has(args, key) ? !!args[key] : dflt;
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

var COMMANDS = {
  animate_list_documents: cmdListDocuments,
  animate_get_document_info: cmdGetDocInfo,
  animate_create_document: cmdCreateDoc,
  animate_open_document: cmdOpenDoc,
  animate_save_document: cmdSaveDoc,
  animate_close_document: cmdCloseDoc,
  animate_publish_document: cmdPublish,
  animate_export_document: cmdExport,
  animate_export_frame_snapshot: cmdExportFrameSnapshot,

  animate_list_scenes: cmdListScenes,
  animate_add_scene: cmdAddScene,
  animate_rename_scene: cmdRenameScene,
  animate_set_active_scene: cmdSetScene,

  animate_list_layers: cmdListLayers,
  animate_create_layer: cmdCreateLayer,
  animate_rename_layer: cmdRenameLayer,
  animate_reorder_layer: cmdReorderLayer,
  animate_delete_layer: cmdDeleteLayer,
  animate_set_layer_properties: cmdLayerProps,

  animate_list_frames: cmdListFrames,
  animate_insert_frame: cmdInsertFrames,
  animate_insert_keyframe: cmdInsKf,
  animate_insert_blank_keyframe: cmdInsBlankKf,
  animate_clear_frames: cmdClearFrames,
  animate_set_frame_label: cmdFrameLabel,
  animate_set_frame_action_script: cmdFrameScript,
  animate_create_classic_tween: cmdClassicTween,
  animate_create_motion_tween: cmdMotionTween,

  animate_list_library_items: cmdLibList,
  animate_create_symbol_from_selection: cmdSymFromSel,
  animate_create_empty_symbol: cmdSymEmpty,
  animate_place_library_item: cmdLibPlace,
  animate_rename_library_item: cmdLibRename,
  animate_delete_library_item: cmdLibDelete,
  animate_create_library_folder: cmdLibFolder,

  animate_create_text: cmdText,
  animate_create_rectangle: cmdRect,
  animate_create_oval: cmdOval,
  animate_create_line: cmdLine,
  animate_set_element_properties: cmdElemProps,
  animate_set_filters: cmdFilters,
  animate_select_elements: cmdSelect,
  animate_delete_selection: cmdDeleteSel,
  animate_list_frame_elements: cmdListFrameElements,
  animate_get_element_properties: cmdGetElementProperties,

  animate_run_named_script: cmdNamedScript
};

function routeCommand(cmd, args) {
  if (!COMMANDS.hasOwnProperty(cmd)) throw new Error("Unknown command: " + cmd);
  return COMMANDS[cmd](args || {});
}

// ---------------------------------------------------------------------------
// Documents
// ---------------------------------------------------------------------------

function docSummary(d) {
  var out = {
    name: String(d.name),
    pathURI: d.pathURI ? String(d.pathURI) : "",
    saved: !!d.pathURI,
    width: d.width,
    height: d.height,
    frameRate: d.frameRate
  };
  try {
    if (d.type) out.type = String(d.type);
  } catch (e) {}
  return out;
}

function cmdListDocuments() {
  var out = [];
  var active = fl.getDocumentDOM();
  for (var i = 0; i < fl.documents.length; i++) {
    var s = docSummary(fl.documents[i]);
    s.isActive = !!active && String(active.name) === s.name;
    out.push(s);
  }
  return { documents: out };
}

function cmdGetDocInfo(args) {
  var dom = findDom(args);
  var scenes = [];
  for (var s = 0; s < dom.timelines.length; s++) {
    scenes.push({
      sceneIndex: s + 1,
      name: dom.timelines[s].name || "",
      layerCount: dom.timelines[s].layers.length,
      frameCount: dom.timelines[s].frameCount
    });
  }
  var info = docSummary(dom);
  info.backgroundColor = dom.backgroundColor ? String(dom.backgroundColor) : "";
  info.activeSceneIndex = dom.currentTimeline + 1;
  info.currentFrameNumber = dom.getTimeline().currentFrame + 1;
  info.selectionCount = dom.selection ? dom.selection.length : 0;
  info.scenes = scenes;
  return info;
}

function cmdCreateDoc(args) {
  var docType = has(args, "documentType") ? String(args.documentType) : "htmlcanvas";
  if (docType !== "htmlcanvas" && docType !== "timeline") {
    throw new Error('documentType must be "htmlcanvas" (HTML5 Canvas) or "timeline" (ActionScript 3.0).');
  }
  var dom = fl.createDocument(docType);
  if (!dom) dom = fl.getDocumentDOM();
  if (!dom) throw new Error("Animate could not create the document.");
  if (has(args, "width")) dom.width = Number(args.width);
  if (has(args, "height")) dom.height = Number(args.height);
  if (has(args, "frameRate")) dom.frameRate = Number(args.frameRate);
  if (has(args, "backgroundColorHex")) dom.backgroundColor = String(args.backgroundColorHex);
  return docSummary(dom);
}

function cmdOpenDoc(args) {
  var src = has(args, "fileUri") ? args.fileUri : args.filePathPlatform;
  if (!src) throw new Error("Pass filePathPlatform (absolute path) or fileUri (file:/// URI).");
  var uri = toUri(src);
  if (!/\.(fla|xfl)$/i.test(uri)) throw new Error("Only .fla or .xfl files can be opened.");
  if (!FLfile.exists(uri)) throw new Error("File not found: " + uri);
  var dom = fl.openDocument(uri);
  if (!dom) dom = fl.getDocumentDOM();
  return docSummary(dom);
}

function cmdSaveDoc(args) {
  var dom = findDom(args);
  var ok;
  if (has(args, "saveAsPlatformPath")) {
    var u = toUri(args.saveAsPlatformPath);
    if (!/\.fla$/i.test(u)) throw new Error("saveAsPlatformPath must end in .fla");
    ensureParentFolder(u);
    // fl.saveDocument never shows a dialog (document.save(true) would open Save As).
    ok = fl.saveDocument(dom, u);
    if (!ok) throw new Error("Animate failed to save to " + u);
    return { saved: true, pathURI: String(dom.pathURI || u) };
  }
  if (!dom.pathURI) {
    throw new Error("This document has never been saved. Pass saveAsPlatformPath (absolute path ending in .fla).");
  }
  ok = fl.saveDocument(dom);
  if (!ok) throw new Error("Animate failed to save " + dom.pathURI);
  return { saved: true, pathURI: String(dom.pathURI) };
}

function cmdCloseDoc(args) {
  var dom = findDom(args);
  var mode = has(args, "mode") ? String(args.mode) : "save";
  var name = String(dom.name);
  if (mode === "save") {
    if (!dom.pathURI) {
      throw new Error(
        'Document "' + name + '" has never been saved. Save it first with animate_save_document (saveAsPlatformPath), or close with mode "discard".'
      );
    }
    if (!fl.saveDocument(dom)) throw new Error("Save failed; document left open.");
  } else if (mode !== "discard") {
    throw new Error('mode must be "save" or "discard".');
  }
  // bPromptToSaveChanges=false: never shows the "save changes?" dialog.
  fl.closeDocument(dom, false);
  return { closed: true, name: name, mode: mode };
}

function cmdPublish(args) {
  var dom = findDom(args);
  if (!dom.pathURI) {
    throw new Error("Save the document (animate_save_document) before publishing; Animate publishes next to the .fla.");
  }
  dom.publish();
  return { published: true, pathURI: String(dom.pathURI) };
}

function stripExtension(uri, ext) {
  var re = new RegExp("\\." + ext + "$", "i");
  return uri.replace(re, "");
}

function exportSvgSafe(dom, uri, currentFrameOnly) {
  if (typeof dom.exportSVG !== "function") throw new Error("SVG export needs Animate 2020 or later.");
  // exportSVG takes the path without extension; true = use current settings (no dialog).
  dom.exportSVG(stripExtension(uri, "svg"), true, currentFrameOnly);
}

function cmdExport(args) {
  if (!has(args, "outputPathPlatform")) throw new Error("outputPathPlatform required.");
  var dom = findDom(args);
  var uri = toUri(args.outputPathPlatform);
  ensureParentFolder(uri);
  var fmt = has(args, "format") ? String(args.format).toUpperCase() : "PNG";
  var allFrames = boolArg(args, "allFrames", false);
  if (fmt === "PNG") {
    // true, !allFrames: current PNG settings (no dialog), current frame or full sequence.
    if (!dom.exportPNG(uri, true, !allFrames)) throw new Error("PNG export failed.");
  } else if (fmt === "SVG") {
    exportSvgSafe(dom, uri, !allFrames);
  } else if (fmt === "SWF") {
    var t = "";
    try {
      t = String(dom.type || "");
    } catch (eT) {}
    if (t && t !== "timeline") throw new Error("SWF export is only available for ActionScript 3.0 documents (this one is " + t + ").");
    dom.exportSWF(uri, true);
  } else if (fmt === "VIDEO") {
    var frames = has(args, "frameCount") ? intArg(args, "frameCount") : 0;
    // convertInAdobeMediaEncoder=false so Media Encoder is never launched.
    dom.exportVideo(uri, false, boolArg(args, "transparent", false), true, frames);
  } else {
    throw new Error("Unsupported format: " + fmt);
  }
  return { exported: fmt, allFrames: fmt === "PNG" || fmt === "SVG" ? allFrames : undefined, uri: uri };
}

function cmdExportFrameSnapshot(args) {
  if (!has(args, "outputPathPlatform")) throw new Error("outputPathPlatform required.");
  var dom = findDom(args);
  var uri = toUri(args.outputPathPlatform);
  var fmt = has(args, "format") ? String(args.format).toUpperCase() : "PNG";
  if (fmt !== "PNG" && fmt !== "SVG") throw new Error("format must be PNG or SVG.");
  ensureParentFolder(uri);
  var prevTimeline = dom.currentTimeline;
  var prevFrame = dom.getTimeline().currentFrame;
  try {
    var tl = applyScene(dom, args);
    var ui = intArg(args, "frameNumber");
    if (ui < 1 || ui > tl.frameCount) {
      throw new Error("frameNumber " + ui + " out of range (timeline has " + tl.frameCount + " frame(s)).");
    }
    tl.currentFrame = ui - 1;
    var outUri = uri;
    if (fmt === "PNG") {
      if (!/\.png$/i.test(outUri)) outUri += ".png";
      if (!dom.exportPNG(outUri, true, true)) throw new Error("PNG export failed.");
    } else {
      outUri = stripExtension(uri, "svg") + ".svg";
      exportSvgSafe(dom, outUri, true);
    }
    if (!FLfile.exists(outUri)) throw new Error("Export reported success but no file was written at " + outUri);
    return {
      ok: true,
      format: fmt,
      sceneIndex: dom.currentTimeline + 1,
      frameNumber: ui,
      outputPathPlatform: FLfile.uriToPlatformPath(outUri),
      uri: outUri
    };
  } finally {
    try {
      if (dom.currentTimeline !== prevTimeline) dom.editScene(prevTimeline);
      dom.getTimeline().currentFrame = prevFrame;
    } catch (eRestore) {}
  }
}

// ---------------------------------------------------------------------------
// Scenes
// ---------------------------------------------------------------------------

function sceneIdx(dom, args) {
  var idx = intArg(args, "sceneIndex") - 1;
  if (idx < 0 || idx >= dom.timelines.length) {
    throw new Error("sceneIndex " + args.sceneIndex + " out of range (document has " + dom.timelines.length + " scene(s)).");
  }
  return idx;
}

function cmdListScenes(args) {
  var dom = findDom(args);
  var scenes = [];
  for (var s = 0; s < dom.timelines.length; s++) {
    scenes.push({ sceneIndex: s + 1, name: dom.timelines[s].name, isActive: s === dom.currentTimeline });
  }
  return { scenes: scenes };
}

function cmdAddScene(args) {
  var dom = findDom(args);
  var ok = has(args, "name") ? dom.addNewScene(String(args.name)) : dom.addNewScene();
  if (ok === false) throw new Error("Scene not added (a scene with that name may already exist).");
  return { sceneCount: dom.timelines.length, activeSceneIndex: dom.currentTimeline + 1 };
}

function cmdRenameScene(args) {
  var dom = findDom(args);
  var idx = sceneIdx(dom, args);
  dom.timelines[idx].name = String(args.newSceneName);
  return { sceneIndex: idx + 1, name: String(dom.timelines[idx].name) };
}

function cmdSetScene(args) {
  var dom = findDom(args);
  var idx = sceneIdx(dom, args);
  dom.editScene(idx);
  return { activeSceneIndex: idx + 1, name: String(dom.timelines[idx].name) };
}

// ---------------------------------------------------------------------------
// Layers
// ---------------------------------------------------------------------------

function cmdListLayers(args) {
  var dom = findDom(args);
  var tl = applyScene(dom, args);
  var arr = [];
  for (var i = 0; i < tl.layers.length; i++) {
    var l = tl.layers[i];
    arr.push({
      layerIndex: i + 1,
      name: l.name,
      layerType: l.layerType,
      visible: l.visible,
      locked: l.locked,
      outline: l.outline,
      color: l.color ? String(l.color) : "",
      frameCount: l.frameCount,
      isCurrent: i === tl.currentLayer
    });
  }
  return { sceneIndex: dom.currentTimeline + 1, layers: arr };
}

function cmdCreateLayer(args) {
  var tl = applyScene(findDom(args), args);
  var type = has(args, "layerType") ? String(args.layerType) : "normal";
  var name = has(args, "name") ? String(args.name) : "Layer " + (tl.layers.length + 1);
  var idx = tl.addNewLayer(name, type, true);
  if (typeof idx !== "number") idx = tl.currentLayer;
  return { layerIndex: idx + 1, name: tl.layers[idx].name, layerType: tl.layers[idx].layerType };
}

function cmdRenameLayer(args) {
  var tl = applyScene(findDom(args), args);
  var li = resolveLayer(tl, args, true);
  tl.layers[li].name = String(args.newName);
  return { layerIndex: li + 1, name: tl.layers[li].name };
}

function cmdReorderLayer(args) {
  var tl = applyScene(findDom(args), args);
  var from = resolveLayer(tl, args, true);
  var to = intArg(args, "newLayerIndex") - 1;
  if (to < 0 || to >= tl.layers.length) {
    throw new Error("newLayerIndex out of range (1.." + tl.layers.length + ").");
  }
  var name = tl.layers[from].name;
  if (from !== to) {
    // Moving up: place before the layer currently at `to`; moving down: place after it.
    tl.reorderLayer(from, to, to < from);
  }
  var nowAt = -1;
  for (var i = 0; i < tl.layers.length; i++) {
    if (tl.layers[i].name === name) {
      nowAt = i;
      break;
    }
  }
  return { name: name, fromLayerIndex: from + 1, layerIndex: nowAt + 1 };
}

function cmdDeleteLayer(args) {
  var tl = applyScene(findDom(args), args);
  var li = resolveLayer(tl, args, true);
  if (tl.layers.length <= 1) throw new Error("Cannot delete the only layer in the timeline.");
  var name = tl.layers[li].name;
  tl.deleteLayer(li);
  return { deleted: name, layerCount: tl.layers.length };
}

function cmdLayerProps(args) {
  var tl = applyScene(findDom(args), args);
  var li = resolveLayer(tl, args, true);
  var lay = tl.layers[li];
  var parent = null;
  var parentFi = 0;
  if (has(args, "parentLayerIndex")) {
    if (typeof lay.setRigParentAtFrame !== "function") throw new Error("Layer parenting needs Animate 2020 or later.");
    var pi = intArg(args, "parentLayerIndex") - 1;
    if (pi < 0 || pi >= tl.layers.length || pi === li) throw new Error("parentLayerIndex invalid.");
    parent = tl.layers[pi];
    parentFi = has(args, "parentAtFrameNumber") ? resolveFrame(lay, args, "parentAtFrameNumber", false) : 0;
  }
  if (has(args, "visible")) lay.visible = !!args.visible;
  if (has(args, "locked")) lay.locked = !!args.locked;
  if (has(args, "outline")) lay.outline = !!args.outline;
  if (has(args, "color")) lay.color = String(args.color);
  if (parent) lay.setRigParentAtFrame(parentFi, parent);
  return {
    layerIndex: li + 1,
    name: lay.name,
    visible: lay.visible,
    locked: lay.locked,
    outline: lay.outline,
    color: lay.color ? String(lay.color) : ""
  };
}

// ---------------------------------------------------------------------------
// Frames
// ---------------------------------------------------------------------------

function cmdListFrames(args) {
  var tl = applyScene(findDom(args), args);
  var li = resolveLayer(tl, args, false);
  var layer = tl.layers[li];
  var start = has(args, "startFrameNumber") ? intArg(args, "startFrameNumber") - 1 : 0;
  if (start < 0) throw new Error("startFrameNumber must be >= 1.");
  var count = has(args, "frameCount") ? intArg(args, "frameCount") : 30;
  if (count > 500) count = 500;
  var out = [];
  for (var f = start; f < Math.min(layer.frameCount, start + count); f++) {
    var fr = layer.frames[f];
    out.push({
      frameNumber: f + 1,
      isKeyframe: fr.startFrame === f,
      keyframeNumber: fr.startFrame + 1,
      duration: fr.duration,
      label: fr.name || "",
      labelType: fr.labelType || "none",
      tweenType: fr.tweenType || "none",
      elementCount: fr.elements ? fr.elements.length : 0
    });
  }
  return { layerIndex: li + 1, layerName: layer.name, layerFrameCount: layer.frameCount, frames: out };
}

function cmdInsertFrames(args) {
  var tl = applyScene(findDom(args), args);
  var count = has(args, "count") ? intArg(args, "count") : 1;
  if (count < 1) throw new Error("count must be >= 1.");
  var fi = intArg(args, "frameNumber") - 1;
  if (fi < 0) throw new Error("frameNumber must be >= 1.");
  var allLayers = boolArg(args, "allLayers", false);
  if (!allLayers) focusLayer(tl, resolveLayer(tl, args, false));
  tl.insertFrames(count, allLayers, fi);
  return { inserted: count, atFrameNumber: fi + 1, allLayers: allLayers, timelineFrameCount: tl.frameCount };
}

function cmdInsKf(args) {
  var tl = applyScene(findDom(args), args);
  var li = resolveLayer(tl, args, false);
  var fi = resolveFrame(tl.layers[li], args, "frameNumber", true);
  focusLayer(tl, li);
  tl.insertKeyframe(fi);
  return { layerIndex: li + 1, keyframeNumber: fi + 1 };
}

function cmdInsBlankKf(args) {
  var tl = applyScene(findDom(args), args);
  var li = resolveLayer(tl, args, false);
  var fi = resolveFrame(tl.layers[li], args, "frameNumber", true);
  var count = has(args, "count") ? intArg(args, "count") : 1;
  if (count < 1) throw new Error("count must be >= 1.");
  focusLayer(tl, li);
  for (var i = 0; i < count; i++) tl.insertBlankKeyframe(fi + i);
  return { layerIndex: li + 1, firstKeyframeNumber: fi + 1, count: count };
}

function cmdClearFrames(args) {
  var tl = applyScene(findDom(args), args);
  var li = resolveLayer(tl, args, true);
  var layer = tl.layers[li];
  var s = resolveFrame(layer, args, "startFrameNumber", false);
  var e = resolveFrame(layer, args, "endFrameNumber", false);
  if (e < s) throw new Error("endFrameNumber must be >= startFrameNumber.");
  focusLayer(tl, li);
  // clearFrames' end index is exclusive, so +1 makes the 1-based range inclusive.
  tl.clearFrames(s, e + 1);
  return { layerIndex: li + 1, clearedFrom: s + 1, clearedTo: e + 1 };
}

function cmdFrameLabel(args) {
  var tl = applyScene(findDom(args), args);
  var li = resolveLayer(tl, args, false);
  var layer = tl.layers[li];
  var fi = resolveFrame(layer, args, "frameNumber", false);
  var fr = layer.frames[fi];
  var label = has(args, "label") ? String(args.label) : "";
  if (!label.length) {
    fr.labelType = "none";
  } else {
    fr.name = label;
    fr.labelType = has(args, "labelType") ? String(args.labelType) : "name";
  }
  return { layerIndex: li + 1, keyframeNumber: fr.startFrame + 1, label: fr.name || "", labelType: fr.labelType };
}

function cmdFrameScript(args) {
  var tl = applyScene(findDom(args), args);
  var li = resolveLayer(tl, args, false);
  var layer = tl.layers[li];
  var fi = resolveFrame(layer, args, "frameNumber", false);
  var fr = layer.frames[fi];
  fr.actionScript = String(args.script || "");
  return { layerIndex: li + 1, keyframeNumber: fr.startFrame + 1, scriptLength: String(fr.actionScript || "").length };
}

function tweenRange(dom, tl, args) {
  var li = resolveLayer(tl, args, false);
  var layer = tl.layers[li];
  requireEditableLayer(layer);
  var s = resolveFrame(layer, args, "startFrameNumber", false);
  var e = resolveFrame(layer, args, "endFrameNumber", false);
  if (e <= s) throw new Error("endFrameNumber must be greater than startFrameNumber.");
  if (!isKeyframe(layer, s)) {
    throw new Error("Frame " + (s + 1) + " is not a keyframe. Insert one first with animate_insert_keyframe.");
  }
  var els = layer.frames[s].elements || [];
  if (!els.length) throw new Error("The keyframe at frame " + (s + 1) + " is empty; nothing to tween.");
  return { dom: dom, li: li, layer: layer, s: s, e: e, els: els };
}

function cmdClassicTween(args) {
  var dom = findDom(args);
  var tl = applyScene(dom, args);
  var r = tweenRange(dom, tl, args);
  if (!isKeyframe(r.layer, r.e)) {
    throw new Error(
      "A classic tween needs an end keyframe. Insert one at frame " + (r.e + 1) + " with animate_insert_keyframe, then move/transform it."
    );
  }
  focusLayer(tl, r.li, r.s);
  // End index is exclusive: tween every keyframe from start up to (not including) the end keyframe.
  tl.createMotionTween(r.s, r.e);
  var tt = String(r.layer.frames[r.s].tweenType || "none");
  if (tt !== "motion") throw new Error("Animate did not create the tween (tweenType is " + tt + ").");
  return { kind: "classic", layerIndex: r.li + 1, startFrameNumber: r.s + 1, endFrameNumber: r.e + 1, tweenType: tt };
}

function cmdMotionTween(args) {
  var dom = findDom(args);
  var tl = applyScene(dom, args);
  var r = tweenRange(dom, tl, args);
  // Motion tweens need exactly one symbol instance or text field; anything else makes Animate
  // ask to convert to a symbol, so refuse up front instead.
  if (r.els.length !== 1) {
    throw new Error(
      "A motion tween needs exactly one object on the keyframe (found " + r.els.length + "). Put the object on its own layer or convert the content to one symbol (animate_create_symbol_from_selection)."
    );
  }
  var t = String(r.els[0].elementType);
  if (t !== "instance" && t !== "text") {
    throw new Error(
      "A motion tween needs a symbol instance or text field, not a " + t + ". Convert it with animate_create_symbol_from_selection first."
    );
  }
  r.dom.selectNone();
  focusLayer(tl, r.li, r.s);
  // endFrame is exclusive; +1 so the span includes endFrameNumber.
  tl.createMotionObject(r.s, r.e + 1);
  var tt = String(r.layer.frames[r.s].tweenType || "none");
  if (tt === "none") throw new Error("Animate did not create the motion tween.");
  return { kind: "motion", layerIndex: r.li + 1, startFrameNumber: r.s + 1, endFrameNumber: r.e + 1, tweenType: tt };
}

// ---------------------------------------------------------------------------
// Library
// ---------------------------------------------------------------------------

function requireLibraryItem(lib, path) {
  if (!lib.itemExists(path)) throw new Error('Library item "' + path + '" not found.');
}

function cmdLibList(args) {
  var lib = findDom(args).library;
  var folder = has(args, "folderPath") ? String(args.folderPath).replace(/\/+$/, "") : "";
  var recursive = boolArg(args, "recursive", true);
  var foldersOnly = boolArg(args, "foldersOnly", false);
  var out = [];
  for (var i = 0; i < lib.items.length; i++) {
    var it = lib.items[i];
    var name = String(it.name);
    if (folder) {
      if (name.indexOf(folder + "/") !== 0) continue;
      if (!recursive && name.substring(folder.length + 1).indexOf("/") >= 0) continue;
    } else if (!recursive && name.indexOf("/") >= 0) {
      continue;
    }
    if (foldersOnly && it.itemType !== "folder") continue;
    var row = { name: name, itemType: String(it.itemType) };
    try {
      if (it.linkageClassName) row.linkageClassName = String(it.linkageClassName);
    } catch (e) {}
    out.push(row);
  }
  return { count: out.length, items: out };
}

var REG_POINTS = {
  "top left": 1, "top center": 1, "top right": 1,
  "center left": 1, "center": 1, "center right": 1,
  "bottom left": 1, "bottom center": 1, "bottom right": 1
};

function cmdSymFromSel(args) {
  var dom = findDom(args);
  if (!dom.selection || !dom.selection.length) {
    throw new Error("Nothing is selected. Select elements first (animate_select_elements).");
  }
  var name = String(args.name || "");
  if (name && dom.library.itemExists(name)) throw new Error('A library item named "' + name + '" already exists.');
  var reg = has(args, "registrationPoint") ? String(args.registrationPoint) : "center";
  if (!REG_POINTS[reg]) throw new Error("Invalid registrationPoint: " + reg);
  var type = String(args.symbolType || "movie clip");
  var sym = dom.convertToSymbol(type, name, reg);
  if (!sym) throw new Error("Animate could not convert the selection to a symbol.");
  return { name: String(sym.name || name), symbolType: type, registrationPoint: reg };
}

function cmdSymEmpty(args) {
  var dom = findDom(args);
  var name = String(args.name);
  if (dom.library.itemExists(name)) throw new Error('A library item named "' + name + '" already exists.');
  if (!dom.library.addNewItem(String(args.symbolType || "movie clip"), name)) {
    throw new Error("Animate could not create the symbol.");
  }
  return { name: name, symbolType: String(args.symbolType || "movie clip") };
}

function cmdLibPlace(args) {
  var dom = findDom(args);
  var path = String(args.libraryPath);
  requireLibraryItem(dom.library, path);
  var t = focusDrawTarget(dom, args);
  var before = t.layer.frames[t.fi].elements.length;
  var ok = dom.library.addItemToDocument({ x: Number(args.x), y: Number(args.y) }, path);
  if (ok === false) throw new Error("Animate could not place " + path + " (folders and sounds cannot be placed).");
  var els = t.layer.frames[t.fi].elements;
  return {
    placed: path,
    layerIndex: t.li + 1,
    frameNumber: t.fi + 1,
    elementIndex: els.length > before ? els.length - 1 : undefined
  };
}

function cmdLibRename(args) {
  var lib = findDom(args).library;
  var path = String(args.libraryPath);
  var newName = String(args.newName);
  if (newName.indexOf("/") >= 0) throw new Error("newName is a plain name; it cannot contain '/'. Rename keeps the item in its folder.");
  requireLibraryItem(lib, path);
  // renameItem acts on the selected item, so select exactly this one first.
  lib.selectNone();
  if (!lib.selectItem(path, true, true)) throw new Error("Could not select " + path);
  if (!lib.renameItem(newName)) throw new Error("Rename failed (is the name already taken in that folder?).");
  var slash = path.lastIndexOf("/");
  return { renamed: path, newPath: (slash >= 0 ? path.substring(0, slash + 1) : "") + newName };
}

function cmdLibDelete(args) {
  var lib = findDom(args).library;
  var path = String(args.libraryPath);
  requireLibraryItem(lib, path);
  if (!lib.deleteItem(path)) throw new Error("Delete failed for " + path);
  return { deleted: path };
}

function cmdLibFolder(args) {
  var lib = findDom(args).library;
  var p = String(args.folderPath).replace(/\/+$/, "");
  if (lib.itemExists(p)) return { created: false, folderPath: p, note: "Folder already exists." };
  if (!lib.newFolder(p)) throw new Error("Could not create library folder " + p);
  return { created: true, folderPath: p };
}

// ---------------------------------------------------------------------------
// Stage
// ---------------------------------------------------------------------------

function lastNewElement(layer, fi, before) {
  var els = layer.frames[fi].elements;
  if (els.length > before) return { el: els[els.length - 1], index: els.length - 1 };
  return null;
}

function cmdText(args) {
  var dom = findDom(args);
  var t = focusDrawTarget(dom, args);
  var x = Number(args.x) || 0;
  var y = Number(args.y) || 0;
  var w = has(args, "width") ? Number(args.width) : 240;
  var h = has(args, "height") ? Number(args.height) : 40;
  var before = t.layer.frames[t.fi].elements.length;
  // Passing the text keeps the Tools panel from switching to the Text tool.
  dom.addNewText({ left: x, top: y, right: x + w, bottom: y + h }, String(args.text));
  var created = lastNewElement(t.layer, t.fi, before);
  var applied = {};
  if (created && created.el.elementType === "text") {
    var te = created.el;
    try {
      te.textType = "static";
    } catch (eTT) {}
    if (has(args, "font")) {
      te.setTextAttr("face", String(args.font));
      applied.font = String(args.font);
    }
    if (has(args, "size")) {
      te.setTextAttr("size", Number(args.size));
      applied.size = Number(args.size);
    }
    if (has(args, "colorHex")) {
      te.setTextAttr("fillColor", String(args.colorHex));
      applied.colorHex = String(args.colorHex);
    }
    if (has(args, "alignment")) {
      te.setTextAttr("alignment", String(args.alignment));
      applied.alignment = String(args.alignment);
    }
  } else if (has(args, "font") || has(args, "size") || has(args, "colorHex") || has(args, "alignment")) {
    throw new Error("Text was added but the new text field could not be found to style it.");
  }
  dom.selectNone();
  return {
    layerIndex: t.li + 1,
    frameNumber: t.fi + 1,
    elementIndex: created ? created.index : undefined,
    styled: applied
  };
}

function checkBounds(b) {
  if (!b) throw new Error("bounds required.");
  if (!(Number(b.right) > Number(b.left)) || !(Number(b.bottom) > Number(b.top))) {
    throw new Error("bounds must have right > left and bottom > top.");
  }
  return { left: Number(b.left), top: Number(b.top), right: Number(b.right), bottom: Number(b.bottom) };
}

function cmdRect(args) {
  var dom = findDom(args);
  var b = checkBounds(args.bounds);
  var t = focusDrawTarget(dom, args);
  dom.addNewRectangle(b, Number(args.cornerRadius) || 0);
  dom.selectNone();
  return { layerIndex: t.li + 1, frameNumber: t.fi + 1, bounds: b };
}

function cmdOval(args) {
  var dom = findDom(args);
  var b = checkBounds(args.bounds);
  var t = focusDrawTarget(dom, args);
  dom.addNewOval(b);
  dom.selectNone();
  return { layerIndex: t.li + 1, frameNumber: t.fi + 1, bounds: b };
}

function cmdLine(args) {
  var dom = findDom(args);
  if (!args.from || !args.to) throw new Error("from and to points required.");
  var t = focusDrawTarget(dom, args);
  var stroke = null;
  var prevThickness = null;
  if (has(args, "strokeWidth")) {
    stroke = dom.getCustomStroke("toolbar");
    if (stroke) {
      prevThickness = stroke.thickness;
      stroke.thickness = Number(args.strokeWidth);
      dom.setCustomStroke(stroke);
    }
  }
  try {
    dom.addNewLine({ x: Number(args.from.x), y: Number(args.from.y) }, { x: Number(args.to.x), y: Number(args.to.y) });
  } finally {
    if (stroke && prevThickness !== null) {
      // Restore the user's toolbar stroke width.
      dom.selectNone();
      stroke.thickness = prevThickness;
      dom.setCustomStroke(stroke);
    }
  }
  dom.selectNone();
  return { layerIndex: t.li + 1, frameNumber: t.fi + 1, strokeWidth: has(args, "strokeWidth") ? Number(args.strokeWidth) : undefined };
}

var BLEND_MODES = {
  normal: 1, layer: 1, multiply: 1, screen: 1, overlay: 1, hardlight: 1, lighten: 1,
  darken: 1, difference: 1, add: 1, subtract: 1, invert: 1, alpha: 1, erase: 1
};

/** Check every requested property is valid for the element before changing anything. */
function validateElementProps(el, args) {
  var type = String(el.elementType);
  if (has(args, "alphaPercent") && type !== "instance") {
    throw new Error("alphaPercent only applies to symbol instances (this element is a " + type + ").");
  }
  if (has(args, "blendMode")) {
    if (type !== "instance" || String(el.symbolType) !== "movie clip") {
      throw new Error("blendMode only applies to movie clip instances.");
    }
    if (!BLEND_MODES[String(args.blendMode)]) throw new Error("Invalid blendMode: " + args.blendMode);
  }
  if (has(args, "name") && type === "shape") throw new Error("Shapes cannot have instance names.");
}

function applyElementProps(el, args) {
  if (has(args, "x")) el.x = Number(args.x);
  if (has(args, "y")) el.y = Number(args.y);
  if (has(args, "width")) el.width = Number(args.width);
  if (has(args, "height")) el.height = Number(args.height);
  if (has(args, "rotationDeg")) el.rotation = Number(args.rotationDeg);
  if (has(args, "alphaPercent")) {
    el.colorMode = "alpha";
    el.colorAlphaPercent = Number(args.alphaPercent);
  }
  if (has(args, "blendMode")) el.blendMode = String(args.blendMode);
  if (has(args, "name")) el.name = String(args.name);
}

function cmdElemProps(args) {
  var dom = findDom(args);
  var el;
  var where;
  if (has(args, "frameNumber")) {
    var ctx = resolveLayerFrameElements(dom, args);
    el = requireElement(ctx, args);
    where = { layerIndex: ctx.layerIndexUi, frameNumber: ctx.frameNumberUi, keyframeNumber: ctx.keyframeNumber };
    validateElementProps(el, args);
    applyElementProps(el, args);
    return { ok: true, target: where, element: snapshotElement(el, intArg(args, "elementIndex"), false) };
  }
  var sel = dom.selection || [];
  if (!sel.length) {
    throw new Error("Pass frameNumber + elementIndex (+ layerIndex/layerName), or select an element first.");
  }
  var idx = has(args, "elementIndex") ? intArg(args, "elementIndex") : 0;
  if (idx < 0 || idx >= sel.length) {
    throw new Error("elementIndex " + idx + " out of range for the selection (" + sel.length + " selected).");
  }
  el = sel[idx];
  validateElementProps(el, args);
  applyElementProps(el, args);
  return { ok: true, target: { selectionIndex: idx }, element: snapshotElement(el, idx, false) };
}

function cmdListFrameElements(args) {
  var dom = findDom(args);
  var ctx = resolveLayerFrameElements(dom, args);
  var includeMatrix = boolArg(args, "includeMatrix", true);
  var outList = [];
  for (var i = 0; i < ctx.elementsArray.length; i++) {
    outList.push(snapshotElement(ctx.elementsArray[i], i, includeMatrix));
  }
  return {
    sceneIndex: ctx.sceneIndexUi,
    layerIndex: ctx.layerIndexUi,
    layerName: ctx.layerName,
    frameNumber: ctx.frameNumberUi,
    keyframeNumber: ctx.keyframeNumber,
    elements: outList
  };
}

function cmdGetElementProperties(args) {
  var dom = findDom(args);
  var ctx = resolveLayerFrameElements(dom, args);
  var el = requireElement(ctx, args);
  var snap = snapshotElement(el, intArg(args, "elementIndex"), boolArg(args, "includeMatrix", true));
  snap.layerIndex = ctx.layerIndexUi;
  snap.frameNumber = ctx.frameNumberUi;
  snap.keyframeNumber = ctx.keyframeNumber;
  return snap;
}

/** Select one element on scene/layer/frame (layer defaults to 1). */
function selectTimelineElement(dom, args, additive) {
  var ctx = resolveLayerFrameElements(dom, args);
  var el = requireElement(ctx, args);
  if (ctx.layer.locked) throw new Error('Layer "' + ctx.layerName + '" is locked; elements on it cannot be selected.');
  var prev = additive ? (dom.selection || []).slice(0) : [];
  if (!additive) dom.selectNone();
  focusLayer(ctx.tl, ctx.li, ctx.fi);
  // Setting the layer selection can reset the Stage selection; rebuild it explicitly.
  prev.push(el);
  dom.selection = prev;
  return ctx;
}

function cmdFilters(args) {
  var dom = findDom(args);
  if (!args.filters || typeof args.filters.length !== "number") throw new Error("filters must be an array.");
  if (has(args, "frameNumber") && has(args, "elementIndex")) {
    selectTimelineElement(dom, args, false);
  }
  var sel = dom.selection || [];
  if (!sel.length) throw new Error("Nothing selected. Pass frameNumber + elementIndex, or select a movie clip, button or text first.");
  for (var i = 0; i < sel.length; i++) {
    var t = String(sel[i].elementType);
    if (t !== "instance" && t !== "text") throw new Error("Filters apply to movie clips, buttons and text only (selection has a " + t + ").");
  }
  dom.setFilters(args.filters);
  return { applied: args.filters.length, selectionCount: sel.length };
}

function cmdSelect(args) {
  var dom = findDom(args);
  var ctx = selectTimelineElement(dom, args, boolArg(args, "additive", false));
  var n = dom.selection ? dom.selection.length : 0;
  if (n === 0) throw new Error("Animate did not select the element.");
  return { selectionCount: n, layerIndex: ctx.layerIndexUi, frameNumber: ctx.frameNumberUi };
}

function cmdDeleteSel(args) {
  var dom = findDom(args);
  applyScene(dom, args);
  var n = dom.selection ? dom.selection.length : 0;
  if (!n) throw new Error("Nothing is selected; nothing was deleted.");
  dom.deleteSelection();
  return { deleted: n };
}

function cmdNamedScript(args) {
  if (!args || !args.scriptName) throw new Error("scriptName required.");
  if (String(args.scriptName) !== "heartbeat_smoke_test") {
    throw new Error("Unknown named script: " + args.scriptName + ". Available: heartbeat_smoke_test.");
  }
  return {
    ran: "heartbeat_smoke_test",
    ok: true,
    animateVersion: String(fl.version),
    bridgeVersion: BRIDGE_VERSION,
    openDocuments: fl.documents ? fl.documents.length : 0
  };
}
