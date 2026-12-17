# Changelog

## 0.10.1 — Live As-You-Type Linting & Broader Verible/Optional Tool Discovery
- **Live As-You-Type Syntax Checking (`src/extension.js`, `src/hdlDiagnostics.js`):** Typing in any `.sv`/`.v`/`.vhd` editor now schedules a debounced (`450ms`) `slang`/`ghdl` lint pass automatically before saving. Unsaved buffer edits are linted via a temporary file whose diagnostics are remapped back to the real source file and cleaned up automatically.
- **Broader Optional Tool Discovery (`src/extension.js`):** `resolveOptionalBin()` now checks common binary directories (`/opt/homebrew/bin`, `/usr/local/bin`, `~/oss-cad-suite/bin`, `~/.local/bin`, `~/bin`, `~/.cargo/bin`, plus the configured `yosys`/`slang` bin directory) when GUI-launched VS Code omits them from `PATH`, and improves missing-Verible guidance (`brew install verible` or `rtlStudio.veribleFormatPath`).

## 0.10.0 — External HDL LSP & Verible, Built-In MCP Server, and VUnit/cocotb/WCP Verification
- **External HDL LSP & Verible Formatting/Linting (`src/lspClient.js`, `src/hdlLspManager.js`, `src/veribleTools.js`):**
  - Added zero-dependency LSP 3.17 stdio client (`LspClient`) and `HdlLspManager` for optional `slang-server` (SV/Verilog) and `vhdl_ls` (VHDL) with separate `DiagnosticCollection` ownership, auto-generated `.slang/server.json` & `vhdl_ls.toml` configs (never overwriting user files), and automatic shutdown on `deactivate()`.
  - Added `verible-verilog-format` document formatting provider (`rtlStudio.formatDocument`) and `verible-verilog-lint` style linting command (`rtlStudio.veribleLint`).
- **Built-In Read-Only MCP Server & Waveform Metadata (`src/mcpServer.js`, `src/waveformMetadata.js`, `scripts/mcp-stdio-launcher.js`):**
  - Added localhost-only (`127.0.0.1`) Streamable HTTP MCP server (`McpHttpServer` + `McpRouter`) with 11 read-only tools (`rtl_list_projects`, `rtl_get_hierarchy`, `rtl_find_definition`, `rtl_find_references`, `rtl_list_symbols`, `rtl_lint_project`, `rtl_get_diagnostics`, `rtl_get_schematic_summary`, `rtl_get_fsm_summary`, `rtl_list_waveforms`, `rtl_query_waveform_metadata`), Host/Origin checks, optional Bearer token auth, and zero-Python `.vcd`/`.fst` metadata inspection.
  - Added `rtlStudio.toggleMcpServer`, `rtlStudio.copyMcpConfig`, and `rtlStudio.mcp.*` settings (disabled by default).
- **VUnit, cocotb & WCP Waveform Integration (`src/verificationRunners.js`, `src/wcpClient.js`):**
  - Added VUnit (`run.py`) and cocotb (`Makefile`) suite runners (`rtlStudio.runVunitSuite`, `rtlStudio.runCocotbSuite`) with JUnit/xUnit XML parsing and process-tree cleanup.
  - Added Waveform Control Protocol (WCP) TCP client (`WcpClient`) and `rtlStudio.sendSignalToWaveform` command to send hierarchical signal candidates directly to Surfer/VaporView.
- **Settings:** Added `rtlStudio.enableExternalLsp`, `rtlStudio.slangServerPath`, `rtlStudio.vhdlLsPath`, `rtlStudio.veribleFormatPath`, `rtlStudio.veribleLintPath`, `rtlStudio.mcp.enabled`, `rtlStudio.mcp.port`, `rtlStudio.mcp.requireAuth`, `rtlStudio.pythonPath`, and `rtlStudio.wcpPort` (all scoped to Global Settings).
- **Tests:** Added `test/lspAndVerible.test.js`, `test/mcpServer.test.js`, and `test/verificationAndWcp.test.js`.

## 0.9.6 — Re-index HDL Workspace Clears & Rebuilds Schematic Cache
- **Clear & Rebuild Schematic Cache on Re-index (`src/extension.js`):** Selecting **Tasks → Re-index HDL Workspace** (`rtlSchematic.refreshHierarchy`) now clears both the in-memory `graphCache` and persistent disk `artifactCache`, invalidates lint caches, re-indexes the HDL workspace, and rebuilds the schematic cache for the active project's top-level modules (and refreshes any currently open schematic panel).

## 0.9.5 — Schematic Disk-Cache Invalidation for Portless Testbenches & `slang` PATH Fallback
- **Invalidate Stale Empty Schematic Cache (`src/extension.js`):** Bumped the schematic disk-cache key (`schemaVersion: 2`) and added an `isEmptyGraph` guard so previously cached empty graphs from older versions (`topPorts: []`, `blocks: []`, `nets: []`) are never served or re-cached.
- **`slang` PATH Fallback (`src/slangTbRunner.js`):** `resolveSlangBinary()` now falls back to `toolPaths.findOnPath('slang')` if `slang` is on `PATH` outside the configured `yosys` sibling directory.

## 0.9.4 — Testbench Schematics, Console vs. Waveform Simulation & Auto-Trace Hook
- **Blank Schematic Fix for Portless Testbenches (`src/yosysRunner.js`):** When Yosys `read_slang` / `yosys -m ghdl` succeeds with an empty graph (`topPorts: []`, `blocks: []`, `nets: []`) on portless behavioral testbenches (such as `counter_down_tb.sv` and `counter_up_tb.sv`), `elaborateModule()` now automatically falls back to `elaborateTestbenchWithSlang()` (SV/Verilog) or `elaborateVhdlTestbench()` (VHDL) so DUT instances, clock generators, stimulus blocks, and nets render immediately.
- **Separate Console Output vs. Waveform Simulation Buttons (`package.json`, `src/extension.js`, `media/play-waveform-{light,dark}.svg`):**
  - **Run Testbench (Console Output)** (regular play icon `▶`): runs Verilator simulation for `$display` console output without generating waveform files (falling back to `slang` if Verilator is not installed; for VHDL, runs `ghdl -r` without `--fst=...`).
  - **Run Simulation & Generate Waveform** (play-with-waveform icon): runs full simulation and generates waveforms, archiving the previous waveform (`wave_{datetime}.fst`/`.vcd`) and updating **Testbenches - Output**.
- **Automatic Verilator Waveform Hook & Format Fallback (`src/toolArgs.js`, `src/extension.js`):** When an SV/Verilog testbench has no `$dumpfile`/`$dumpvars` call, RTLStudio injects a temporary SystemVerilog `bind` module (`__rtl_studio_wave_hook`) to dump all signals without modifying user source files, adds `-Wno-TIMESCALEMOD` for mixed-timescale designs, and automatically tries `--trace-fst` (`.fst`) with fallback to `--trace` (`.vcd`) if `lz4` is unavailable.
- **Tests:** Updated `test/toolArgs.test.js` and added `test/testbenchSimAndWaveform.test.js` covering the two-button UI wiring, empty-graph schematic fallback, and live Verilator console-only vs. waveform-enabled runs on `counter_down_tb` and `counter_up_tb`.

