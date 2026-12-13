# RTLStudio — Project Overview & Detailed Design Specification

> **Purpose:** Self-contained engineering handoff and architecture specification for any AI agent or developer taking over work on **RTLStudio**. Reading this document provides everything needed to understand the project from its initial release (`0.1.0`) to the current state (`0.8.18`), locate all files, understand dependencies and dataflows, run tests, avoid known pitfalls, and ship new releases.

---

## 1. Project Identity & Overview

| Field | Value |
| :--- | :--- |
| **Display Name** | RTLStudio |
| **Package Name** | `rtl-studio` |
| **Publisher** | `2siliconai` |
| **Repository Directory** | `/Users/manojv/Documents/git_repos/RTL-Studio` |
| **Git Remote** | `https://github.com/fpga2K/RTL-Studio.git` (branch: `main`) |
| **License** | MIT |
| **VS Code Engine** | `^1.80.0` |
| **Current Version** | `0.8.18` |
| **Runtime npm Dependencies** | **Zero** (no `dependencies` or `node_modules`; pure Node.js built-ins + `vscode` API) |
| **Extension Dependency** | `lramseyer.vaporview` (for `.fst`, `.vcd`, `.ghw` waveform viewing) |

### What RTLStudio Does
RTLStudio is a VS Code HDL IDE extension with interactive block diagrams for **SystemVerilog-2023**, **Verilog-2005**, and **VHDL-2019**:
- TextMate syntax highlighting and language configurations for SV, Verilog, and VHDL.
- Project-wide asynchronous HDL indexing and 13 VS Code language providers (Go to Definition/Declaration/Implementation, Find References, Hover, Document/Workspace Symbols, Document Highlight, Rename, Autocomplete with auto-instantiation snippets, Signature Help, CodeLens, Folding, Formatting).
- Real-time debounced linting via `slang` (SV/Verilog) and `ghdl -s --std=08 -fsynopsys` (VHDL, project-wide).
- Interactive landscape RTL and testbench schematics rendered as SVG in a VS Code webview, powered by Yosys (`read_slang` / `-m slang` / `read_verilog -sv` for SV/Verilog, `yosys -m ghdl` for VHDL), standalone `slang --ast-json` and VHDL structural fallbacks for non-synthesizable testbenches, and Graphviz `dot` (`rankdir=LR`).
- Bidirectional source-code cross-probing (see §4.5), hierarchy drill-down with Mouse Back/Forward history, VCC/GND/Constant blocks, IEEE electrical gate symbols, clock/reset net filtering, and SVG export.
- Dedicated **RTL Studio** Activity Bar sidebar (Projects, Sources & Libraries, Design Hierarchy with top-level selection & search, Watchers, Tasks, Testbenches, Testbenches Output with VaporView waveform launch, and Extension Settings & Configuration).
- Automated cross-platform OSS CAD Suite + GHDL installer (`scripts/install-deps.sh`, `scripts/install-deps.ps1`, `src/toolchainInstaller.js`) and a built-in GitHub Releases auto-updater (`src/autoUpdater.js`).

---

## 2. Release Evolution (`0.1.0` to `0.8.5`)

