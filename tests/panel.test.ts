/**
 * Loads the CEP panel script (src/cep/client/js/main.js) with a fake CSInterface whose evalScript
 * answers slowly, and checks the panel never has more than one JSFL call in flight.
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import * as vm from "node:vm";

const MAIN_JS = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "cep", "client", "js", "main.js");

function runPanel(evalDelayMs: (script: string) => number, runForMs: number) {
  let inFlight = 0;
  let maxInFlight = 0;
  const calls: string[] = [];
  const intervals: NodeJS.Timeout[] = [];

  class FakeCSInterface {
    getSystemPath(kind: string) {
      return kind === "extension" ? "/ext/root" : "/Users/me/Documents";
    }
    evalScript(script: string, cb: (res: string) => void) {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const fn = /"(heartbeat|pollOnePendingCommand)"/.exec(script)?.[1] ?? "?";
      calls.push(fn);
      setTimeout(() => {
        inFlight -= 1;
        cb(fn === "heartbeat" ? "{}" : "idle");
      }, evalDelayMs(fn));
    }
  }

  const el = () => ({ className: "", textContent: "", innerHTML: "" });
  const context: any = {
    window: {
      SystemPath: { EXTENSION: "extension", MY_DOCUMENTS: "myDocuments" },
      cep: { fs: { readFile: () => ({ err: 1 }), readdir: () => ({ err: 1 }) } }
    },
    document: { getElementById: () => el() },
    CSInterface: FakeCSInterface,
    setTimeout,
    clearTimeout,
    setInterval: (fn: () => void, ms: number) => {
      const h = setInterval(fn, ms);
      intervals.push(h);
      return h;
    },
    Date,
    JSON
  };
  context.window.document = context.document;
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(MAIN_JS, "utf8"), context);

  return new Promise<{ maxInFlight: number; calls: string[] }>((resolve) => {
    setTimeout(() => {
      intervals.forEach(clearInterval);
      resolve({ maxInFlight, calls });
    }, runForMs);
  });
}

describe("CEP panel scheduler", () => {
  it("never overlaps JSFL calls even when each takes longer than the poll interval", async () => {
    const r = await runPanel(() => 700, 3_000);
    assert.equal(r.maxInFlight, 1);
    assert.ok(r.calls.length >= 3 && r.calls.length <= 5, `expected ~4 sequential calls, got ${r.calls.length}`);
    assert.equal(r.calls[0], "heartbeat");
    assert.ok(r.calls.includes("pollOnePendingCommand"));
  });

  it("polls steadily when Animate answers quickly", async () => {
    const r = await runPanel(() => 5, 2_000);
    assert.equal(r.maxInFlight, 1);
    const polls = r.calls.filter((c) => c === "pollOnePendingCommand").length;
    assert.ok(polls >= 3, `expected several polls, got ${polls}`);
  });
});