## 0.9.3 — Automatic VHDL Blackbox Stubs for Mixed-Language Verilog/SV Projects
- **Mixed-Language VHDL Blackbox Stub Generator (`src/vhdlStubGen.js`):** Automatically parses VHDL entities, generics, ports, and dependent package integer constants (e.g. `C_DBUS_WIDTH-1 downto 0`) and generates temporary Verilog-2001/SV `(* blackbox *)` module stubs whenever a `.v`/`.sv` file instantiates VHDL entities from the project. Matches module, generic, and port names case-insensitively across the Verilog↔VHDL boundary and cleans up temporary stub files automatically.
- **Integrated Across Linting, Schematics & Testbench Checks (`src/hdlDiagnostics.js`, `src/yosysRunner.js`, `src/slangTbRunner.js`, `src/extension.js`):**
  - `slang` diagnostics (`HdlDiagnosticsManager`) no longer report false `unknown module` errors on mixed-language Verilog testbenches (such as `tf64_pcie_trn.v` instantiating VHDL `tlpControl`, `bram_Control`, and `FIFO_wrapper`), and any diagnostics originating inside the temporary stub file are filtered out.
  - Yosys `read_slang` / `read_verilog`, `slang --ast-json` testbench schematics, gate-level stats (`estimateGateStats`), and **Run Testbench** checks automatically include the generated stubs and remap submodule `defSrc` / **Open DUT** links back to the real `.vhd` entity declaration line for drill-down and cross-probing.
- **Tests:** Added `test/mixedLanguageStubs.test.js` covering VHDL constant evaluation, entity/generic/port parsing, case-insensitive Verilog↔VHDL stub generation, pure-SV no-op behavior, `defSrc` remapping, real mixed-language PCIe SG DMA testbench verification, and full pipeline wiring.

## 0.9.1 — Per-Project Testbench/Output Isolation, Waveform History & Sim Cleanup Task
- **Per-Project Testbenches & Outputs Isolation (`src/projectManager.js`, `src/sidebarViews.js`):** Scoped **Testbenches** (`getTestbenchEntries`) and **Testbenches - Output** (`findWaveformFiles`, `getWaveformHistory`, `getTbResults`) strictly to the active project's source folders, libraries, and simulation directory (`sim/work`), eliminating stale testbenches and waveform files from other projects in the same workspace.
- **Clean-Slate New Projects & Saved Menu State (`src/projectManager.js`, `src/extension.js`):** Adding a new project (or switching projects) now persists the outgoing project's `testbenches`, `tbResults`, and `waveformHistory` in `.rtl-studio.json`, starts the new project with a clean slate, and automatically discovers testbenches as soon as source folders or libraries are added to the new project.
- **Simulation Waveform Archiving & 3-Item History Cap (`src/projectManager.js`, `src/extension.js`, `src/sidebarViews.js`):** Before a new simulation overwrites the previous waveform in `sim/work`, the previous waveform is preserved by renaming it to `wave_{YYYYMMDD_HHMMSS}.fst` (keeping its original extension). New simulation outputs and waveforms are prepended to the top of **Testbenches - Output** with up to **3** waveform files shown in menu history while older waveform files remain untouched on disk.
- **Clean Simulation Results Task (`src/sidebarViews.js`, `src/extension.js`, `package.json`):** Added **Clean Simulation Results (wipe sim/work)** (`rtlStudio.cleanSimResults`) to the **Tasks** sidebar view to confirm and wipe the active project's `sim/work` directory and clear its output history.
- **Marketplace VSIX Packaging Fix (`build_vsix.py`):** Packaged `LICENSE` as `extension/LICENSE.txt` and generated dot-free OPC `[Content_Types].xml` entries covering all packaged file extensions for Visual Studio Marketplace validation.
- **Tests:** Added `test/projectIsolationAndSim.test.js` covering per-project testbench/waveform isolation, project menu persistence/clean-slate creation, `wave_{datetime}.fst` archiving with 3-item menu cap, and `sim/work` cleanup.

## 0.9.0 — Persistent Content-Hash Caching, Incremental Indexing/Linting & Webview Rendering Optimizations
- **Persistent Content-Hash Artifact Cache (`src/artifactCache.js`, `src/extension.js`):** Added a two-tier (in-memory + persistent disk JSON LRU, up to 64 entries) cache keyed by SHA-256 hash of all contributing HDL file contents, top module/state variable, language standards, tool arguments, and tool paths. Schematic elaboration graphs (`yosys` + `dot`), gate-level synthesis stats (`techmap + abc`), and FSM layouts open instantaneously across VS Code restarts whenever source files are unchanged; explicit **Reload** bypasses the cache.
- **Incremental Indexing & Coalesced/Cancellable Linting (`src/hdlIndex.js`, `src/hdlDiagnostics.js`, `src/extension.js`):**
  - `HdlProjectIndex` now skips re-reading/re-parsing unchanged files via `mtimeMs`/`size` (`indexFileFromDisk`) and identical-text checks (`indexFileText`).
  - Live `onDidChangeTextDocument` re-indexing is debounced (`180ms` per file) instead of re-parsing on every keystroke.
  - `HdlDiagnosticsManager` deduplicates redundant `slang`/`ghdl` lint runs using SHA-256 hashes of project files, standards, and tool args, cancels superseded in-flight child processes (`child.kill()` + monotonic `runId` guard), invalidates automatically on configuration/standard changes, and supports `{ force: true }` for manual **Lint Active Project**.
- **Webview Rendering Optimizations (`media/webview.js`, `media/webview.css`, `media/fsmWebview.js`, `media/fsmWebview.css`):**
  - Coalesced pan/zoom transforms into `requestAnimationFrame` (`scheduleTransform`) with `.interacting` fast-path rendering (`shape-rendering: optimizeSpeed`) during active drags/scrolls.
  - Added zoom Level-of-Detail (`.lod-low` hiding tiny pin labels, pin dots, bus width badges, and mini-labels when `scale < 0.30`) and viewport culling (`.culled` hiding off-screen blocks, ports, and nets on large schematics with `>= 120` elements while always preserving selected/connected elements and full-fidelity SVG exports).
- **Documentation & Tests:** Updated `project-specs.md` to `0.9.0` (including Gate/Cell Statistics, Interactive FSM Diagram Viewer, and the `0.9.0` Performance Architecture) and added `test/performanceOptimizations.test.js`.