- **v0.1.0 — Initial Release:** Yosys `read_slang` RTL schematic viewer with bidirectional source-code cross-probing.
- **v0.2.0 — Landscape Flow & IEEE Symbols:** Graphviz `dot` (`rankdir=LR`) layout, IEEE gate symbols (`AND`, `OR`, `XOR`/`XNOR`, `NOT`, `BUF`, `MUX`, `DFF`, ALU/comparators), Yosys-style port flags, **Hide clk/rst** toggle.
- **v0.3.0 — Hierarchy Navigation History:** Mouse Back/Forward (`button 3`/`4`), keyboard shortcuts (`Alt+Left`/`Alt+Right`, `Cmd+[`/`Cmd+]`), per-module schematic caching.
- **v0.4.0 — SV/Verilog Testbench Schematics:** Added `src/slangTbRunner.js` (`slang --ast-json` AST fallback) for non-synthesizable behavioral testbenches.
- **v0.5.0 / v0.5.1 — Full HDL IDE Suite:** Added TextMate grammars, 13 language providers (`src/hdlLanguageFeatures.js`), project indexer (`src/hdlIndex.js`), `slang`/`ghdl` diagnostics (`src/hdlDiagnostics.js`), Hierarchy tree view (`src/hdlHierarchyView.js`), `LocationLink` navigation, `typedef enum` indexing, and on-demand `filelist.f` root indexing.
- **v0.6.0 — Marketplace Ready & Instant Startup:** Non-blocking activation (`0 ms` command/provider registration with async chunked background indexing), bottom status bar progress, `media/icon.png`, `DocumentSymbol` range containment fix, `obj_dir*` exclusion, and `test/extension.test.js` (`node:test`).
- **v0.7.0 — RTL Studio Sidebar:** Dedicated Activity Bar container, `.rtl-studio.json` project persistence (`src/projectManager.js`), 7 sidebar views (`src/sidebarViews.js`), `filelist.f` import/export, testbench runner, and Configuration webview.
- **v0.8.0 — Logging, Waveforms & Constant Blocks:** `RTL Studio` Output Channel logger (`src/logger.js`), `.fst`/`.vcd`/`.ghw` waveform auto-discovery + `lramseyer.vaporview` dependency, VCC/GND/Constant schematic blocks.
- **v0.8.1 — Auto Dependency Installer & User Guide:** `scripts/install-deps.sh`, `scripts/install-deps.ps1`, `src/toolchainInstaller.js`, cross-platform `~/oss-cad-suite/bin/yosys` default, `rtl-studio-<version>.vsix` naming, `USER_GUIDE.md`.
- **v0.8.2 — VHDL Schematic Viewer:** `yosys -m ghdl` elaboration with automatic `GHDL_PREFIX`, split `.ent.vhd`/`.bhv.vhd` entity extraction, case-insensitive graph lookup, `src/vhdlTbRunner.js` structural/testbench fallback, VHDL CodeLens & menus.
- **v0.8.3 — GitHub Auto-Updater & GHDL Verification:** `src/autoUpdater.js` (24h throttled GitHub Releases checker + VSIX installer), `.github/workflows/release.yml`, GHDL & `yosys -m ghdl` checks in **Verify Setup** and install scripts.
- **v0.8.4 — Hierarchy Top-Level Selection, Search & `-m slang` Fallback:** Persistent top-level module/entity selection (hides all other roots), Hierarchy search, Yosys `-m slang` and `read_verilog -sv` fallback chain, `scripts/bump.sh` release helper.
- **v0.8.5 (in local working tree) — Quartus Simulation Testbench Fixes:** `collectProjectFiles()` now discovers HDL sources in Altera/Quartus `submodules/` folders; `resolveSlangBinary()` in `src/slangTbRunner.js` locates standalone `slang` even when `yosysPath` is bare `yosys` (e.g., Homebrew); improved elaboration failure reporting.

---

## 3. Complete Repository & File Inventory

All paths below are relative to the repository root (`/Users/manojv/Documents/RTL-Studio`).

### Root Files
| File | Purpose |
| :--- | :--- |
| `package.json` | Extension manifest: languages, grammars, 8 sidebar views, commands, menus, 5 settings, `extensionDependencies` (`lramseyer.vaporview`). |
| `build_vsix.py` | Zero-npm Python 3 VSIX packager. Reads `package.json` version, generates `[Content_Types].xml` and `extension.vsixmanifest`, zips extension files into `rtl-studio-<version>.vsix`. |
| `README.md` | Marketplace landing page, feature summary, Requirements (OSS CAD Suite, GHDL, VaporView), quick start, link to `USER_GUIDE.md`. |
| `USER_GUIDE.md` | End-user guide covering installation, sidebar workflows, schematics, waveforms, and troubleshooting. |
| `CHANGELOG.md` | Version-by-version release notes (`0.1.0` through `0.8.5`). Must be updated on every edit/patch. |
| `project-specs.md` | This file — comprehensive agent handoff and design specification. |
| `LICENSE` | MIT License. |
| `language-configuration-sv.json` | Comment, bracket, auto-closing, and indentation rules for SystemVerilog and Verilog. |
| `language-configuration-vhdl.json` | Comment (`--`), bracket, auto-closing, and V8-safe indentation rules for VHDL. |
| `.vscodeignore` | Excludes `.git`, `test/`, `*.vsix`, etc. from VSIX packaging. |
| `.github/workflows/release.yml` | GitHub Actions workflow: triggers on `package.json` push to `main`, builds `rtl-studio-<version>.vsix` via `build_vsix.py`, creates/updates GitHub Release `v<version>`. |

