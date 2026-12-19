# Adobe Animate MCP

Model Context Protocol (MCP) server for **Adobe Animate**. A small **CEP panel** polls a filesystem queue under `~/Documents/animate-mcp-bridge/` and runs **JSFL** so Node.js MCP tools can drive the open FLA.

## Requirements

- **Node.js** 18+ (20+ recommended)
- **Adobe Animate** with CEP support
- The **Adobe Animate MCP Bridge** CEP extension installed and open while you use MCP

## Install

```bash
npm install
npm run build
npm run install-extension
```

`install-extension` copies `build/extension/com.krishnumorla.animatemcp.bridge` into your user CEP extensions folder:

- **macOS:** `~/Library/Application Support/Adobe/CEP/extensions/`
- **Windows:** `%APPDATA%\Adobe\CEP\extensions\`

**Upgrading from 1.0.x:** the extension folder was renamed from `com.adobe.animatemcp.bridge` to `com.krishnumorla.animatemcp.bridge` (the old ID used Adobe's namespace). `npm run install-extension` removes the old folder automatically. Restart Animate afterwards.

### Unsigned extensions (CEP debug)

If the panel does not appear, enable debug mode for your CSXS line (version must match your Animate/CEP stack), then restart Animate. Example for **CSXS.11** on macOS:

```bash
defaults write com.adobe.CSXS.11 PlayerDebugMode 1
```

On Windows, add a `DWORD` `PlayerDebugMode` = `1` under the corresponding `HKEY_CURRENT_USER\Software\Adobe\CSXS.<N>` key (see Adobe CEP documentation).

## MCP client configuration

Point your MCP host at the built server (`build/index.js`). This repo ships a template [`.mcp.json`](./.mcp.json); replace `/ABSOLUTE/PATH/TO/adobe-animate-mcp` with your clone path:

```json
{
  "mcpServers": {
    "AdobeAnimateMCP": {
      "command": "node",
      "args": ["/ABSOLUTE/PATH/TO/adobe-animate-mcp/build/index.js"]
    }
  }
}
```

## Usage

1. Open **Adobe Animate** and load an FLA.
2. Open **Window > Extensions > Adobe Animate MCP Bridge** and leave the panel open (it polls the queue and calls `heartbeat`).
3. Start your MCP client so it launches `build/index.js` over stdio.
4. Invoke tools such as `animate_get_document_info` or `animate_list_layers`. The server writes `command-<uuid>.json` into `~/Documents/animate-mcp-bridge/`; the panel runs JSFL to process pending files and writes `result-<uuid>.json`.

### Conventions

- **Indexes are 1-based**, as in Animate's UI: `sceneIndex`, `layerIndex` (top layer = 1), `frameNumber`, `startFrameNumber`/`endFrameNumber` (inclusive), `newLayerIndex`.
- **`elementIndex` is 0-based**: the position in the list returned by `animate_list_frame_elements`.
- Element and drawing tools default to layer 1. Destructive layer tools (`animate_rename_layer`, `animate_delete_layer`, `animate_clear_frames`, `animate_set_layer_properties`) require `layerIndex` or `layerName`.
- Failures come back as MCP errors (`isError: true`) with a message that says what to fix. Unsupported or invalid arguments are rejected, never silently ignored.

### What the bridge guarantees

- **No modal dialogs.** Every export/save/close/publish call uses the JSFL arguments that skip Animate's dialogs. A document that has never been saved needs an explicit path (`saveAsPlatformPath`) or `mode: "discard"` when closing. `fl.showIdleMessage(false)` is set while a command runs, so long exports don't trigger the "script is running slowly" warning.
- **One call at a time.** The panel waits for each JSFL call to finish before it starts the next, so a long export can't stack up queued calls inside Animate.
- **No surprise late execution.** Each command carries an expiry. If the MCP client gives up before Animate starts it, the command is withdrawn and never runs.
- **A bad file can't jam the queue.** Commands are written atomically. Unreadable command files are removed and logged. Results are retried until they parse.
- **The queue folder stays small.** Finished command files are deleted. Results are kept for 15 minutes (for `animate_get_results`), and `logs.txt` rotates at 512 KB.

Export and publish calls wait up to 10 minutes. Other calls wait 2 minutes.

### Security

The queue folder `~/Documents/animate-mcp-bridge/` is the bridge's only input. Any program running as your user that can write there can drive Animate through it. That includes setting frame scripts (`animate_set_frame_action_script`, which end up in published output) and saving or exporting files to any path your user can write. Only run the bridge on a machine and account you trust, and close the panel when you aren't using it.

### Diagnostics

- `animate_bridge_status` — heartbeat from `state.json` and hints if the bridge is stale.
- `animate_get_help` — command list surfaced to the MCP client.

### Geometry reads and frame snapshots

Use structured reads as the source of truth for poses; use snapshots to visually verify renders (especially tween midpoints).

- **`animate_list_frame_elements`** — returns every element on a layer frame with `elementIndex`, `x`, `y`, `width`, `height`, `rotationDeg`, `alphaPercent`, optional `matrix`, `libraryItemName`, `text`, etc. Same layer/frame targeting as **`animate_set_element_properties`** (`layerIndex` defaults to **1** when omitted).
- **`animate_get_element_properties`** — reads one element by **`elementIndex`** on that layer/frame.
- **`animate_export_frame_snapshot`** — writes one **PNG** or **SVG** image of the Stage at **`sceneIndex`** + **`frameNumber`**, using the current export settings (no dialog), confirms the file exists, then restores the previous scene and playhead.

**Limits:** Values match **keyframes** reliably; tween midpoint geometry vs **Properties** may differ by document type — validate in Animate. Snapshots prove visual output but do not replace numeric geometry for automation.

### Troubleshooting

- **A dialog is open in Animate** (missing fonts when opening a file, a crash-recovery prompt and so on): the bridge can't run anything until it's closed. Calls time out with "the command was withdrawn". Close the dialog and retry. None of the bridge's own commands open dialogs.
- **"Animate is still running this command":** a long export or publish is in progress. Don't resend it. Call `animate_get_results` with the `commandId` from the error later.

- **`animate_bridge_status` not healthy — no `state.json`:** reopen **Window → Extensions → Adobe Animate MCP Bridge** and reinstall the extension (`npm run build && npm run install-extension`) after CEP tweaks; enable PlayerDebugMode for unsigned panels (see above).
- **MCP calls time out (~2 min)** while **`queueSnapshot.pendingCommands` stays `1`** in **`animate_bridge_status`:** JSFL usually did not consume the queue — panel closed, ExtendScript failing, or mismatched **`~/Documents/animate-mcp-bridge`** (Node writes here; **`logs.txt`** in the same folder has JSFL lines). Rebuild reinstall so **`host/bridge.jsfl`** exists next to **`client/`** inside the bundle.
- **Cursor / MCP stalls or long waits:** the client interrupting requests is unrelated to Node; retry when Animate has focus with the bridge panel visibly updating.
- **Panel is blank (no task list):** run **`npm run build && npm run install-extension`**, quit Animate, reopen **Window → Extensions → Adobe Animate MCP Bridge**. You should see **MCP tasks** (empty until the first tool call) and a **JSFL** strip with heartbeat info once `state.json` exists. If it stays empty, copy **`build/extension/com.krishnumorla.animatemcp.bridge`** manually into your CEP extensions folder (see Install).

### CEP panel remote debugging

The built bundle includes **`.debug`** next to **`CSXS/`** declaring `<Host Name="FLPR" Port="8708"/>`. With **PlayerDebugMode** enabled (see above), restart Animate, open the bridge panel, then in Chrome open **`http://127.0.0.1:8708`** — select the Adobe Animate MCP Bridge target to inspect the panel (**Console**, DOM under **`#task-list`**, ExtendScript callbacks). Confirm the port matches `build/extension/com.krishnumorla.animatemcp.bridge/.debug` if debugging fails.