## 0.8.28 — Roll up dependency install buttons into Install/Locate Toolchain
- **Simplified sidebar UI (`src/sidebarViews.js`, `package.json`, `src/extension.js`):** Removed the separate **Install All Dependencies**, **Install GHDL (pinned release)**, and **Install Graphviz dot (pinned release)** buttons from the sidebar; their functionality is now rolled into the single **Install / Locate Toolchain** button. The same commands (`rtlStudio.installGhdl`, `rtlStudio.installGraphviz`, `rtlStudio.installAllDependencies`) remain available from the Command Palette for users who prefer it.
- **Orchestrated flow unchanged:** The first-launch prompt and the **Install / Locate Toolchain** sidebar button both invoke the full sequential install — OSS CAD Suite (yosys/slang), GHDL, then Graphviz — with a **Reinstall/Skip** prompt before each step when that tool is already present.

## 0.8.27 — Orchestrated Dependency Install & GHDL Plugin-Aware Verify
- **Orchestrated "Install Dependencies" (`src/toolchainInstaller.js`, `src/extension.js`, `src/sidebarViews.js`, `package.json`):** The **Install Dependencies** action (sidebar button, Command Palette **RTLStudio: Install All Dependencies**, and the first-launch prompt) now runs every installer sequentially into one selected directory — OSS CAD Suite (yosys/slang), then GHDL, then Graphviz. Before each step, RTLStudio probes for an existing runnable installation of that tool and, if found, asks whether to **Reinstall** or **Skip** it, so a working install is never overwritten without consent. A shared `spawnInstallerProcess`/`runInstallerWithProgress` driver now powers all installers, and each step records its discovered path into the matching `rtlStudio.*Path` Global Setting.
- **Fix (Verify Setup reporting a false failure for `yosys -m ghdl`, `src/sidebarViews.js`, `src/toolPaths.js`):** The OSS CAD Suite only builds the Yosys GHDL plugin (`ghdl.so`) for `linux-x64` and `darwin-arm64` — never for Windows — so on Windows the plugin is absent and `yosys -m ghdl` fails with `Can't load module ghdl.so`. This is a platform limitation, not a misconfiguration. The Verify check is now plugin-aware: it only runs `yosys -m ghdl` when the plugin file exists, and otherwise reports an informational (amber) status noting that VHDL schematics use the structural fallback. Added `ghdlYosysPluginPath()` / `ghdlYosysPluginPresent()` helpers to `toolPaths.js`.
- **Tests:** All 18 unit tests pass (`test/toolPaths.test.js`, `test/toolArgs.test.js`, `test/projectSetup.test.js`).

## 0.8.26 — Standalone GHDL & Graphviz Installers with Pinned Releases
- **Standalone installers (`scripts/install-ghdl.ps1`, `scripts/install-ghdl.sh`, `scripts/install-dot.ps1`, `scripts/install-dot.sh`):** The latest OSS CAD Suite no longer bundles `ghdl` and `dot`, so each tool now has its own installer that downloads a **pinned** release (GHDL **6.1.0**, Graphviz **16.1.2**) instead of "latest". Version constants sit at the top of each script and can be overridden (`--ghdl-version` / `--graphviz-version` on macOS/Linux, `-GhdlVersion` / `-GraphvizVersion` on Windows) to test a candidate release before it becomes the default users download. Both `.ps1` and `.sh` variants are kept in sync. Windows downloads self-contained builds (GHDL `mcode` ucrt64 ZIP, Graphviz win64 ZIP with `curl.exe --continue-at -` resume); macOS/Linux GHDL uses the GitHub release tarball (falling back to Homebrew/apt on macOS x86_64, which has no official asset), and Graphviz is built from the pinned source tarball with a package-manager fallback.
- **Installer output contract:** Each installer prints `[RTL Studio]` progress lines and `RTL_STUDIO_GHDL_PATH=` / `RTL_STUDIO_DOT_PATH=`, which the extension parses to record the tool location in `rtlStudio.ghdlPath` / `rtlStudio.dotPath` (Global Settings).
- **Extension wiring (`src/toolchainInstaller.js`, `src/extension.js`, `src/sidebarViews.js`, `package.json`):** New commands **RTLStudio: Install GHDL (pinned release)** and **RTLStudio: Install Graphviz dot (pinned release)**, plus matching sidebar buttons in the Tools & Configuration panel. The new install locations (`~/ghdl/bin`, `~/graphviz/bin`, `~/.rtl-studio/...`) are added to `knownInstallDirs()` so existing installs are auto-detected.
- **Tests:** All 18 unit tests pass (`test/toolPaths.test.js`, `test/toolArgs.test.js`, `test/projectSetup.test.js`).

## 0.8.25 — Reliable OSS CAD Suite Install & Suite Environment Activation
- **Reliable dependency installation (`scripts/install-deps.ps1`):** The latest release is now resolved from the public `/releases/latest` redirect instead of the GitHub REST API (avoiding the 60-request/hour unauthenticated rate limit that could abort the download), the archive downloads through `curl.exe` with `--continue-at -` so an interrupted transfer resumes from the stored offset instead of restarting, progress is reported to the Output log every 60 seconds, TLS 1.2/1.3 is enabled for older PowerShell runtimes, and extraction falls back to 7-Zip when `tar.exe` is unavailable.
- **Fix (tool launches failing with DLL-not-found, `src/toolPaths.js`, `src/extension.js`, `src/yosysRunner.js`, `src/slangTbRunner.js`, `src/hdlDiagnostics.js`, `src/sidebarViews.js`, `src/toolchainInstaller.js`):** OSS CAD Suite binaries only start when the suite root is activated — its DLLs live in `<suite>/lib` (which must be on `PATH`) and its plugins under `lib/qt6/plugins` and `lib/gdk-pixbuf-2.0`. `buildToolEnv()` now mirrors the suite's bundled `environment.ps1` (prepends `bin` and `lib` to `PATH`, sets `QT_PLUGIN_PATH`, `QT_LOGGING_RULES`, `GTK_EXE_PREFIX`, `GTK_DATA_PREFIX`, `GDK_PIXBUF_MODULEDIR`, `GDK_PIXBUF_MODULE_FILE`, and `GHDL_PREFIX`), and every yosys/slang/ghdl/dot/verilator invocation now runs with that environment. Previously the tools were spawned with only `<suite>/bin` on `PATH` and failed with a DLL-not-found error unless they happened to be on the system `PATH`.
- **Fix (installer verification, `scripts/install-deps.ps1`):** The "already installed" check and the final toolchain verification now activate the suite environment and actually confirm the binaries run, so a broken or incompatible install is reported instead of silently passing.
- **Docs (`README.md`):** The dependency table no longer claims `dot` and `ghdl` are bundled in the latest OSS CAD Suite (they are not; they resolve from `PATH` when missing).
- **Tests:** Added `test/toolPaths.test.js` covering suite activation in `buildToolEnv()` (PATH/QT/GTK/GHDL variables, no duplicate PATH entries, plain-directory fallback).