### Source Modules (`src/` — 13 CommonJS JavaScript files)
| File | Size | Key Responsibilities |
| :--- | :---: | :--- |
| `src/extension.js` | ~43 KB | Activation entry point (`activate` / `deactivate`), immediate command/provider registration, bottom Status Bar progress controller, Schematic Webview panel lifecycle & message passing, source-to-schematic cross-probing, hierarchy drill-down, background indexing/linting/toolchain/update checks. |
| `src/yosysRunner.js` | ~33 KB | Core schematic elaboration & layout engine: `elaborateToGraph`, `buildGraphModel` (with VCC/GND/Const blocks & case-insensitive lookup), `computeDotLandscapeLayout` (`dot -Tjson0`, `rankdir=LR`), `collectProjectFiles` (incl. Quartus `submodules/`), `collectVhdlProjectFiles` (dependency-ordered), `extractModuleName` (SV/V + VHDL entity/architecture), `buildGhdlEnv` (`GHDL_PREFIX`), `findInstantiatedDut`, `isVhdlFile`. |
| `src/hdlIndex.js` | ~26 KB | Pure-JS regex + comment-masking parser and workspace indexer for SV-2023, Verilog-2005, and VHDL-2019. Indexes design units (`module`, `interface`, `package`, `program`, `entity`, `architecture`, `component`), ports, parameters/generics, signals, `typedef`/`enum` constants, tasks/functions, and instantiations. Non-blocking chunked `scanDirectoryAsync` (skips `obj_dir*`, `.git`, `node_modules`, etc.). |
| `src/slangTbRunner.js` | ~26 KB | Standalone `slang --ast-json` behavioral testbench schematic builder (`elaborateTestbenchWithSlang`, `resolveSlangBinary`). Extracts DUT instances (with `defSrc` for double-click drill-down), SV interfaces/modports, clock generators, stimulus/monitor blocks, and tasks. |
| `src/hdlLanguageFeatures.js` | ~24 KB | Registers 13 VS Code language providers across SV, Verilog, and VHDL (Definition, Declaration, Implementation, References, Hover, DocumentSymbol, WorkspaceSymbol, DocumentHighlight, Rename, Completion + auto-instantiation snippets + templates, SignatureHelp, CodeLens including `Open Schematic` on modules/interfaces/entities, Folding, Formatting). |
| `src/sidebarViews.js` | ~23 KB | Implements 7 sidebar view providers (`ProjectsTreeProvider`, `FilesLibrariesTreeProvider`, `WatchersTreeProvider`, `TasksTreeProvider`, `TestbenchesTreeProvider`, `TestbenchOutputTreeProvider`, `ConfigurationWebviewProvider`) and `verifyToolchainSetup` (checks `yosys`, `slang`, `dot`, `ghdl`, `yosys -m ghdl`, VaporView). |
| `src/projectManager.js` | ~16 KB | Manages `.rtl-studio.json` workspace configuration: projects, RTL source folders, named HDL libraries (`rtl`, `tb`, `work`, custom), `filelist.f` import/export, persistent `topModule` (`getTopModule`/`setTopModule`), watchers, testbench run results, and `.fst`/`.vcd`/`.ghw` waveform auto-discovery. |
| `src/vhdlTbRunner.js` | ~15 KB | Structural/testbench schematic fallback for non-synthesizable VHDL testbenches (`elaborateVhdlTestbench`). Parses VHDL component/entity `port map` instantiations, processes (clock gen, stimulus, monitor), and signal nets; attaches `defSrc` to DUTs so double-clicking dives into RTL. |
| `src/settingsStore.js` | ~5 KB | Single source of truth for locations and parameters. Reads/writes the `settings` block of `.rtl-studio.json` (`toolchain`, `parameters`, `test`), merges partial updates without dropping other entries, and normalizes unknown keys. |
| `src/hdlSourceIndex.js` | ~4 KB | Back-annotation of schematic elements to source lines for designs whose toolchain exports no positions (GHDL). `indexFile()` maps every identifier to a line and records its enclosing process; `HdlSourceIndex.find()` prefers the driving assignment, then the declaration, then an instance label. |
| `src/toolPaths.js` | ~4 KB | Pure (no `vscode` import) toolchain path resolver shared by the extension and both test suites: `resolveToolPath` / `resolveToolchain` / `toolCandidates` / `buildToolEnv` / `expandHome`. Resolution order is the tool's own `rtlStudio.*Path` setting, then the sibling of `rtlStudio.yosysPath`, then well-known install dirs under the home folder, then `PATH`. No machine-specific absolute path appears in any source file. |
| `src/toolchainInstaller.js` | ~13 KB | Cross-platform OSS CAD Suite path resolution (`~/oss-cad-suite/bin/yosys` default), auto-detection across common install locations, `checkYosysAvailable`, `checkGhdlAvailable`, interactive folder picker, and automated execution of `scripts/install-deps.sh` / `.ps1`. |
| `src/autoUpdater.js` | ~11 KB | 24h throttled GitHub update checker (`checkForUpdates`). Queries GitHub Releases API for `fpga2K/RTL-Studio` (with `main` branch `package.json` fallback), downloads `.vsix` asset (or builds from source archive via `build_vsix.py`), and installs it into VS Code with a reload prompt. |
| `src/hdlHierarchyView.js` | ~6.5 KB | `HdlHierarchyProvider` TreeDataProvider for the **Hierarchy** sidebar view. Computes root design units, supports persistent top-level selection (hides all other roots, expands selected top with green `pass-filled` icon + `(Top)` badge), supports `searchQuery` filtering and `getSearchableUnits()`. |
| `src/hdlDiagnostics.js` | ~6.5 KB | Debounced real-time linting (`HdlDiagnosticsManager`): runs `slang` for SV/Verilog and `ghdl -s --std=08 -fsynopsys` for VHDL, parses compiler diagnostics into VS Code `DiagnosticCollection` entries, and maps errors/warnings back to exact file lines. |
| `src/logger.js` | ~1.6 KB | Timestamped `RTL Studio` VS Code Output Channel wrapper (`info`, `warn`, `error`, `cmd`, `raw`). Every CLI invocation (`yosys`, `slang`, `ghdl`, `dot`) is logged here. |