### If `heartbeat` never creates `state.json` (fallback)

The panel resolves **`bridge.jsfl`** via a **`file:///` URI with percent-encoded path segments** (`Application%20Support`, …). If **`fl.runScript(fileUri, ...)` still fails**, set **`LOAD_INLINE_JSFL = true`** near the top of **`src/cep/client/js/main.js`**, then **`npm run build`**, **`npm run install-extension`**, restart Animate — the panel reads **`host/bridge.jsfl`** via **`cep.fs.readFile`** and runs it in one **`evalScript`** together with **`heartbeat`** / **`pollOnePendingCommand`** (heavier CPU than `fl.runScript`).

## Developing

```bash
npm run build
npm test
npm run typecheck
```

`npm run typecheck` bundles the TypeScript entry with esbuild (fast sanity check).

`npm test` covers three things:
- **Queue protocol:** atomic writes, expiry and withdrawal on timeout, retrying half-written results, pruning.
- **Bridge integration:** runs the real `src/host/bridge.jsfl` through the file queue against an in-memory Animate mock (`tests/helpers/animateMock.ts`). The mock throws on any JSFL call that would open a modal dialog in real Animate, so these tests catch hang regressions.
- **Panel scheduler:** loads the CEP panel script with a slow fake `CSInterface` and checks that JSFL calls never overlap.

The mock follows Adobe's JSFL documentation, but it isn't Animate. Before a release, still run the manual smoke checklist below in Animate itself.

Full **`tsc` semantic checking** (`npm run typecheck:tsc`) may use multiple GB of RAM because of MCP SDK + Zod inference; skip it if your machine hits **JavaScript heap out of memory**.

## Manual smoke checklist (Adobe Animate)

Use this when verifying a real installation (not automated in CI):

1. Build and install the extension (`npm run build`, `npm run install-extension`). Restart Animate.
2. Open the bridge panel — the top strip should show **heartbeat** timing once `state.json` exists; call any MCP tool and confirm a row appears under **MCP tasks** (status pending → running → completed) and `logs.txt` updates when JSFL runs.
3. From a terminal MCP client or test harness, call `animate_bridge_status` — expect `healthy` when the panel runs.
4. With a document open, call `animate_get_document_info` and confirm structured document metadata returns without timeout.
5. On a layer with content at frame **1**, call **`animate_list_frame_elements`** (`frameNumber: 1`) — confirm **`elementIndex`** and **`x`/`y`/`rotationDeg`** align with **Properties** for a keyframe.
6. Call **`animate_get_element_properties`** with the same targeting and one **`elementIndex`** from step 5 — confirm it matches that list entry.
7. Call **`animate_export_frame_snapshot`** with an absolute **`outputPathPlatform`** — confirm the file appears and matches the Stage at that frame; confirm the timeline playhead returns where it was before the call.

## License

MIT — see [LICENSE](./LICENSE).