## 0.8.23 — Streamline Sidebar & Move All Extension Settings to Global Settings
- **Streamlined Sidebar (`src/sidebarViews.js`, `package.json`):** Removed the duplicate **Project Sources & Libraries**, **Project Language Standards**, and **Extension Settings** (tool binary paths and checkboxes) sections from the sidebar configuration panel, renaming it to **Tools & Configuration** with the toolchain setup, verification, update, Global Settings, export/load, and documentation actions.
- **All Extension Settings in Global Settings (`package.json`, `src/extension.js`, `src/sidebarViews.js`):** Scoped `rtlStudio.enableLinting`, `rtlStudio.lintOnOpen`, `rtlStudio.showCodeLenses`, `rtlStudio.hideClkRstByDefault`, and the 4 tool path settings (`yosysPath`, `slangPath`, `ghdlPath`, `dotPath`) to VS Code **Global Settings** (`scope: "application"`), matching the 8 extra tool argument settings.
- **Tests:** Updated `test/toolArgs.test.js`, `test/standardsAndToolchain.test.js`, and `test/extension.test.js` to verify all 16 `rtlStudio.*` settings are scoped to Global Settings and that the removed sections no longer appear in the sidebar webview.

## 0.8.22 — Simulation Working Directory `sim/work`
- **Simulation Directory (`src/projectManager.js`):** Changed the active project simulation directory from `<project_folder>/sim` to `<project_folder>/sim/work` (automatically created before running testbenches and scanned by `findWaveformFiles()` for `.fst`/`.vcd`/`.ghw` waveforms).
- **Tests:** Updated `test/projectSetup.test.js` to verify `<project_folder>/sim/work` resolution and waveform discovery.

## 0.8.21 — Project `sim/` Directory & Default GHDL `.fst` Waveform Output
- **Default GHDL `.fst` Waveform Output (`src/toolArgs.js`, `src/extension.js`):** Running a VHDL testbench from the RTLStudio sidebar now always executes the full GHDL analyze (`-a`), elaborate (`-e`), and simulate (`-r`) flow and passes `--fst=<tbName>.fst` by default (unless `rtlStudio.ghdlSimArgs` already specifies `--fst=`, `--vcd=`, `--vcdgz=`, or `--wave=`).
- **Fix (Simulation Working Directory in `<project_folder>/sim`, `src/projectManager.js`, `src/extension.js`):** Running a testbench/simulation from the RTLStudio sidebar now runs inside `<project_folder>/sim` (automatically created if missing), resolved from the active project's **RTL Source Folders** (or **Libraries**) in Project Settings rather than the VS Code workspace root. `findWaveformFiles()` also scans `<project_folder>/sim` so `.fst`/`.vcd`/`.ghw` waveforms produced there appear automatically in **Testbenches - Output**.
- **Tests:** Added regression coverage in `test/projectSetup.test.js` for `<project_folder>/sim` resolution and waveform discovery, and in `test/toolArgs.test.js` for default `--fst=<tbName>.fst` generation and override preservation.

## 0.8.20 — Fix Clearing Global Extra Tool Arguments & macOS VSIX Installer
- **Fix (Clearing/Unsetting Global Extra Tool Arguments, `src/extension.js`, `src/sidebarViews.js`):** Clearing or resetting any `rtlStudio.*CompileArgs` or `rtlStudio.*SimArgs` setting in VS Code's Global Settings menu now immediately takes effect and clears the mirrored value in `.rtl-studio.json`. Previously, `captureSettingsIntoFile()` skipped unset keys and `getToolArgs()` fell back to the stale `.rtl-studio.json` value, causing old flags (such as a previously set `ghdlSimArgs`) to keep being applied after being cleared.
- **Fix (`scripts/bump.sh --install`):** Automatically locates `/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code` on macOS when `code` is not on `PATH`, fails loudly if the VS Code CLI is missing, and prints the installed `2siliconai.rtl-studio` version after installation.
- **Tests:** Added regression coverage in `test/toolArgs.test.js` verifying that setting then unsetting `rtlStudio.ghdlSimArgs` clears `.rtl-studio.json` and stops passing the old flag.

## 0.8.19 — Remove Extra Tool Args from Sidebar & Auto-Migrate Legacy `rtlSchematic.*` Settings
- **Removed Extra Tool Arguments from Sidebar (`src/sidebarViews.js`):** Removed the **Extra Tool Arguments (Compilation & Simulation)** inputs from the RTLStudio sidebar panel so they live exclusively in VS Code's **Global Settings** menu (`Settings → Extensions → RTLStudio`).
- **Direct Global Settings Filter (`src/sidebarViews.js`):** Clicking **Open Global Settings Menu** now opens VS Code Settings filtered to `@ext:2siliconai.rtl-studio` so all 16 RTLStudio settings (tool paths, options, and compile/simulation arguments) appear cleanly without unrelated built-in settings.
- **Automatic Legacy Settings Migration (`src/extension.js`):** Added `migrateLegacySettings()` on startup to automatically move any leftover `rtlSchematic.*` keys in VS Code User/Workspace `settings.json` to `rtlStudio.*` and clear the obsolete `rtlSchematic.*` entries.

## 0.8.18 — Global Extra Tool Arguments & RTLStudio Branding
- **Extra Tool Arguments in Global Settings (`package.json`, `src/sidebarViews.js`, `src/extension.js`):** Scoped all 8 per-tool compilation and simulation argument settings (`rtlStudio.ghdlCompileArgs`, `rtlStudio.ghdlSimArgs`, `rtlStudio.verilatorCompileArgs`, `rtlStudio.verilatorSimArgs`, `rtlStudio.slangCompileArgs`, `rtlStudio.slangSimArgs`, `rtlStudio.yosysCompileArgs`, `rtlStudio.yosysSimArgs`) to VS Code's **Global Settings** (`scope: "application"`, saved with `ConfigurationTarget.Global`). Changes made in VS Code's Global Settings menu now immediately clear the schematic cache, sync `.rtl-studio.json`, refresh the sidebar, and apply to compilation and simulation commands whenever set.
- **RTLStudio Branding & Settings Namespace (`package.json`, `src/*`, `README.md`, `USER_GUIDE.md`, `project-specs.md`):** Renamed the extension display name, Activity Bar container, Global Settings section, command titles, webview title, and documentation to **RTLStudio**, removing all "RTL Schematic Viewer" references and migrating all Global/Workspace settings from `rtlSchematic.*` to **`rtlStudio.*`**.
- **Tests:** Updated `test/toolArgs.test.js` to assert `rtlStudio.*` settings keys, `scope: "application"` on all extra tool argument settings, `RTLStudio` branding in `package.json` and documentation, and zero remaining `rtlSchematic.*` settings keys or "Schematic Viewer" references.