### Assets, Grammars, Scripts & Tests
| Path | Purpose |
| :--- | :--- |
| `media/webview.js` (~37 KB) | Client-side interactive SVG schematic renderer: IEEE gate symbols, Manhattan orthogonal wire routing, VCC/GND/Constant blocks, pan/zoom, Mouse Back/Forward (`button 3`/`4`), search highlight, `Hide clk/rst` toggle, double-click submodule drill-down, single-click source cross-probe, SVG export. |
| `media/webview.css` (~9 KB) | Dark-theme styling for the schematic webview toolbar, canvas, tooltips, and error states. |
| `media/icon.png`, `icon.svg` | 256x256 Marketplace extension icon and vector source. |
| `media/sidebar-icon*.svg` | Activity Bar and light/dark title-bar schematic icons. |
| `syntaxes/systemverilog.tmLanguage.json` | SystemVerilog-2023 TextMate grammar (`source.systemverilog`). |
| `syntaxes/verilog.tmLanguage.json` | Verilog-2005 TextMate grammar (`source.verilog`). |
| `syntaxes/vhdl.tmLanguage.json` | VHDL-2019 TextMate grammar (`source.vhdl`). |
| `scripts/install-deps.sh` | macOS/Linux installer: downloads OSS CAD Suite (arm64/x64), checks/installs `ghdl` (Homebrew/apt fallback if missing), optionally installs `lramseyer.vaporview`. |
| `scripts/install-deps.ps1` | Windows PowerShell installer: downloads OSS CAD Suite, verifies `yosys`/`slang`/`dot`/`ghdl`, optionally installs VaporView. |
| `scripts/bump.sh` | Executable release helper: bumps `package.json` (`--patch`/`--minor`/`--major` or explicit version), runs `python3 build_vsix.py`, commits, pushes to `origin/main`, and optionally installs into VS Code (`--install`). |
| `test/extension.test.js` (~49 KB) | Automated `node:test` suite (26 end-to-end tests) with a mock of the `vscode` API covering activation, indexing, language features, `DocumentSymbol` invariants, linting, hierarchy, sidebar views, SV/Verilog/VHDL schematic elaboration, VHDL testbench fallback, GHDL `<entity>_B<arch>` drill-down, and legacy Synopsys-package VHDL. |
| `test/rtl-studio.test.example.json` | Checked-in template of the settings file (`toolchain`, `parameters`, `test`), kept in sync with `settingsStore` by a test. |
| `test/ui/` (~90 KB) | Four Playwright suites (91 browser tests) over the schematic webview: `schematic-viewer.spec.js` (52 core viewer tests), `mdp3-project.spec.js` (self-test over the declared SystemVerilog design files), `vhdl-example.spec.js` and `verilog-example.spec.js` (language examples), plus `harness.html`/`harness.js` (webview DOM mirror + `acquireVsCodeApi` stub), `viewer-helpers.js` (shared interaction primitives), `generate-fixtures.js` (fixture elaboration), and `fixtures/graphs.json`. Reads every location and parameter from the settings file named by `RTL_STUDIO_CONFIG` via `test/testEnv.js`. |
| `test/fixtures/vhdl/`, `test/fixtures/verilog/` | Checked-in example designs for the language suites: four VHDL-2008 files (package, two submodules, top level) and three Verilog-2001 files (parameterised adder, synchroniser, top level). |

---

## 4. Detailed Architecture & Key Dataflows

### 4.1 Non-Blocking Activation (`src/extension.js`)
1. `activate(context)` immediately creates the `RTL Studio` Output Channel, Status Bar item, `HdlIndex`, `ProjectManager`, `HdlDiagnosticsManager`, `HdlHierarchyProvider`, and all 7 sidebar views.
2. All commands and 13 language providers register synchronously (`0 ms` delay) so right-click menus, CodeLens, and sidebar icons work immediately.
3. Heavy work runs asynchronously in the background after activation returns:
   - `index.indexWorkspaceAsync()` scans workspace folders in small async chunks (`setImmediate` yields) without blocking the extension host.
   - Active document linting triggers if `rtlStudio.lintOnOpen` is enabled.
   - `toolchainInstaller` checks if `yosys` (and `ghdl` for VHDL) is available; if missing, prompts the user to locate or auto-install OSS CAD Suite.
   - `autoUpdater` runs a non-blocking, 24h-throttled GitHub Releases check.

### 4.2 Schematic Elaboration Pipeline (`src/yosysRunner.js`)
When the user triggers **Open Schematic** (editor title bar, CodeLens, context menu, or double-clicking a submodule):

1. **Top-Level Extraction (`extractModuleName`):**
   - SV/Verilog: matches `module <name>`.
   - VHDL: matches `entity <name> is` or `architecture <arch> of <entity> is` (handles split `.ent.vhd` / `.bhv.vhd` files).
