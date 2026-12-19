// @ts-nocheck — loose mock of Animate's JSFL DOM; only what bridge.jsfl uses.
/**
 * A small in-memory model of Adobe Animate's JSFL API, used to run the real bridge.jsfl in Node.
 *
 * Calls that would open a modal dialog in real Animate (and freeze the bridge) throw
 * `DIALOG: ...` instead, based on Adobe's JSFL documentation:
 *   - document.exportPNG / exportSWF / exportSVG without bCurrentSettings=true
 *   - document.exportVideo sending to Adobe Media Encoder
 *   - document.save() / close() with prompts, fl.closeDocument(doc, true)
 *   - alert / confirm / prompt
 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as vm from "node:vm";

export class DialogError extends Error {}

function dialog(what: string): never {
  throw new DialogError("DIALOG: " + what);
}

// ---------------------------------------------------------------- FLfile (real disk)

function uriToPath(uri: string): string {
  if (!/^file:\/\/\//.test(uri)) throw new Error("Not a file URI: " + uri);
  return decodeURIComponent(uri.replace(/^file:\/\//, ""));
}

export function makeFLfile() {
  return {
    platformPathToURI(p: string) {
      return "file://" + String(p).replace(/\\/g, "/").split("/").map((s, i) => (i === 0 ? s : encodeURIComponent(s))).join("/");
    },
    uriToPlatformPath(u: string) {
      return uriToPath(u);
    },
    exists(u: string) {
      return fs.existsSync(uriToPath(u));
    },
    read(u: string) {
      const p = uriToPath(u);
      return fs.existsSync(p) ? fs.readFileSync(p, "utf8") : undefined;
    },
    write(u: string, text: string, mode?: string) {
      const p = uriToPath(u);
      if (mode === "append") fs.appendFileSync(p, text);
      else fs.writeFileSync(p, text);
      return true;
    },
    remove(u: string) {
      const p = uriToPath(u);
      if (!fs.existsSync(p)) return false;
      fs.rmSync(p, { recursive: true });
      return true;
    },
    copy(a: string, b: string) {
      const pb = uriToPath(b);
      if (fs.existsSync(pb)) return false;
      fs.copyFileSync(uriToPath(a), pb);
      return true;
    },
    createFolder(u: string) {
      fs.mkdirSync(uriToPath(u), { recursive: true });
      return true;
    },
    listFolder(u: string, kind?: string) {
      const p = uriToPath(u);
      if (!fs.existsSync(p)) return [];
      return fs.readdirSync(p).filter((n) => {
        const isDir = fs.statSync(path.join(p, n)).isDirectory();
        return kind === "files" ? !isDir : kind === "directories" ? isDir : true;
      });
    },
    getSize(u: string) {
      const p = uriToPath(u);
      return fs.existsSync(p) ? fs.statSync(p).size : 0;
    }
  };
}

// ---------------------------------------------------------------- Elements

let elementSeq = 0;
export function shape(x = 0, y = 0, w = 10, h = 10) {
  return { id: ++elementSeq, elementType: "shape", x, y, width: w, height: h, rotation: 0, name: "" };
}
export function instance(libraryItem, x = 0, y = 0) {
  return {
    id: ++elementSeq,
    elementType: "instance",
    instanceType: "symbol",
    symbolType: libraryItem.itemType,
    libraryItem,
    x,
    y,
    width: 50,
    height: 50,
    rotation: 0,
    name: "",
    colorMode: "none",
    colorAlphaPercent: 100,
    blendMode: "normal",
    filters: [],
    matrix: { a: 1, b: 0, c: 0, d: 1, tx: x, ty: y }
  };
}
function textElement(rect, text) {
  return {
    id: ++elementSeq,
    elementType: "text",
    textType: "dynamic",
    x: rect.left,
    y: rect.top,
    width: rect.right - rect.left,
    height: rect.bottom - rect.top,
    rotation: 0,
    name: "",
    attrs: {},
    filters: [],
    text,
    setTextAttr(k, v) {
      this.attrs[k] = v;
    },
    getTextString() {
      return this.text;
    }
  };
}

// ---------------------------------------------------------------- Frames / layers / timeline

function makeSpan(start, duration, elements = []) {
  return { startFrame: start, duration, elements, name: "", labelType: "none", tweenType: "none", actionScript: "" };
}

export class Layer {
  name: string;
  layerType = "normal";
  visible = true;
  locked = false;
  outline = false;
  color = "#4FFF4F";
  spans: any[];
  rigParents: Record<number, Layer> = {};
  constructor(name, frameCount = 1, elements = []) {
    this.name = name;
    this.spans = [makeSpan(0, frameCount, elements)];
  }
  get frameCount() {
    return this.spans.reduce((n, s) => n + s.duration, 0);
  }
  get frames() {
    const arr = [];
    for (const s of this.spans) for (let i = 0; i < s.duration; i++) arr.push(s);
    return arr;
  }
  spanAt(fi) {
    return this.spans.find((s) => fi >= s.startFrame && fi < s.startFrame + s.duration);
  }
  renumber() {
    let at = 0;
    for (const s of this.spans) {
      s.startFrame = at;
      at += s.duration;
    }
  }
  extendTo(fi) {
    if (fi < this.frameCount) return;
    this.spans[this.spans.length - 1].duration += fi + 1 - this.frameCount;
  }
  splitAt(fi, blank) {
    this.extendTo(fi);
    const s = this.spanAt(fi);
    if (s.startFrame === fi) {
      if (blank) s.elements = [];
      return s;
    }
    const tail = makeSpan(fi, s.startFrame + s.duration - fi, blank ? [] : s.elements.map((e) => ({ ...e, id: ++elementSeq })));
    s.duration = fi - s.startFrame;
    this.spans.splice(this.spans.indexOf(s) + 1, 0, tail);
    return tail;
  }
  setRigParentAtFrame(fi, parent) {
    if (!(parent instanceof Layer)) throw new Error("setRigParentAtFrame: parent must be a Layer");
    this.rigParents[fi] = parent;
  }
}

export class Timeline {
  name: string;
  layers: Layer[];
  currentLayer = 0;
  currentFrame = 0;
  selectedLayers = [0];
  constructor(name, layers) {
    this.name = name;
    this.layers = layers;
  }
  get frameCount() {
    return Math.max(0, ...this.layers.map((l) => l.frameCount));
  }
  setSelectedLayers(i, replace = true) {
    if (i < 0 || i >= this.layers.length) throw new Error("setSelectedLayers: bad index");
    this.selectedLayers = replace ? [i] : [...this.selectedLayers, i];
    this.currentLayer = i;
  }
  cur() {
    return this.layers[this.currentLayer];
  }
  addNewLayer(name, type = "normal", above = true) {
    const l = new Layer(name || "Layer " + (this.layers.length + 1), this.frameCount || 1);
    l.layerType = type;
    const idx = above ? this.currentLayer : this.currentLayer + 1;
    this.layers.splice(idx, 0, l);
    this.currentLayer = idx;
    return idx;
  }
  deleteLayer(i) {
    this.layers.splice(i, 1);
    this.currentLayer = Math.min(this.currentLayer, this.layers.length - 1);
  }
  reorderLayer(from, by, before = true) {
    const [l] = this.layers.splice(from, 1);
    let target = this.layers.indexOf(this.layers[by > from ? by - 1 : by]);
    if (!before) target += 1;
    this.layers.splice(target, 0, l);
  }
  insertFrames(n, all, idx) {
    const layers = all ? this.layers : [this.cur()];
    for (const l of layers) {
      l.extendTo(idx);
      l.spanAt(Math.min(idx, l.frameCount - 1)).duration += n;
      l.renumber();
    }
  }
  insertKeyframe(fi) {
    this.cur().splitAt(fi, false);
  }
  insertBlankKeyframe(fi) {
    this.cur().splitAt(fi, true);
  }
  clearFrames(s, e) {
    if (e === undefined) e = s;
    const l = this.cur();
    for (let f = s; f < Math.max(e, s + 1) && f < l.frameCount; f++) l.spanAt(f).elements = [];
    this.lastClear = [s, e];
  }
  createMotionTween(s, e) {
    if (e === undefined) e = s;
    const l = this.cur();
    for (const span of l.spans) {
      if (span.startFrame >= s && span.startFrame < Math.max(e, s + 1)) span.tweenType = "motion";
    }
  }
  createMotionObject(s, e) {
    const l = this.cur();
    const span = l.spanAt(s);
    if (span.elements.length !== 1 || span.elements[0].elementType === "shape") {
      dialog("Convert selection to symbol for tween?");
    }
    if (e > l.frameCount) throw new Error("createMotionObject past layer end");
    span.tweenType = "motion object";
    this.lastMotionObject = [s, e];
  }
}

// ---------------------------------------------------------------- Library

export class Library {
  items: any[] = [];
  selected: any[] = [];
  find(p) {
    return this.items.find((i) => i.name === p);
  }
  itemExists(p) {
    return !!this.find(p);
  }
  addNewItem(type, name) {
    if (this.itemExists(name)) return false;
    this.items.push({ name, itemType: type });
    return true;
  }
  newFolder(p) {
    const parts = p.split("/");
    for (let i = 1; i <= parts.length; i++) {
      const sub = parts.slice(0, i).join("/");
      if (!this.itemExists(sub)) this.items.push({ name: sub, itemType: "folder" });
    }
    return true;
  }
  selectNone() {
    this.selected = [];
  }
  selectItem(p, replace = true, select = true) {
    const it = this.find(p);
    if (!it) return false;
    if (replace) this.selected = [];
    if (select) this.selected.push(it);
    return true;
  }
  renameItem(newName) {
    if (this.selected.length !== 1) return false;
    const it = this.selected[0];
    const slash = it.name.lastIndexOf("/");
    const full = (slash >= 0 ? it.name.slice(0, slash + 1) : "") + newName;
    if (this.itemExists(full)) return false;
    it.name = full;
    return true;
  }
  deleteItem(p) {
    const before = this.items.length;
    this.items = this.items.filter((i) => i.name !== p && !i.name.startsWith(p + "/"));
    return this.items.length < before;
  }
  addItemToDocument() {
    throw new Error("bound per document");
  }
}

// ---------------------------------------------------------------- Document

export class Document {
  name: string;
  pathURI = "";
  width = 550;
  height = 400;
  frameRate = 24;
  backgroundColor = "#FFFFFF";
  type: string;
  timelines: Timeline[];
  currentTimeline = 0;
  library = new Library();
  _selection: any[] = [];
  stroke = { thickness: 1, color: "#000000" };
  exports: any[] = [];
  closed = false;
  published = 0;
  constructor(fl, name, type = "htmlcanvas") {
    this.fl = fl;
    this.name = name;
    this.type = type;
    this.timelines = [new Timeline("Scene 1", [new Layer("Layer_1", 1)])];
    this.library.addItemToDocument = (pos, p) => {
      const it = this.library.find(p);
      if (!it || it.itemType === "folder") return false;
      this.drawAt(instance(it, pos.x, pos.y));
      return true;
    };
  }
  get selection() {
    return this._selection;
  }
  set selection(arr) {
    if (!Array.isArray(arr)) throw new Error("selection must be an array");
    this._selection = arr.slice();
  }
  getTimeline() {
    return this.timelines[this.currentTimeline];
  }
  editScene(i) {
    if (i < 0 || i >= this.timelines.length) throw new Error("editScene: bad index");
    this.currentTimeline = i;
  }
  addNewScene(name) {
    if (name && this.timelines.some((t) => t.name === name)) return false;
    this.timelines.splice(this.currentTimeline + 1, 0, new Timeline(name || "Scene " + (this.timelines.length + 1), [new Layer("Layer_1", 1)]));
    this.currentTimeline += 1;
    return true;
  }
  selectNone() {
    this._selection = [];
  }
  drawAt(el) {
    const tl = this.getTimeline();
    const l = tl.cur();
    if (l.locked) throw new Error("mock: drew on locked layer");
    l.spanAt(tl.currentFrame).elements.push(el);
    this._selection = [el];
    return el;
  }
  addNewRectangle(b, r) {
    this.drawAt({ ...shape(b.left, b.top, b.right - b.left, b.bottom - b.top), roundness: r });
  }
  addNewOval(b) {
    this.drawAt({ ...shape(b.left, b.top, b.right - b.left, b.bottom - b.top), oval: true });
  }
  addNewLine(a, b) {
    this.drawAt({ ...shape(a.x, a.y, b.x - a.x, b.y - a.y), line: true, thickness: this.stroke.thickness });
  }
  addNewText(rect, text) {
    if (text === undefined) dialog("switches to Text tool");
    this.drawAt(textElement(rect, text));
  }
  getCustomStroke(where) {
    if (where !== "toolbar") return undefined;
    return { ...this.stroke };
  }
  setCustomStroke(s) {
    this.stroke = { ...s };
  }
  convertToSymbol(type, name, reg) {
    if (!["movie clip", "graphic", "button"].includes(type)) throw new Error("convertToSymbol: bad type " + type);
    const regs = ["top left", "top center", "top right", "center left", "center", "center right", "bottom left", "bottom center", "bottom right"];
    if (!regs.includes(reg)) throw new Error("convertToSymbol: bad registration point " + reg);
    if (!this._selection.length) return null;
    const item = { name: name || "Symbol " + (this.library.items.length + 1), itemType: type };
    this.library.items.push(item);
    const tl = this.getTimeline();
    const span = tl.cur().spanAt(tl.currentFrame);
    span.elements = span.elements.filter((e) => !this._selection.includes(e));
    const inst = instance(item);
    span.elements.push(inst);
    this._selection = [inst];
    return item;
  }
  setFilters(f) {
    for (const el of this._selection) el.filters = f;
  }
  deleteSelection() {
    for (const tl of this.timelines)
      for (const l of tl.layers) for (const s of l.spans) s.elements = s.elements.filter((e) => !this._selection.includes(e));
    this._selection = [];
  }
  writeExport(uri, kind) {
    const p = uriToPath(uri);
    if (!fs.existsSync(path.dirname(p))) throw new Error("mock: export folder missing " + path.dirname(p));
    fs.writeFileSync(p, kind);
    this.exports.push({ kind, uri, frame: this.getTimeline().currentFrame, scene: this.currentTimeline });
  }
  exportPNG(uri, cur, frame) {
    if (!uri) dialog("Export Movie");
    if (cur !== true) dialog("Export PNG settings");
    if (frame) this.writeExport(uri, "png");
    else for (let i = 0; i < this.getTimeline().frameCount; i++) this.writeExport(uri.replace(/\.png$/, String(i + 1).padStart(4, "0") + ".png"), "png-seq");
    return true;
  }
  exportSVG(uriNoExt, cur, frame) {
    if (cur !== true) dialog("Export SVG settings");
    if (/\.svg$/i.test(uriNoExt)) throw new Error("mock: exportSVG expects a path without extension");
    this.writeExport(uriNoExt + ".svg", frame ? "svg" : "svg-seq");
  }
  exportSWF(uri, cur) {
    if (!uri || cur !== true) dialog("Export Flash Player");
    this.writeExport(uri, "swf");
  }
  exportVideo(uri, ame, transparent, stopAtFrame, n) {
    if (ame !== false) throw new Error("mock: exportVideo would launch Adobe Media Encoder");
    if (typeof uri !== "string" || !uri.startsWith("file:")) throw new Error("mock: exportVideo first arg must be URI");
    this.writeExport(uri, "video");
  }
  publish() {
    this.published += 1;
  }
  save(okToSaveAs) {
    if (!this.pathURI && okToSaveAs !== false) dialog("Save As");
    return true;
  }
  close(prompt) {
    if (prompt !== false) dialog("Save changes?");
    this.fl.documents.splice(this.fl.documents.indexOf(this), 1);
    this.closed = true;
  }
}

// ---------------------------------------------------------------- fl + sandbox

export function makeFl() {
  const fl: any = {
    version: "MAC 24,0,0,0 (mock)",
    documents: [] as Document[],
    active: null as Document | null,
    idleMessage: true,
    idleCalls: [] as boolean[],
    getDocumentDOM() {
      return this.active;
    },
    createDocument(type = "timeline") {
      if (!["timeline", "htmlcanvas", "vrPanoDoc", "vr360Doc"].includes(type)) return undefined;
      const d = new Document(this, "Untitled-" + (this.documents.length + 1), type);
      this.documents.push(d);
      this.active = d;
      return d;
    },
    openDocument(uri) {
      if (!fs.existsSync(uriToPath(uri))) throw new Error("mock: script cancelled, file not found");
      const d = new Document(this, path.basename(uriToPath(uri)));
      d.pathURI = uri;
      this.documents.push(d);
      this.active = d;
      return d;
    },
    saveDocument(doc, uri) {
      if (uri) doc.pathURI = uri;
      if (!doc.pathURI) dialog("Save As (fl.saveDocument without a path on an untitled doc)");
      fs.writeFileSync(uriToPath(doc.pathURI), "FLA");
      doc.saved = true;
      return true;
    },
    closeDocument(doc, prompt) {
      if (prompt !== false) dialog("Save changes?");
      this.documents.splice(this.documents.indexOf(doc), 1);
      doc.closed = true;
      if (this.active === doc) this.active = this.documents[0] || null;
    },
    showIdleMessage(v) {
      this.idleMessage = v;
      this.idleCalls.push(v);
    }
  };
  return fl;
}

/** Load bridge.jsfl into a fresh VM context with the mock Animate globals. */
export function loadBridge(jsflPath: string, fl = makeFl()) {
  const FLfile = makeFLfile();
  const context: any = {
    fl,
    FLfile,
    alert: () => dialog("alert"),
    confirm: () => dialog("confirm"),
    prompt: () => dialog("prompt")
  };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(jsflPath, "utf8"), context, { filename: "bridge.jsfl" });
  return { ctx: context, fl, FLfile };
}