## 0.8.17 — Per-Tool Extra Compilation & Simulation Arguments
- **Extra Tool Arguments Settings (`src/toolArgs.js`, `package.json`, `src/settingsStore.js`):** Added separate **Compilation Arguments** and **Simulation Arguments** settings for each HDL tool (`rtlSchematic.ghdlCompileArgs`, `rtlSchematic.ghdlSimArgs`, `rtlSchematic.verilatorCompileArgs`, `rtlSchematic.verilatorSimArgs`, `rtlSchematic.slangCompileArgs`, `rtlSchematic.slangSimArgs`, `rtlSchematic.yosysCompileArgs`, `rtlSchematic.yosysSimArgs`), exposed in both the VS Code Settings menu and RTL Studio's **Extension Settings & Configuration** sidebar view, and persisted in `.rtl-studio.json`.
- **Quote-Aware CLI Parsing & Separate Compilation vs. Simulation Wiring:**
  - Added quote/escape-aware `splitArgs()` parsing and separate `getCompileArgs()` / `getSimArgs()` helpers in `src/toolArgs.js`.
  - **Compilation arguments** are appended to `slang` linting (`src/hdlDiagnostics.js`), `ghdl -s` linting (`src/hdlDiagnostics.js`), `yosys` / `ghdl` / `read_slang` schematic elaboration (`src/yosysRunner.js`), standalone `slang --ast-json` (`src/slangTbRunner.js`), and testbench compilation (`src/extension.js`).
  - **Simulation arguments** are passed strictly to simulation runs (`ghdl -r <tb> ...` after `-a`/`-e` when GHDL simulation args are configured, and compiled Verilator simulation binaries `./obj_dir/V<tb> ...` after `verilator --binary ...` when Verilator args are configured).
- **Tests:** Added `test/toolArgs.test.js` covering quote-aware argument parsing, compile vs. simulation separation, `package.json` configuration declarations, `.rtl-studio.json` persistence, sidebar UI wiring, and CLI runner integration.

## 0.8.16 — VHDL Component Instantiation Hierarchy Resolution
- **Fix (VHDL Component Instantiations):** `parseVhdlFile()` in `src/hdlIndex.js` previously only parsed VHDL-93+ direct entity instantiations (`label : entity work.foo`), missing classic VHDL component instantiations (`u0 : CPU port map (...)` and `u_alu : ALU generic map (...) port map (...)`) as well as VHDL-87/93 short-form `end;` / `end <arch>;` endings. Both are now parsed inside architecture bodies.
- **Fix (Case-Insensitive VHDL Hierarchy & Library File Scope):** `HdlHierarchyProvider` (`src/hdlHierarchyView.js`) now resolves VHDL parent/child entity names case-insensitively and includes files explicitly added to the active project's **Libraries** alongside its **RTL Source Folders** (still excluding files outside the active project).
- **Tests:** Added regression coverage in `test/projectSetup.test.js` verifying classic VHDL component hierarchy resolution (`cpu_tb` → `u0 : CPU` → `u_alu : ALU` → `u_add_sub : ADD_SUB`, etc.) and library-only project scoping.

## 0.8.15 — Multi-Project Focus, Per-Library/File Language Settings & Project-Scoped Hierarchy
- **Explicit Project Activation (Checkmark Icon):** Projects in the **Projects** view now show a green checkmark (`pass-filled`) on the active project and an inline **check mark (`✓`)** button (`rtlStudio.selectProject`) on inactive projects to bring a project into focus. Each project's RTL Source Folders, Libraries, per-library/per-file language standards, and top-level selection persist independently in `.rtl-studio.json` and swap cleanly into focus when switching projects.
- **Multi-Folder RTL Source Selection:** **Add RTL Source Folder(s)** (`rtlStudio.addSourceFolder`) now supports selecting multiple folders at once (`canSelectMany: true`), with subfolders included recursively by default.
- **Per-Library & Per-File Language Settings (Gear Icon, Pre-Filtered by File Type):** Added inline **gear (`⚙`)** buttons on both libraries (`rtlStudio.configureLibraryLanguage`) and library files (`rtlStudio.configureFileLanguage`). Language options are automatically pre-filtered by file type (e.g., `*.v` shows only Verilog standards, `*.sv` only SystemVerilog, `*.vhd`/`*.vhdl` only VHDL), with inheritance precedence `file override > library standard > project default` passed to linting, schematics, and testbench runs (including GHDL `--work=<lib>`).
- **Project-Scoped Hierarchy View:** The **Hierarchy** view and its search (`rtlSchematic.searchHierarchy`) now process and display **only** modules/entities inside the active project's **RTL Source Folders** (including subfolders). Projects without source folders show an inline prompt to add one instead of unrelated workspace files.
- **Tests:** Added `test/projectSetup.test.js` covering multi-project persistence/switching, recursive multi-folder scanning, pre-filtered per-library/per-file language overrides, project-scoped hierarchy filtering, and `package.json` menu wiring.

## 0.8.14 — Global Toolchain Path Recording & Per-Project Language Standards
- **Record Auto-Detected & User-Selected Toolchain Paths in Global Settings:** Whenever `yosys`, `slang`, `ghdl`, or `dot` is auto-detected on startup, installed via the automated toolchain installer, or located by selecting a tools directory or binary, RTL Studio now records all 4 individual tool locations (`rtlSchematic.yosysPath`, `rtlSchematic.slangPath`, `rtlSchematic.ghdlPath`, `rtlSchematic.dotPath`) in VS Code's **Global Settings** (`ConfigurationTarget.Global`).
- **Directory-as-Path Support:** Any of the 4 tool path settings can now point either to an executable binary or to a shared tools directory (such as `oss-cad-suite/` or `oss-cad-suite/bin/`), resolving the corresponding tool automatically (`resolveExecutableInPath` in `src/toolPaths.js`).
- **Per-Project Language Standards (`src/languageStandards.js`):** Added **Verilog** (`1364-1995`, `1364-2001`, `1364-2005`), **SystemVerilog** (`1800-2017`, `1800-2023`, `latest`), and **VHDL** (`87`, `93`, `93c`, `00`, `02`, `08`, `19`) dropdown selectors in **Project Settings** (the **Extension Settings & Configuration** sidebar view) plus a quick-access **Language Standards** row in **Files & Libraries** (`rtlStudio.configureLanguageStandards`), persisted per project in `.rtl-studio.json`.
- **Standards Passed to All HDL Tools:** Selected standards are automatically passed as CLI flags to `ghdl` (`--std=87|93|93c|00|02|08|19`), `yosys -m ghdl`, `slang` (`--std 1364-2005|1800-2017|1800-2023|latest`), `yosys read_slang`, `yosys read_verilog` (`-sv` for SystemVerilog vs plain `read_verilog` for Verilog), and testbench runners; changing a standard clears the schematic cache and re-lints the active editor.
- **Tests:** Added `test/standardsAndToolchain.test.js` covering Global Settings path recording, directory-as-path resolution, per-project language standard persistence, CLI flag generation, and live `ghdl`/`slang`/`yosys` execution.