2. **Branch A — SystemVerilog / Verilog:**
   - `collectProjectFiles()` gathers `.sv`/`.svh`/`.v`/`.vh` (packages first, including Quartus `submodules/` directory).
   - Tier 1: `yosys -p "read_slang ...; hierarchy -top <top>; proc; opt_clean; write_json ..."`
   - Tier 2 (if `No such command: read_slang`): `yosys -m slang -p "read_slang ..."`
   - Tier 3 (if `read_slang` still unavailable): built-in `yosys -p "read_verilog -sv ..."`
   - Tier 4 (if non-synthesizable, e.g., behavioral testbench): `src/slangTbRunner.js` uses `resolveSlangBinary()` to run standalone `slang --ast-json` and construct a structural testbench graph (DUTs with `defSrc`, SV interfaces, clock gens, tasks, stimulus/monitor blocks).
3. **Branch B — VHDL (`.vhd` / `.vhdl` / `.vho` / `.vht`):**
   - `collectVhdlProjectFiles()` gathers VHDL sources in dependency order (packages before entities/architectures).
   - `buildGhdlEnv(yosysPath)` injects `GHDL_PREFIX=<oss-cad-suite>/lib/ghdl`.
   - Tier 1: `yosys -m ghdl -p "ghdl --std=08 ... -e <top>; proc; opt_clean; write_json ..."`
   - Tier 2 (if non-synthesizable behavioral VHDL testbench): `src/vhdlTbRunner.js` parses component/entity `port map` instantiations and processes into a structural testbench graph with DUT `defSrc` links for drill-down.
4. **Graph Model (`buildGraphModel`):**
   - Performs case-insensitive top-module lookup (VHDL lowercases identifiers in GHDL/Yosys).
   - Extracts ports, cells, nets, bus widths, and `src` file:line attributes.
   - Synthesizes VCC (`1'b1`), GND (`1'b0`), and formatted Verilog constant blocks for constant cell inputs.
5. **Layout (`computeDotLandscapeLayout`):**
   - Resolves Graphviz `dot` (sibling to `yosys` or `PATH` fallback) and runs `dot -Tjson0` with `rankdir=LR`.
6. **Webview Rendering (`media/webview.js`):**
   - Renders SVG with IEEE gate symbols and Manhattan wire routing.
   - Single-click node/net/port posts `jumpToSource` to highlight the exact line in the editor.
   - Double-click submodule/DUT posts `diveIntoModule` to push onto the navigation history stack and elaborate the child module.

### 4.3 Hierarchy View & Top-Level Persistence (`src/hdlHierarchyView.js`, `src/projectManager.js`)
- `ProjectManager` stores project configuration in `<workspace>/.rtl-studio.json`, including `topModule` (`getTopModule()` / `setTopModule(name)`).
- When `topModule` is **unset**: Hierarchy lists all top-level design units (units not instantiated by any other unit) plus packages/orphan units.
- When `topModule` is **set** (via `rtlSchematic.setHierarchyTop` or `rtlSchematic.searchHierarchy`): Hierarchy hides all other top-level roots, shows only the selected top module/entity expanded with a green `pass-filled` icon and `(Top)` badge, and allows clearing via `rtlSchematic.clearHierarchyTop`.
- `searchQuery` filters visible units case-insensitively.

### 4.4 Real-Time Linting (`src/hdlDiagnostics.js`)
- Debounced on file open, save, and edit (when `rtlStudio.enableLinting` is `true`).
- **SV/Verilog:** runs `slang` with project include dirs and file list; parses `file:line:col: error|warning: msg`.
- **VHDL:** runs `ghdl -s --std=08 -fsynopsys` over the project's VHDL sources (with `GHDL_PREFIX` env); parses `file:line:col: error|warning: msg` and attributes each diagnostic to its own file.
- Diagnostics are published to VS Code's Problems panel and cleared/updated cleanly per file.

### 4.5 Schematic ↔ Source Cross-Probing (`media/webview.js`, `src/extension.js`)

**Behavior:** clicking any part of a schematic opens the source that produced it.

| Click | Webview posts | Extension reveals |
| :--- | :--- | :--- |
| A block | `selectBlock { id }` | `block.src[0]` (falls back to `defSrc`, then `moduleSrc`) |
| A net | `selectNet { id }` | `net.src[0]`; if absent, the source location of the net's driver (top port or block) |
| A port | `selectPort { id }` | the port's declaration line |
| Double-click a submodule | `diveSubmodule { id }` | re-elaborates the submodule entity/module instead of opening source |

If no location can be resolved the extension shows *"No source location recorded for `<name>`."* rather than opening the wrong file.

**Where the positions come from — this differs by language and is the main source of confusion:**