## 0.8.13 — Hierarchy View Top-Level Selection & Search
- **Fix:** `rtlSchematic.setHierarchyTop`, `rtlSchematic.clearHierarchyTop`, and `rtlSchematic.searchHierarchy` were registered in `src/extension.js` but never declared in `package.json`, so no buttons ever appeared in the Hierarchy view. All three are now contributed:
  - **check mark (`✓`)** — inline on every `svUnit`/`vhdlUnit`/`selectedTopUnit` row; selects that unit as the project top level, and clicking the selected unit again clears the selection.
  - **clear (`✕`)** — inline, only on the selected top unit.
  - **magnifier (`🔍`)** — in the Hierarchy title bar, opening a quick pick over every indexed module/entity.
- **Search behavior:** the query matches unit names and source file basenames; a query matching nothing falls back to the full list rather than blanking the view.
- **Docs:** `project-specs.md` replaces the "Known Pending package.json Menu Sync" note with the resolved command table.
- **Tests:** added a manifest-wiring test asserting every registered `rtlSchematic.*Hierarchy*` command is declared in `package.json` with the expected menu placement. 26/26 Node tests, 91/91 Playwright tests.

## 0.8.12 — Schematic → Source Cross-Probing for VHDL
- **Fix:** clicking a block in a VHDL schematic fell back to line 1 of the file. GHDL's Yosys plugin exports no `src` attributes, so the viewer had nothing to point at. `annotateVhdlSourceLocations()` in `src/yosysRunner.js` now back-annotates every element from the project sources:
  - submodule instances → the instantiation site;
  - primitives → the widest net the block drives;
  - nets → the driving assignment, preferring the enclosing process header so the whole guard is visible.
  Verified against `packet_arbiter_top.vhd`, where the counter logic now opens `Word_cnt_c0: process (clk312_5, reset) begin` instead of line 1.
- **New module (`src/hdlSourceIndex.js`):** maps each identifier in a source file to its line and enclosing process; `HdlSourceIndex.find()` prefers the driving assignment, then the declaration, then an instance label. Real positions from `read_slang` are never overwritten.
- **Docs:** `project-specs.md` gains §4.5 describing the cross-probing message contract, where positions come from per language, and the known limits (flattened constants, unnamed signals).
- **Tests:** 25/25 Node tests (added back-annotation coverage and a process-preference unit test), 91/91 Playwright tests.

## 0.8.11 — Project Self-Test and Language Example Suites
- **Self-test over the project's own SystemVerilog (`test/ui/mdp3-project.spec.js`):** Runs the full viewer behaviour set — rendering, block/net/port selection, clk/rst filtering, search, navigation, zoom/fit/pan, and SVG export — against the design files declared in `settings.test.designFiles`, so the suite exercises real project RTL instead of synthetic samples.
- **Example VHDL suite (`test/ui/vhdl-example.spec.js`):** Four VHDL-2008 files in `test/fixtures/vhdl` (package, two submodules, top level) covering entity-level unit naming, submodule drill-down, and clk/rst classification.
- **Example Verilog-2001 suite (`test/ui/verilog-example.spec.js`):** Three Verilog files in `test/fixtures/verilog` (parameterised adder, two-flop synchroniser, top level) covering parameterised instances and the `read_verilog` path.
- **Shared helpers (`test/ui/viewer-helpers.js`):** SVG hit-target resolution, path-walking net clicks, synthetic mouse buttons 3/4, and the clk/rst toggle state now live in one module used by all four suites.
- **SystemVerilog lint fix:** `slang` was invoked with `--no-color`, which slang rejects as an unknown option — it exited before parsing, so no SV diagnostics were ever reported. Removed the flag and added a regression test that asserts a real diagnostic is produced.
- **`toolPaths` import fix:** `hdlDiagnostics.js` referenced `toolPaths` without requiring it, so any lint run threw `ReferenceError`. Import added; the new lint test exercises that path.
- **Tests:** 23/23 Node tests, 90/90 Playwright tests. `graphs.json` shrinks from 10 MB to 2.5 MB by dropping the pathological 3,327-block design from the default `designFiles` list.

## 0.8.10 — Single Settings File for Locations and Parameters
- **Settings File (`src/settingsStore.js`):** The `settings` block of `.rtl-studio.json` is now the single source of truth for every location and parameter — `toolchain` (tool paths), `parameters` (product parameters), and `test` (files the automated suites exercise). Unset entries are left out rather than written back as empty strings.
- **Change Capture:** The extension writes the settings file on activation and on every `onDidChangeConfiguration`, and the settings panel persists each change through `projectManager.updateSettings()`. Only keys the user actually set are written (via `inspect`, not `get`), so unset values are never clobbered.
- **Test Suite Config:** Both suites now read everything from the one file named by `RTL_STUDIO_CONFIG`. The `RTL_STUDIO_YOSYS`/`_SLANG`/`_GHDL`/`_DOT`/`_TOOLCHAIN_BIN`/`_RTL_PROJECT`/`_TB_FILE` variables and all candidate-list fallbacks are gone; a missing entry fails with a message naming the exact key.
- **Template (`test/rtl-studio.test.example.json`):** A checked-in template of the settings file, kept in sync with the schema by a test. Copy it, fill in the absolute paths, and point `RTL_STUDIO_CONFIG` at the copy.
- **Tests:** Added coverage for the settings-file round trip (single-key update preserves the rest, project rewrites keep the settings block), for capture (only explicitly configured keys are written), and for template/schema drift. Node suite is now 22/22; Playwright suite unchanged at 52/52.

## 0.8.9 — Settings-Driven Toolchain Paths (No Hardcoded Paths)
- **New Settings:** `rtlSchematic.slangPath`, `rtlSchematic.ghdlPath`, and `rtlSchematic.dotPath` let you point each tool at an explicit binary. They appear in the Settings UI and in the **Extension Settings & Configuration** panel. Empty values keep the previous behaviour: the tool is found next to `rtlSchematic.yosysPath`, in a well-known OSS CAD Suite location, or on `PATH`.
- **Shared Resolver (`src/toolPaths.js`):** A single pure module now resolves every toolchain path (`resolveToolPath`, `resolveToolchain`, `toolCandidates`, `buildToolEnv`, `expandHome`) and expands a leading `~` in configured paths. `hdlDiagnostics.js`, `slangTbRunner.js`, `yosysRunner.js`, `sidebarViews.js`, and `extension.js` all resolve through it instead of duplicating sibling/PATH heuristics.
- **Hardcoded Path Removed:** Dropped the stale developer default (`/Users/.../oss-cad-suite/bin/yosys`) from `src/toolchainInstaller.js`; the default is derived from the current user's home directory.
- **Test Configuration:** `test/testEnv.js` is the single source for tool and project locations in both suites, read from `RTL_STUDIO_YOSYS`, `RTL_STUDIO_SLANG`, `RTL_STUDIO_GHDL`, `RTL_STUDIO_DOT`, `RTL_STUDIO_TOOLCHAIN_BIN`, `RTL_STUDIO_RTL_PROJECT`, and `RTL_STUDIO_TB_FILE`. The hardcoded candidate lists in `test/extension.test.js` and `test/ui/generate-fixtures.js` are gone. Tests that need an external tool or project now fail with a message naming the settings instead of a cryptic tool error.
- **Tests:** Added a regression test for the settings-driven resolution (explicit setting wins, `~` expansion, sibling lookup, `PATH` fallback, derived `GHDL_PREFIX`/`PATH`, and a repo-wide check that no source file embeds a machine-specific absolute path). Node suite is now 19/19.

## 0.8.8 — GHDL `-fsynopsys` Support for Legacy Quartus VHDL
- **Schematic Viewer Fix:** VHDL elaboration now runs `ghdl --std=08 -fsynopsys …`, so designs using the legacy Synopsys packages (`std_logic_arith`, `std_logic_unsigned`, `std_logic_signed`) — as produced by Quartus/Altera IP — no longer fail with *"use of synopsys package … needs the -fsynopsys option"*.
- **VHDL Linting Fix:** `ghdl -s --std=08 -fsynopsys` now analyzes the project's VHDL sources together (instead of a single file), so `use work.<pkg>.all` resolves and spurious *"unit … not found in library work"* errors disappear. Diagnostics are attributed to the file that GHDL actually reports, matching the existing `slang` behavior.
- **Tests:** Added a Node regression test for legacy Synopsys-package elaboration, a UI test rendering a legacy-VHDL schematic, and a check that both GHDL invocations carry `-fsynopsys`. Test toolchain/workspace paths are now resolved from a candidate list instead of being hardcoded.


## 0.8.7 — Schematic Viewer UI Test Suite & VHDL Drill-Down Fixes
- **Playwright UI Test Suite (`test/ui/`):** Added 51 browser-driven tests that exercise the schematic webview end to end — IEEE gate/VCC/GND/constant symbol rendering, Yosys-style port flags, bus nets and width badges, selection/cross-probing, drill-down, breadcrumbs, back/forward (toolbar, `Alt+←/→`, `Cmd+[/]`, mouse buttons 3/4), clk/rst filtering, search, pan/zoom/fit, SVG export, loading and error overlays. Fixtures come from real Yosys/`slang`/GHDL elaboration (`test/ui/generate-fixtures.js`).
- **VHDL Submodule Drill-Down Fix:** GHDL's Yosys plugin names submodule modules `<entity>_B<architecture>` (e.g. `accumulator_Brtl`) and exports no `src` attributes, so double-click drill-down and **Open Submodule Definition** failed for VHDL hierarchies. Added `vhdlEntityNameFromModule()` and `findVhdlEntityDefSrc()` to `src/yosysRunner.js` to resolve the entity declaration, and the drill-down command now elaborates the entity name found in the submodule file.
- **clk/rst Filter Re-Apply Fix:** A clock/reset net revealed by a search or cross-probe stayed visible after clearing the selection; `clearSelection()` now re-applies the clk/rst filter.
- **Stale Cross-Probe Guard:** `selectElement()` now ignores unknown element kinds/ids instead of dimming the entire diagram with nothing selected.
- **Self-Contained SVG Export:** The exported SVG now embeds the viewer stylesheet (inlined into the webview as `<style id="webviewStyles">`), so exported files keep their colors, stroke weights, and fonts outside VS Code.
- **`hideClkRstByDefault` Honored:** The setting is now passed with each `renderGraph` message and applied as the initial filter state in the viewer.

## 0.8.5 — Testbench Schematic Fixes for Quartus Simulation Output
- **Complete HDL File Discovery:** `collectProjectFiles()` now gathers all HDL sources (`.v/.vh/.sv/.svh`) from the target directory and the Quartus-convention `submodules/` folder (packages first), so elaboration no longer fails with "unknown module" errors on Altera/Quartus-generated testbenches.
- **Robust `slang` Resolution:** New `resolveSlangBinary()` locates the standalone `slang` binary next to the configured yosys, in known OSS CAD Suite installs, or on PATH — fixing the slang-AST testbench fallback when `yosysPath` is a bare `yosys` (e.g. Homebrew) without a sibling `slang`.
- **Better Failure Reporting:** Elaboration errors now include the slang fallback failure reason instead of only the stale Yosys error.

## 0.8.4 — Hierarchy Top-Level Selection, Search & Yosys `-m slang` Fallback
- **Hierarchy Top-Level Selection:** Added a checkmark (`$(check)`) button on Hierarchy items (`rtlSchematic.setHierarchyTop`) to select and persist the project's top-level module/entity in `.rtl-studio.json`, automatically hiding all other top levels once selected (with a **Show All Top Levels** button to clear).
- **Hierarchy Search:** Added a **Search Top-Level Module/Entity** button (`$(search)`, `rtlSchematic.searchHierarchy`) in the Hierarchy title bar to search across all indexed modules/entities and select a top level directly.
- **Hierarchy Menu Cleanup:** Removed the schematic view icon from Hierarchy view items (keeping it in the editor title bar, CodeLens, Files & Libraries, and Testbenches).
- **Yosys `read_slang` Compatibility Fix:** Automatically retries with `yosys -m slang` (and falls back to built-in `read_verilog -sv` before standalone `slang --ast-json`) on Yosys builds where `read_slang` is a loadable plugin rather than built-in.

## 0.8.3 — Built-In GitHub Auto-Updater & GHDL VHDL Prerequisite Verification
- **GitHub Self-Updater (`src/autoUpdater.js`):** Automatically checks GitHub Releases (and `main/package.json` fallback) once every 24 hours on startup—or on demand via **Check for Updates (GitHub)** in the Configuration sidebar—and installs the latest `.vsix` directly into VS Code with a reload prompt.
- **Automated GitHub Release Workflow (`.github/workflows/release.yml`):** Automatically builds and attaches `rtl-studio-<version>.vsix` to a GitHub Release whenever `package.json` is bumped on `main`.
- **GHDL Prerequisite Verification:** Updated `scripts/install-deps.sh`, `scripts/install-deps.ps1`, `src/toolchainInstaller.js`, `src/sidebarViews.js` (**Verify Setup**), and `README.md` to explicitly require and verify `ghdl` and `yosys -m ghdl` (with `GHDL_PREFIX`) for VHDL linting and schematics, with Homebrew/apt fallback on macOS/Linux.