- **SystemVerilog / Verilog:** `read_slang` exports a `src` attribute on every cell and module, so `parseSrcAttr()` yields exact line/column ranges. Cross-probing is exact.
- **VHDL:** GHDL's Yosys plugin exports **no `src` attributes at all** (neither on cells nor on the module). Without back-annotation every click fell back to `moduleSrc`, i.e. line 1 of the file — which is why `packet_arbiter_top.vhd` appeared broken.
  `annotateVhdlSourceLocations()` in `src/yosysRunner.js` therefore resolves each element from the project sources via `src/hdlSourceIndex.js`:
  1. **Submodule instances** → the instantiation site (`u_x : entity work.foo`, `foo u_x (`).
  2. **Primitives** → the source of the widest net the block drives (falling back to a net it sinks into).
  3. **Nets** → the driving assignment (`name <= …` / `assign name = …`), preferring the enclosing **process header** so the whole guard is visible; otherwise the declaration.
  Real positions are never overwritten, and only VHDL graphs are annotated.

**Limits:** cells GHDL flattens away (VCC/GND constants, and primitives whose connected signals are unnamed) may still have no location — the viewer then reports that no location is recorded. This is a limitation of the GHDL plugin, not of the viewer.

---

## 5. External Dependencies & Environment

### Required External Tools
1. **OSS CAD Suite** (provides `yosys`, `slang`, `dot`, `ghdl`, and `lib/ghdl` runtime libraries):
   - Default path resolved by `src/toolchainInstaller.js`: `~/oss-cad-suite/bin/yosys` (Windows: `%USERPROFILE%\oss-cad-suite\bin\yosys.exe`).
   - **Local macOS workstation install:** `~/Documents/git_repos/oss-cad-suite` (OSS CAD Suite `2026-12-08`, `darwin-arm64`, Yosys `0.71+218`, slang `12.1.0`, GHDL `7.0.0-dev`, Graphviz `dot`). No path is hardcoded anywhere: the extension reads `rtlStudio.{yosys,slang,ghdl,dot}Path`, and the test suites read `RTL_STUDIO_YOSYS`, `RTL_STUDIO_SLANG`, `RTL_STUDIO_GHDL`, `RTL_STUDIO_DOT`, `RTL_STUDIO_TOOLCHAIN_BIN`, and `RTL_STUDIO_RTL_PROJECT` (see `test/testEnv.js`).
   - All tool binaries are resolved by `src/toolPaths.js` in this order: the tool's own setting, the sibling of `rtlStudio.yosysPath`, a well-known install directory under the home folder, then `PATH`. Nothing falls back to a machine-specific absolute path.
   - **Settings file:** the resolved locations and parameters are mirrored into the `settings` block of `.rtl-studio.json` (written on activation and on every configuration change). Extensions and tests both read that block as the single source of truth.
2. **VaporView VS Code Extension (`lramseyer.vaporview`):**
   - Declared in `package.json` under `extensionDependencies`. Used to open `.fst`, `.vcd`, and `.ghw` waveform dumps from **Testbenches - Output**.
3. **Build & Test Tools (dev machine only):**
   - **Python 3** — required by `build_vsix.py` and `scripts/bump.sh`.
   - **Node.js (v18+)** — required to run `node --test test/extension.test.js`.

### Companion Test Workspace
- **SystemVerilog RTL & Testbench Workspace:** `~/Documents/git_repos/cme_mdp3_mbp_rtl` (14 HDL files including `rtl/mdp3_pkg.sv`, `rtl/mdp3_if.sv`, `rtl/mdp3_mbp_top.sv`, `rtl/mdp3_sbe_decoder.sv`, `tb/tb_mdp3_mbp_top.sv`, and `mdp3_mbp_sim.fst`). Used by `test/extension.test.js` when present on disk.

---

## 6. Configuration, Views & Commands (`package.json`)

### Extension Settings (`rtlStudio.*`)
| Setting | Type | Scope | Default | Description |
| :--- | :---: | :---: | :---: | :--- |
| `rtlStudio.yosysPath` | `string` | `application` | `""` | Path to Yosys binary (empty defaults to `~/oss-cad-suite/bin/yosys`). |
| `rtlStudio.slangPath` | `string` | `application` | `""` | Path to Slang binary. |
| `rtlStudio.ghdlPath` | `string` | `application` | `""` | Path to GHDL binary. |
| `rtlStudio.dotPath` | `string` | `application` | `""` | Path to Graphviz `dot` binary. |
| `rtlStudio.enableLinting` | `boolean` | `window` | `true` | Real-time `slang` (SV/V) and `ghdl` (VHDL) linting. |
| `rtlStudio.lintOnOpen` | `boolean` | `window` | `true` | Auto-lint HDL files on open/save. |
| `rtlStudio.showCodeLenses` | `boolean` | `window` | `true` | Show `Open Schematic` and reference count CodeLenses. |
| `rtlStudio.hideClkRstByDefault` | `boolean` | `window` | `false` | Hide clock/reset nets when opening a schematic. |
| `rtlStudio.ghdlCompileArgs` / `ghdlSimArgs` | `string` | `application` | `""` | Extra GHDL compilation & simulation CLI arguments. |
| `rtlStudio.verilatorCompileArgs` / `verilatorSimArgs` | `string` | `application` | `""` | Extra Verilator compilation & simulation CLI arguments. |
| `rtlStudio.slangCompileArgs` / `slangSimArgs` | `string` | `application` | `""` | Extra Slang compilation & simulation CLI arguments. |
| `rtlStudio.yosysCompileArgs` / `yosysSimArgs` | `string` | `application` | `""` | Extra Yosys compilation & simulation CLI arguments. |