## 0.8.2 — VHDL Schematic Viewer Support (`yosys -m ghdl` + Testbench Fallback)
- **VHDL RTL Schematics:** Added `yosys -m ghdl` elaboration in `src/yosysRunner.js` with automatic `GHDL_PREFIX` resolution from OSS CAD Suite, dependency-ordered VHDL project file discovery, and case-insensitive module lookup.
- **Split Entity/Architecture Support:** Updated `extractModuleName()` to parse VHDL `entity <name> is` and `architecture <arch> of <entity> is` (supporting split `.ent.vhd` / `.bhv.vhd` files).
- **VHDL Testbench Fallback:** Added `src/vhdlTbRunner.js` to render structural/testbench schematics (instantiated DUTs with double-click drill-down into RTL, clock generators, stimulus/monitor processes, and signal nets) when behavioral VHDL testbenches cannot be synthesized.
- **VHDL CodeLens & Menus:** Enabled `Open Schematic` CodeLens on VHDL entities and updated editor/sidebar menus for `.vhd`/`.vhdl` files.

## 0.8.1 — Automated Dependency Installer, Home-Directory Defaults & User Guide
- **Automated Dependency Setup:** Added `scripts/install-deps.sh` (macOS/Linux) and `scripts/install-deps.ps1` (Windows) plus a first-launch toolchain prompt (`src/toolchainInstaller.js`) that detects existing installs or installs OSS CAD Suite into a user-selected directory (defaulting to the user's home directory).
- **Cross-Platform Default Yosys Path:** Dynamically defaults `rtlSchematic.yosysPath` to `~/oss-cad-suite/bin/yosys` (`/home/<username>/oss-cad-suite/bin/yosys` on Linux, `/Users/<username>/oss-cad-suite/bin/yosys` on macOS).
- **VSIX Naming & Documentation:** Renamed packaged VSIX output to `rtl-studio-<version>.vsix`, added `.vscodeignore`, added `USER_GUIDE.md`, and linked it from `README.md`.

## 0.8.0 — Output Activity Logging, Waveform Viewer Integration & Constant VCC/GND Symbols
- **RTL Studio Output Log:** All executed CLI commands (`yosys`, `slang`, `ghdl`, `dot`) and extension activity (activation, indexing, linting, elaboration, testbench checks, waveform launches) are logged with timestamps to the **RTL Studio** VS Code Output panel.
- **View Waveform in Testbenches - Output:** Auto-discovers `.fst` (and `.vcd`/`.ghw`) simulation dumps in **Testbenches - Output** with one-click **View Waveform** opening in VS Code's default waveform viewer.
- **VaporView Requirement:** Declared `lramseyer.vaporview` as an extension dependency in `package.json`, added it to the **Requirements** section of `README.md`, and added VaporView verification to **Verify Setup**.
- **VCC, GND & Constant Blocks:** Connected static MUX/cell default inputs to electrical VCC (`1'b1`), GND (`1'b0`), and formatted Verilog constant blocks.

## 0.7.0 — RTL Studio Sidebar (Projects, Sources/Libraries, Testbenches & Configuration)
- **Dedicated RTL Studio Activity Bar & Right-Title-Bar Menu:** Added an **RTL Studio** sidebar container (accessible from the Activity Bar or the settings icon in the editor's right title bar, and draggable to either left or right sidebar).
- **Project Settings (RTL Source Folders & Libraries):** Manage projects, add/remove RTL source folders, organize files into named libraries (`rtl`, `tb`, `work`, custom), and import/export `filelist.f` with `.rtl-studio.json` persistence.
- **Watchers, Tasks, Testbenches & Output:** Auto-discover testbenches, run `slang`/`ghdl` testbench compilation checks with live PASS/FAIL history in **Testbenches - Output**, and run one-click workspace tasks.
- **Unified Extension Settings & Configuration Panel:** Control extension settings inline (`yosysPath`, `enableLinting`, `lintOnOpen`, `showCodeLenses`, `hideClkRstByDefault`) plus one-click **Verify Setup**, **Open Global Settings Menu**, **Export Settings**, **Load Settings**, and **Documentation**.

## 0.6.0 — Marketplace Ready, Instant Startup & Status Bar Progress
- **Non-blocking startup:** Commands, right-click context menus, and language providers now register immediately (`0 ms` delay) while workspace indexing runs asynchronously in the background.
- **Bottom Status Bar progress indicator:** Reports live indexing (`Indexing HDL...`), compilation/linting (`Compiling with slang/ghdl...`), schematic elaboration (`Elaborating <module>...`), and ready state (`Ready — N files · M symbols`).
- **Marketplace packaging:** Added extension logo (`media/icon.png`), Marketplace landing page (`README.md`) with a complete **Requirements** section, `CHANGELOG.md`, `LICENSE`, gallery banner, and expanded settings menu (`lintOnOpen`, `showCodeLenses`, `hideClkRstByDefault`).
- **Bug fixes:** Fixed `DocumentSymbol` range containment invariant, fixed VHDL `language-configuration` regex flags for V8, added `obj_dir*` build-folder exclusions, and added automated `node:test` end-to-end test suite (`test/extension.test.js`).

## 0.5.1 — Parameter & Enum Navigation Fixes
- Added file-glob selectors and `workspaceContains` activation events for compatibility alongside other HDL extensions.
- Added on-demand `filelist.f` parent-root indexing and `typedef enum` constant indexing.
- Upgraded Go to Definition / Declaration to return `LocationLink`.

## 0.5.0 — Full HDL IDE Suite
- Added full TextMate grammars and language configurations for SystemVerilog-2023, Verilog-2005, and VHDL-2019.
- Added Go to Definition, Go to Implementation, Find All References, Hover, Document Outline, Workspace Symbols, Occurrence Highlighting, Rename Refactoring, Autocomplete with auto-instantiation snippets, Signature Help, Code Lenses, Folding, Formatting, real-time `slang`/`ghdl` linting, and the HDL Design Hierarchy sidebar.

## 0.4.0 — Non-Synthesizable Testbench Schematics
- Added automatic `slang --ast-json` fallback for behavioral testbenches showing clock generators, stimulus drivers, helper tasks, monitors, SystemVerilog interfaces, and DUT connections.

## 0.3.0 — Mouse Back/Forward Hierarchy Navigation
- Added Mouse Back/Forward (`button 3`/`4`), keyboard (`Alt+←`/`Alt+→`, `Cmd+[`/`Cmd+]`), and toolbar history navigation with per-module caching.

## 0.2.0 — Landscape Flow & IEEE Electrical Gate Symbols
- Added Graphviz `dot` (`rankdir=LR`) landscape layout, IEEE electrical symbols (`AND`, `OR`, `XOR`/`XNOR`, `NOT`, `BUF`, `MUX`, `DFF`, ALU/comparators), Yosys-style port flags, and **Hide clk/rst** toggle.

## 0.1.0 — Initial Release
- Initial Yosys `read_slang` interactive RTL schematic viewer with bidirectional source-code cross-probing.