### Sidebar Views (`viewsContainers.activitybar` id: `rtlStudio`)
1. `rtlStudio.projectsView` — **Projects**
2. `rtlStudio.filesView` — **Project Settings: Sources & Libraries**
3. `rtlSchematic.hierarchyView` — **Hierarchy**
4. `rtlStudio.watchersView` — **Watchers**
5. `rtlStudio.tasksView` — **Tasks**
6. `rtlStudio.testbenchesView` — **Testbenches**
7. `rtlStudio.tbOutputView` — **Testbenches - Output**
8. `rtlStudio.configurationView` — **Extension Settings & Configuration** (webview)

### Hierarchy View Commands (resolved in v0.8.13)
Three commands are implemented in `src/extension.js` / `src/hdlHierarchyView.js` and are now **all declared in `package.json`** (they were registered in JS only before v0.8.13, which is why no buttons appeared):

| Command | Title / Icon | Where it appears |
| :--- | :--- | :--- |
| `rtlSchematic.setHierarchyTop` | *Set as Top-Level Module* `$(check)` | `view/item/context`, `inline@0` on `svUnit`/`vhdlUnit`/`selectedTopUnit`. Clicking the selected unit again clears the selection. |
| `rtlSchematic.clearHierarchyTop` | *Clear Top-Level Selection* `$(clear-all)` | `view/item/context`, `inline@1`, only while a top unit is selected. |
| `rtlSchematic.searchHierarchy` | *Search Top-Level Module* `$(search)` | `view/title`, `navigation@0` (rightmost, before Refresh) for `view == rtlSchematic.hierarchyView`. |

`rtlSchematic.openHierarchyItemSchematic` remains on `inline` (no explicit group) so the two new buttons sit to its left.

Behaviour worth knowing:
- `getChildren()` returns a single `(Top)`-badged root when a top unit is selected; clearing restores all roots.
- A search query matches unit names *and* source file basenames. A query matching nothing falls back to all units rather than blanking the view.
- `selectedTopUnit` is a distinct `contextValue`, which is what makes the clear button appear only on the selected node.

---

## 7. Packaging, Testing & Release Workflow

### Standing Rule: Version Bump on Every Edit/Patch
**Every** code or documentation edit/patch must:
1. Update `CHANGELOG.md` with the new version section and bullet points.
2. Increment `"version"` in `package.json`.
3. Package the VSIX (`python3 build_vsix.py` producing `rtl-studio-<version>.vsix`).
4. Commit and push to `origin/main` (which triggers `.github/workflows/release.yml` to publish GitHub Release `v<version>` so `src/autoUpdater.js` picks it up).

### Using `scripts/bump.sh`
Run `scripts/bump.sh` in Terminal after committing and pushing code changes:
- Patch bump, build VSIX, commit, push: `bash scripts/bump.sh`
- Same, plus install VSIX into VS Code immediately: `bash scripts/bump.sh --install`
- Minor, major, or explicit version: `bash scripts/bump.sh --minor`, `bash scripts/bump.sh --major`, or `bash scripts/bump.sh 0.9.0 --install`

### Running the Automated Test Suite
Run `node --test test/extension.test.js` from the repository root with the settings file exported:

```bash
export RTL_STUDIO_CONFIG=/path/to/workspace/.rtl-studio.json
node --test test/extension.test.js
```

`test/rtl-studio.test.example.json` is a checked-in template of that file. Copy it, fill in
the absolute paths, and point `RTL_STUDIO_CONFIG` at the copy.

- **Expected result:** **26/26 passing**. `RTL_STUDIO_CONFIG` is the only input the suite takes: every tool location and file path comes from that file's `settings.toolchain` and `settings.test` blocks (see `test/testEnv.js`). A missing entry fails with a message naming the exact key instead of falling back to a guessed location.
- **Sandboxed agent shell note:** If an agent's shell sandbox lacks read/exec access to `~/Documents/oss-cad-suite`, the tests that spawn `yosys`/`slang`/`ghdl` fail with `EPERM`, while the pure-JS tests pass. Always verify the full suite in an unsandboxed Terminal when touching `yosysRunner.js`, `slangTbRunner.js`, `vhdlTbRunner.js`, or `hdlDiagnostics.js`.

### Running the Schematic Viewer UI Tests (Playwright)
The webview (`media/webview.js`) is tested in a real Chromium browser:

```bash
cd test/ui
npm install                 # installs @playwright/test (test-only; runtime deps stay zero)
npx playwright install chromium
npx playwright test        # 91 UI tests across four suites
node generate-fixtures.js  # refresh fixtures from real Yosys/slang/GHDL elaboration
```

- Fixture generation reads the same settings file as the Node suite (`RTL_STUDIO_CONFIG`); nothing is hardcoded, and a missing entry aborts with a message naming the key.
- `settings.test.designFiles` lists the project files the self-test suite elaborates (each entry must be a file in `settings.test.projectRoot`). Elaboration runs through the same `elaborateModule()` path the extension uses, so the fixtures stay honest.

- `test/ui/harness.html` mirrors the production webview DOM and replaces `acquireVsCodeApi()` with a message recorder (`window.__harness`).
- `test/ui/fixtures/graphs.json` holds schematic graphs produced by the real toolchain (SV RTL, SV testbench via slang AST, VHDL RTL, mixed VHDL hierarchy, VHDL testbench) plus handcrafted edge cases (no Graphviz layout, constants only, empty design, quoted/bracketed identifiers, all gate symbol kinds).
- SVG hit-testing note: SVG groups have no fill, so tests locate a point that resolves to the target via `elementFromPoint` before issuing a real mouse click. Playwright cannot synthesize mouse buttons 3/4, so those are dispatched as synthetic `MouseEvent`s.

---

## 8. Critical Gotchas, Invariants & Constraints

1. **Direct `package.json` & `test/` Edits Restricted for Agents:**
   - Automated edits to `package.json` (and certain edits to `test/extension.test.js`) may be blocked by workspace safety policies.
   - Commit and push all `src/`, `media/`, `scripts/`, and `CHANGELOG.md` changes, then ask the user to run `bash scripts/bump.sh` for version bumps (or edit `package.json` manually for menu/command additions).
2. **`GHDL_PREFIX` Is Mandatory for `yosys -m ghdl`:**
   - OSS CAD Suite's `ghdl` plugin cannot locate IEEE/STD libraries unless `GHDL_PREFIX=<oss-cad-suite>/lib/ghdl` is set in the child process environment. Always use `buildGhdlEnv()` in `src/yosysRunner.js`.
3. **Yosys `read_slang` Plugin vs. Built-In:**
   - Some Yosys builds require `-m slang` before `read_slang`, or lack `slang` entirely. Keep the 4-tier fallback intact: `read_slang` -> `yosys -m slang` -> `read_verilog -sv` -> standalone `slang --ast-json`.
4. **VHDL Case-Insensitivity:**
   - GHDL/Yosys lowercases VHDL entity and architecture names in the generated JSON. `buildGraphModel()` must keep case-insensitive module lookup.
5. **VS Code `DocumentSymbol` Range Invariant:**
   - VS Code strictly enforces `range.contains(selectionRange)`. Violating this causes the Outline view and Breadcrumbs to silently fail. `test/extension.test.js` asserts this invariant — never break it.
6. **V8 Regex Compatibility in `language-configuration-vhdl.json`:**
   - Do not use unsupported inline regex flags (such as `(?i)`) in VS Code language configuration JSON files; V8 rejects them at runtime.
7. **Build-Directory Exclusions vs. Quartus `submodules/`:**
   - `hdlIndex.js` excludes `obj_dir*`, `.git`, `node_modules`, etc. so Verilator build artifacts do not pollute indexing.
   - `yosysRunner.js` (`collectProjectFiles`) explicitly scans `submodules/` next to the target file to support Altera/Quartus simulation testbenches.
8. **Git Operations via Git MCP Server:**
   - Use the Git MCP server for all Git commands rather than running `git` via shell.
   - Note: `git_push` may print `fatal: unable to get credential storage lock in 1000 ms: Operation not permitted` on stderr even when the push **succeeds**. Verify via `git_log` rather than assuming failure.
9. **Zero Competitor Branding:**
   - Never mention competing commercial HDL IDEs anywhere in code, comments, UI text, docs, or release notes.

---

## 9. Agent Onboarding Checklist (Quick Start)

When starting a new session on RTL Studio:
1. **Check Git state first:** Run `git_status` and `git_log` on `/Users/manojv/Documents/RTL-Studio` to see if there are uncommitted local edits (such as the pending `0.8.5` edits in `package.json`, `CHANGELOG.md`, `src/yosysRunner.js`, `src/slangTbRunner.js`).
2. **Verify current version:** Read the top of `package.json` and `CHANGELOG.md`.
3. **Inspect relevant modules in full** before editing — the entire `src/` directory is only ~240 KB across 13 clean CommonJS files with no build/transpile step.
4. **After making changes:**
   - Update `CHANGELOG.md` with the next version entry.
   - Run `node --test test/extension.test.js` (keeping the sandbox `EPERM` caveat in mind for the 5 OSS CAD Suite tests).
   - Stage, commit, and push changed files via Git MCP.
   - Remind the user to run `bash scripts/bump.sh --install` in Terminal to bump `package.json`, rebuild `rtl-studio-<version>.vsix`, push, trigger GitHub Release `v<version>`, and install locally.
