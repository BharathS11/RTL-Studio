# RTLStudio User Guide

**RTLStudio** is a Visual Studio Code extension for **SystemVerilog (IEEE 1800-2023)**, **Verilog (IEEE 1364-2005)**, **VHDL (IEEE 1076-2019)**, **PipelineC**, **Pypeline**, and **Google XLS (DSLX)** development. It combines HDL code navigation, real-time compiler linting (`slang` and `ghdl`), project and library management, interactive RTL/testbench block diagrams (`yosys` + `dot`) with cell/gate-count statistics, an interactive Finite State Machine (FSM) diagram viewer, testbench checks, and `.fst` waveform viewing (**VaporView**).

---

## 1. Installation & Dependency Setup

### Prerequisites
- **Visual Studio Code** `>= 1.80.0` (with the `code` CLI in your `PATH`)
- **OSS CAD Suite** (`yosys` with `read_slang` and `slang`) — installed automatically by RTL Studio; the latest suite no longer bundles `ghdl` and `dot` (Graphviz), which are installed separately
- **VaporView** (`lramseyer.vaporview`) — VS Code extension required to view `.fst`, `.vcd`, and `.ghw` waveforms

### Installing from GitHub
```bash
git clone https://github.com/fpga2K/RTL-Studio.git
cd RTL-Studio
python3 build_vsix.py
code --install-extension rtl-studio-*.vsix
code --install-extension lramseyer.vaporview
```

On Windows PowerShell:
```powershell
git clone https://github.com/fpga2K/RTL-Studio.git
cd RTL-Studio
python build_vsix.py
Get-ChildItem rtl-studio-*.vsix | ForEach-Object { code --install-extension $_.FullName }
code --install-extension lramseyer.vaporview
```

### Automated Toolchain Setup (First Launch)
When you reload VS Code and open a workspace, RTLStudio automatically checks whether `yosys` is already available in:
1. Your configured `rtlStudio.yosysPath` setting
2. Your common RTLStudio folder (`~/rtlstudio/oss-cad-suite/bin/yosys`) or legacy home directory (`~/oss-cad-suite/bin/yosys`)
3. Your system `PATH`
4. Standard locations (`~/Documents/oss-cad-suite`, `/opt/oss-cad-suite`, `/usr/local/oss-cad-suite`)

If OSS CAD Suite is not found, RTLStudio prompts you with three options:
- **Install Dependencies** — opens a folder picker defaulting to your home directory (`/home/<username>` on Linux, `/Users/<username>` on macOS, `%USERPROFILE%` on Windows), normalizes the destination to `<chosen>/rtlstudio/` (without double-nesting), and **checks write permissions** before starting (warning you to pick another folder if unwritable). It then runs the bundled installers **in order** — OSS CAD Suite (`scripts/install-deps.*`), GHDL (`scripts/install-ghdl.*`), Graphviz (`scripts/install-dot.*`), and Verible (`scripts/install-verible.*`) — placing every tool under `<chosen>/rtlstudio/{oss-cad-suite,ghdl,graphviz,verible}`. Before each step, RTLStudio checks whether that tool is already installed; if it is, you are asked whether to **Reinstall** it or **Skip** it. Each tool path is recorded automatically in the corresponding Global Setting (`rtlStudio.yosysPath`, `rtlStudio.ghdlPath`, `rtlStudio.dotPath`, `rtlStudio.veribleFormatPath`, `rtlStudio.veribleLintPath`).
- **Locate Existing...** — lets you select an existing `rtlstudio` or `oss-cad-suite` directory, its `bin/` folder, or the `yosys` binary directly.
- **Later** — dismisses the startup prompt (you can re-run setup anytime via **Install / Locate Toolchain** in the sidebar).

The orchestrated installation flow is also available directly from the sidebar via the **Install / Locate Toolchain** button, which invokes the same sequential installer.

### Terminal Installer Scripts (Optional)
You can also install the toolchain directly from a terminal. Every installer places its tool under `<target>/rtlstudio/` (defaulting to `~/rtlstudio` or `%USERPROFILE%\rtlstudio`) and prints a clear warning and exits if you do not have write permission to the installation folder:

**Full installation (OSS CAD Suite + Verible + GHDL + Graphviz):**
```bash
# macOS / Linux — install-deps.sh installs both OSS CAD Suite and Verible into ~/rtlstudio/
bash scripts/install-deps.sh --with-vaporview
bash scripts/install-ghdl.sh
bash scripts/install-dot.sh
```

```powershell
# Windows PowerShell — install-deps.ps1 installs both OSS CAD Suite and Verible into %USERPROFILE%\rtlstudio\
powershell -ExecutionPolicy Bypass -File scripts\install-deps.ps1 -WithVaporView
powershell -ExecutionPolicy Bypass -File scripts\install-ghdl.ps1
powershell -ExecutionPolicy Bypass -File scripts\install-dot.ps1
```

The OSS CAD Suite installer (`install-deps.ps1` / `install-deps.sh`) downloads the latest YosysHQ release, runs the sibling Verible installer automatically (pass `--skip-verible` / `-SkipVerible` to skip), and configures `rtlStudio.yosysPath`, `rtlStudio.slangPath`, `rtlStudio.veribleFormatPath`, and `rtlStudio.veribleLintPath`. The GHDL, Graphviz, and Verible installers use **pinned versions** (GHDL 6.1.0, Graphviz 16.1.2, Verible `v0.0-4318-g18044dc8`) and can be overridden to test candidate releases before users download them:

```bash
# macOS / Linux — override the pinned versions
bash scripts/install-ghdl.sh --ghdl-version 6.1.0
bash scripts/install-dot.sh --graphviz-version 16.1.2
bash scripts/install-verible.sh --verible-version v0.0-4318-g18044dc8
```

```powershell
# Windows PowerShell — override the pinned versions
powershell -ExecutionPolicy Bypass -File scripts\install-ghdl.ps1 -GhdlVersion 6.1.0
powershell -ExecutionPolicy Bypass -File scripts\install-dot.ps1 -GraphvizVersion 16.1.2
powershell -ExecutionPolicy Bypass -File scripts\install-verible.ps1 -VeribleVersion v0.0-4318-g18044dc8
```

Each installer prints the discovered binary location (`RTL_STUDIO_GHDL_PATH=` / `RTL_STUDIO_DOT_PATH=` / `RTL_STUDIO_VERIBLE_FORMAT_PATH=`) which RTLStudio records in the corresponding Global Setting.

### Verifying Your Setup
1. Click the **RTL Studio** icon in the Activity Bar (or click the **gear icon** in the top-right title bar of any HDL editor).
2. Expand **Extension Settings & Configuration** at the bottom of the sidebar.
3. Click **Verify Setup**. Confirm that `yosys`, `slang`, `dot (Graphviz)`, `ghdl`, `verible-verilog-format`, `verible-verilog-lint`, and **VaporView (waveforms)** all report green checkmarks (`✓`).

> **Note:** On Windows, the `yosys -m ghdl` check is reported as an informational (amber) status, not a failure. The Yosys GHDL plugin is only shipped by the OSS CAD Suite for `linux-x64` and `darwin-arm64`; on Windows, VHDL schematics use RTLStudio's structural elaboration fallback.

---

## 2. Project Setup: Sources, Libraries & Settings

RTL Studio organizes your workspace from the **RTL Studio** sidebar (which can also be dragged to the right-hand Secondary Side Bar). Get to the sidebar by clicking on the RTLStudio icon on the left side panel. 
Project metadata is stored in `.rtl-studio.json` at the root of your workspace.

### Managing Projects
- Open **Projects** in the RTL Studio sidebar.
- On first open, RTL Studio auto-discovers existing `rtl/`, `tb/`, and `filelist.f` layouts into a default project (vscode workspace).
- Click **`+` (New RTL Project)** to add additional projects, click a project name to make it active, or click the trash icon to remove it. Removing it from the menu doesn't erase any files on the filesystem. 
- You can have more than one project defined, but only one active at a time.

### Adding RTL Source Folders & Defining Libraries
Under **Project Settings: Sources & Libraries**:
- **Add RTL Source Folder (`+ folder` icon or `+ Source Folder` button):** Pick a directory containing `.sv`, `.v`, `.vhd`, or `.vhdl` files and assign it to a library name (for example, `rtl`, `tb`, `ip_core`, or `work`).
- **Add HDL Library (`+ library` icon or `+ Library` button):** Create a named library manually, then click **`+`** on that library to add individual HDL files.
- **Import / Export `filelist.f`:** Click the cloud-download icon in **Project Settings: Sources & Libraries** (or use **Tasks**) to import an existing `filelist.f` into libraries, or export your current library files back to `filelist.f`.
- Libraries can have language version settings assigned like Verilog '93, VHDL 2008, etc. These settings are sent to the tools as arguments during compilation.

### Watchers
Under **Watchers**, click **`+`** to track additional folders or filelists associated with your project.

### Extension Settings & Configuration
In the **Extension Settings & Configuration** panel, you can adjust settings inline or manage configurations:
- **Tool binaries (`yosys`, `slang`, `ghdl`, `dot`):** Each has its own Global Setting (`rtlStudio.yosysPath`, `rtlStudio.slangPath`, `rtlStudio.ghdlPath`, `rtlStudio.dotPath`). Leave a field empty to auto-detect that tool next to `yosys`, in a standard OSS CAD Suite location, or on `PATH`. A leading `~` is expanded in every path.
- **Extra Tool Arguments (Global Settings):** Configure separate compilation and simulation CLI arguments for GHDL (`rtlStudio.ghdlCompileArgs` / `rtlStudio.ghdlSimArgs`), Verilator (`rtlStudio.verilatorCompileArgs` / `rtlStudio.verilatorSimArgs`), Slang (`rtlStudio.slangCompileArgs` / `rtlStudio.slangSimArgs`), and Yosys (`rtlStudio.yosysCompileArgs` / `rtlStudio.yosysSimArgs`). Stored in VS Code's Global Settings menu and automatically appended to compilation and simulation commands when set.
- **Real-Time Linting (`rtlStudio.enableLinting`):** Enable/disable background `slang` and `ghdl` linting.
- **Lint on File Open (`rtlStudio.lintOnOpen`):** Automatically lint HDL files when opened (in addition to on save).
- **Show Code Lenses (`rtlStudio.showCodeLenses`):** Toggle inline `Open Schematic` and reference-count links above modules, interfaces, and entities.
- **Hide clk/rst by Default (`rtlStudio.hideClkRstByDefault`):** Start schematics with clock and reset nets hidden.
- **Settings file:** Every change above is written to the `settings` block of `.rtl-studio.json` in your workspace root, which acts as the single source of truth for locations and parameters.
- **Export Settings / Load Settings:** Save or restore your combined project and extension settings as a portable JSON file.
- **Open Global Settings Menu:** Jump directly to VS Code's full Settings UI filtered to `rtlStudio`.

---

## 3. Code Navigation & Real-Time Linting

### Indexing & Status Bar Progress
RTL Studio indexes your HDL workspace asynchronously on startup so menus and navigation remain responsive immediately. Watch the bottom status bar (**RTL Studio**) for live progress (`Indexing HDL…`, `Compiling with slang…`, `Elaborating…`) until it shows `Ready (N files · M symbols)`.

### HDL Code Navigation
Supported across SystemVerilog-2023, Verilog-2005, and VHDL-2019:
- **Go to Definition (`F12` / `Cmd+Click` / `Ctrl+Click`):** Jump to declarations for modules, packages, parameters, `localparam`, enums, structs, interfaces, interface members (`if_bus.tvalid`), and VHDL signals/entities.
- **Go to Implementation (`Cmd+F12` / `Ctrl+F12`):** Jump between VHDL `entity` and `architecture`, or from module instantiations to definitions.
- **Find All References (`Shift+F12`):** Locate every usage of a parameter, signal, or module across all project files.
- **Document Outline (`Cmd+Shift+O` / `Ctrl+Shift+O`) & Workspace Symbols (`Cmd+T` / `Ctrl+T`):** Navigate symbols within a file or across the entire design.
- **Rename Refactoring (`F2`), Hover Docs, Folding, Formatting, & Auto-Instantiation Snippets:** Type a module name to insert a full port-map instantiation template.
- **Design Hierarchy:** Expand **Hierarchy** in the RTL Studio sidebar to inspect the top-to-bottom module/DUT instantiation tree.
- **Set the Top Level:** Click the check mark (`✓`) next to a module or entity to make it the project top level; it is badged `(Top)` and the view shows only that subtree. Click it again — or the clear (`✕`) button — to show all top levels.
- **Search Top Level:** Click the magnifier at the right of the **Hierarchy** title bar to pick a top level by name. The search matches unit names and source file basenames.

### Running Linting Analysis
- **Automatic Linting (Live As You Type):** Opening, saving, or pausing briefly (~450ms) after typing in any `.sv`/`.v` file runs `slang` (linting unsaved buffer contents live via a temporary shadow file with `-I` include-dir forwarding and symlink-safe path remapping); doing the same in a `.vhd`/`.vhdl` file runs `ghdl -s --std=08 -fsynopsys` across the project's VHDL sources (the Synopsys packages `std_logic_arith`/`std_logic_unsigned`/`std_logic_signed` used by Quartus-generated VHDL are enabled). Errors and warnings appear and clear inline in the editor and in VS Code's **Problems** panel whether the file is saved or unsaved.
- **Manual Project Lint:** In the **Tasks** view of the RTL Studio sidebar, click **Lint Active Project (slang / ghdl)**.
- **Activity & Command Logs:** Every CLI invocation (`yosys`, `slang`, `ghdl`, `dot`, `vscode.open`) and its status is logged to **View → Output → RTL Studio** (or click **Show RTL Studio Output Log** in **Tasks** or **Testbenches - Output**).

---

## 4. Interactive RTL & Testbench Schematics

### Opening a Block Diagram
You can launch the interactive block diagram from four places:
1. Click the **RTLStudio diagram icon** in the top-right title bar of an open `.sv`, `.v`, or `.vhd` editor.
2. Click the **`Open Schematic`** CodeLens directly above any `module` declaration.
3. Hover over any module in the **Hierarchy** or **Testbenches** sidebar view and click its inline schematic icon.
4. Hover over a SystemVerilog/Verilog file in **Project Settings: Sources & Libraries** and click its inline schematic icon.

### RTL Mode vs. Testbench Mode
- **Synthesizable RTL:** Elaborated via `yosys` (`read_slang`) and laid out left-to-right with Graphviz `dot`, rendering IEEE electrical symbols (`AND`, `OR`, `XOR`, `NOT`, `BUF`, `MUX`, `DFF`, ALU/comparators) alongside submodule blocks. Static constant inputs (such as default MUX values) are explicitly connected to **VCC** (`1'b1`), **GND** (`1'b0`), or formatted **Constant** blocks.
- **Behavioral Testbenches:** When a top module contains non-synthesizable constructs (`initial`, delays, `$fscanf`, tasks, interfaces), RTL Studio automatically falls back to `slang` AST elaboration to visualize clock/stimulus drivers, interface buses, monitors, and the DUT.

### Navigating & Cross-Probing Schematics
- **Schematic → Source:** Click any block, gate, port, or net to jump to and highlight its exact source location in the editor.
- **Source → Schematic:** Right-click any signal, block, or instantiation in your editor and select **View in RTL Block Diagram** to focus and pulse-highlight that element in the open schematic.
- **Hierarchy Drill-Down:** Double-click any submodule or DUT block to dive into its internal schematic.
- **Back / Forward Navigation:** Use your mouse **Back / Forward** buttons, `Alt+←` / `Alt+→`, the toolbar arrows, or the clickable breadcrumb trail.
- **Toolbar Controls:** Use the search box to filter blocks/nets/ports, click **Stats** to open the cell & gate-count drawer, toggle **Hide clk/rst** to declutter control signals, **Fit** / **`+`** / **`−`** to zoom, **Reload** after RTL edits, or **Export SVG** to save a vector diagram.

### Viewing Yosys / GHDL Cell & Gate-Count Statistics
1. Open any RTL schematic and click **Stats** in the top-right toolbar to open the collapsible **Statistics** drawer.
2. **RTL Elaboration Stats (Immediate):** Displays the Yosys `stat -json` breakdown for the current module (and full hierarchy totals when submodules are present), categorized into Flip-Flops/Latches, Combinational/MUX/ALU cells, Memories, Submodules, Wires, and Wire Bits — along with a sorted table of exact cell types.
3. **Gate-Level Estimation (`synth`):** Click **Estimate Gate-Level (`synth`)** inside the drawer to run an on-demand Yosys gate-level synthesis pass (`synth` + `stat -json`) for technology-independent primitive gate counts (`$_AND_`, `$_OR_`, `$_XOR_`, `$_MUX_`, `$_DFF_*`, etc.) without slowing down normal schematic opening.

---

## 5. Interactive Finite State Machine (FSM) Diagram Viewer

RTLStudio extracts and visualizes Finite State Machines directly from **VHDL**, **Verilog**, and **SystemVerilog** source files (supporting 1-process and 2-process `case`/`casez`/`casex` and `when` state machines, `typedef enum`, `localparam`/`parameter`, and VHDL enumerated types).

### Opening an FSM Diagram
1. Open a `.sv`, `.v`, or `.vhd`/`.vhdl` file containing an FSM.
2. Select (or place the cursor on) the FSM state variable (e.g., `state` or `next_state`) and right-click → **RTLStudio: Show FSM Diagram**.
3. If no state variable is under the cursor, RTLStudio automatically scans the file and opens the FSM directly (or prompts you with a picker if multiple FSMs exist in the file).

### Reading State & Transition Indicators
- **Reset State:** Marked with a green double-ring pill and a dashed `RST` entry arrow.
- **Dead-End State:** Highlighted with a solid red outline (reachable state with no outgoing transitions).
- **Unused State:** Highlighted with a dashed red outline (isolated state with no incoming or outgoing transitions).
- **Unresolved Target (`?`):** Dashed yellow circle when a transition assigns a dynamic/non-constant expression.
- **Previous / Next Highlighting:** Clicking any state highlights incoming predecessor states/wires in **blue** and outgoing successor states/wires in **teal**.

### Interactive State Transition Table & Clutter Controls
- **Auto-Sized & Resizable Table:** The **State Transition Table** opens on the right, automatically sized to fit state names, wrapped guard conditions, and source line numbers. Drag its left edge to resize it, or click **Table** to collapse/reopen it.
- **Filter:** Type in the filter box (`Filter states or signals...`) to narrow rows by state name, guard signal, or inline comment.
- **Focused State Selection:** Click any **From** or **To** state chip in the table (or any state bubble in the diagram) to pan and pulse-highlight that state, jump your HDL editor to its source code, and **show only that state's transition conditions while hiding all other transition labels**.
- **Focused Transition Selection:** Click any transition row (or wire) to highlight that single transition, hide all other transition labels, and jump the editor to its exact assignment line. Click empty canvas to restore all labels.
- **Hover Labels Mode:** Click **Hover Labels** in the toolbar to hide all transition signal names until you hover over a wire.
- **Toolbar Controls:** Switch layout direction (**Dir: LR / TB**), toggle **Conditions**, **Comments**, and **Self-loops**, **Fit** / **`+`** / **`−`**, **Reload** (also auto-updates when you save the HDL file), or **Export SVG**.

---

## 6. Running Testbenches & Viewing Waveforms

### Running Testbench Compile Checks
1. Open the **Testbenches** view in the RTL Studio sidebar (automatically populated from `tb` libraries and `tb_*` / `*_tb` modules).
2. Click a testbench name to open its source file, or hover and click **`▶` (Compile / Run Testbench Check)** to compile the testbench and its dependencies with `slang` (or `ghdl` for VHDL).
3. Results appear under **Testbenches - Output** with `PASS` / `FAIL` status, duration, and timestamp.
4. Click any result entry to open its full compiler log in **Output → RTL Studio**.

### Viewing `.fst`, `.vcd`, and `.ghw` Waveforms
1. After running your simulator (such as Verilator, Icarus Verilog, or GHDL) to generate a `.fst`, `.vcd`, or `.ghw` dump file in your workspace, expand **Testbenches - Output** in the RTL Studio sidebar.
2. Discovered waveform files (with `.fst` prioritized) appear automatically as **`View Waveform: <filename>`** with file size.
3. Click the waveform entry (or click the **pulse icon** in the **Testbenches - Output** title bar / **Tasks → View Waveform (.fst)**) to open the waveform directly in VS Code's default waveform viewer (**VaporView**).
4. If VaporView (`lramseyer.vaporview`) is not installed, RTL Studio prompts you with a one-click **Install VaporView** action.

---

## 7. External HDL LSP, Verible, MCP Server & Verification Suites (v0.10.0)

### External HDL LSP (`slang-server` & `vhdl_ls`) and Verible
- **External LSP:** When `rtlStudio.enableExternalLsp` is `true` (default), RTLStudio automatically starts `slang-server` (for SystemVerilog/Verilog) and/or `vhdl_ls` (for VHDL) if found on `PATH` or via `rtlStudio.slangServerPath` / `rtlStudio.vhdlLsPath`. Missing `.slang/server.json` or `vhdl_ls.toml` files are generated automatically without overwriting existing user configs.
- **Verible Formatting & Style Linting:**
  - Run **RTLStudio: Format HDL Document (Verible)** (`rtlStudio.formatDocument`) or use VS Code's standard **Format Document** action on `.sv`/`.v` files when `verible-verilog-format` is installed.
  - Run **RTLStudio: Lint Active File with Verible** (`rtlStudio.veribleLint`) to publish style diagnostics in the Problems panel (separate from `slang`/`ghdl`).

### Built-In Read-Only MCP Server (AI Assistant Integration)
- RTLStudio includes a localhost-only (`127.0.0.1`) Streamable HTTP MCP server exposing 11 read-only HDL tools (`rtl_list_projects`, `rtl_get_hierarchy`, `rtl_find_definition`, `rtl_find_references`, `rtl_list_symbols`, `rtl_lint_project`, `rtl_get_diagnostics`, `rtl_get_schematic_summary`, `rtl_get_fsm_summary`, `rtl_list_waveforms`, `rtl_query_waveform_metadata`).
- Disabled by default (`rtlStudio.mcp.enabled: false`). Start or stop it anytime with **RTLStudio: Start/Stop MCP Server** (`rtlStudio.toggleMcpServer`).
- Run **RTLStudio: Copy MCP Client Config** (`rtlStudio.copyMcpConfig`) to copy the ready-to-paste JSON snippet (including the ephemeral URL and Bearer token when `rtlStudio.mcp.requireAuth` is `true`) to your clipboard.
- Waveform metadata queries (`rtl_query_waveform_metadata`) parse `.vcd` and `.fst` headers directly in Node.js with no Python dependency.

### VUnit, cocotb & WCP Waveform Control
- **VUnit Suites:** Run **RTLStudio: Run VUnit Test Suite** (`rtlStudio.runVunitSuite`) when a `run.py` exists in the active project root. Uses `rtlStudio.pythonPath` (or auto-detected `.venv`/`venv`/`python3`), streams per-test pass/fail results to **Output → RTL Studio**, and parses JUnit/xUnit XML summaries.
- **cocotb Suites:** Run **RTLStudio: Run cocotb Test Suite** (`rtlStudio.runCocotbSuite`) when a cocotb `Makefile` exists in the active project root.
- **Send Signal to Waveform (WCP):** Set `rtlStudio.wcpPort` to the TCP port exposed by Surfer or VaporView, place your cursor on any HDL signal, and run **RTLStudio: Send Signal to Waveform (WCP)** (`rtlStudio.sendSignalToWaveform`) to push matching hierarchical signal candidates directly to the waveform viewer.

### PipelineC & Pypeline Workflow (`v0.11.0`)
- **Installation:** Click **Install PipelineC / Pypeline** in **Tools & Configuration** (or run **RTLStudio: Install PipelineC / Pypeline**). RTLStudio clones `JulianKemmerer/PipelineC`, configures `rtlStudio.pipelinecPath`, and verifies it in **Verify Setup**.
- **File Detection & Editing:** Dedicated extensions (`.pc`, `.pch`, `.pipelinec`, `.pyp`, `.pypeline`) activate automatically; standard `.c`/`.h`/`.py` files with PipelineC pragmas/headers or Pypeline imports/decorators (`@MAIN`, `Reg[...]`, `Wire[...]`) receive injected syntax highlighting, Go to Definition, Find References, Autocomplete, Hierarchy view entries, and `#pragma MAIN`/`@MAIN` CodeLenses while leaving ordinary C/Python files untouched.
- **Compilation & Schematics:** Use **RTLStudio: PipelineC/Pypeline — Compile to VHDL/Verilog** (`rtlStudio.pipelinecCompile`) or **Open Generated Schematic** (`rtlStudio.pipelinecOpenSchematic`) to compile in `comb` (`--comb`) or `autopipeline` mode (`rtlStudio.pipelinecMode`) and open the generated top-level HDL in RTLStudio's interactive block diagram.
- **Simulation & Waveforms:** Run **Simulate** or **Simulate + Waveform** from CodeLenses, **Testbenches**, **Hierarchy**, **Tasks**, or the editor title bar. Choose `auto`, `native` (Pypeline Python sim), `verilator`, `ghdl`, `cxxrtl`, `cocotb`, or `modelsim` via `rtlStudio.pipelinecSimBackend`. Generated `.fst`/`.vcd` waveforms are recorded in **Testbenches - Output** and auto-opened in **VaporView** when `rtlStudio.pipelinecAutoOpenWaveform` is enabled.

### Hover-Over Number Base Conversion (`v0.11.2`)
- Hover over any static numeric literal across SystemVerilog, Verilog, VHDL, PipelineC, Pypeline, or DSLX (`16'h029A`, `8'sb1111_1110`, `x"DEAD_BEEF"`, `16#29A#`, `u32:0xFF`, `s8:-2`, `0x1A2B`, `0o755`, `666`) to view its live **Hex**, **Decimal**, **Unsigned**, **Octal**, and **Binary** representations.
- Hover over static `parameter`, `localparam`, `generic`, `constant`, `enum`, or `#define` symbols to automatically evaluate static constant expressions (including nested references and `$clog2(...)`) and display their base conversions directly inside the hover popup.

### Google XLS / DSLX Workflow (`v0.12.0`)
- **Installation:** Click **Install Google XLS (DSLX)** in **Tools & Configuration** (or run **RTLStudio: Install Google XLS (DSLX)**) to download the latest Google XLS release binaries (`ir_converter_main`, `opt_main`, `codegen_main`, `interpreter_main`, `dslx_fmt`, `dslx_ls`) and save `rtlStudio.xlsPath` in Global Settings. Click **Verify Setup** to confirm detection.
- **Single Unified Flow:** Click **Run Full XLS Flow** from the editor title bar, inline CodeLens above any `fn`/`proc`, **Hierarchy**, or **Tasks** to run the entire pipeline in one step: **DSLX → XLS IR → Opt IR → SystemVerilog/Verilog → Interactive Block Diagram → Verilator Waveform Simulation → VaporView**.
- **DSLX Interpreter & Custom Testbenches:** Click **Run Test (Interpreter)** above any `#[test]` or `#[test_proc]` (or run it from **Testbenches**) to verify via `interpreter_main`. For waveform simulation, RTLStudio automatically picks up a sibling `*_tb.sv`/`tb_*.sv` if present, or generates a self-contained Verilator SystemVerilog stimulus harness dumping `.fst` waveforms to `<sim>/xls_output/<name>/`.
- **Compiler, Synthesis & Simulation Settings:** Configure `rtlStudio.xlsGenerator` (`pipeline`/`combinational`), `rtlStudio.xlsDelayModel` (`unit`/`asap7`/`sky130`), `rtlStudio.xlsPipelineStages`, `rtlStudio.xlsClockPeriodPs`, `rtlStudio.xlsOptLevel`, `rtlStudio.xlsUseSystemVerilog`, `rtlStudio.xlsResetSignal`, `rtlStudio.xlsResetActiveLow`, `rtlStudio.xlsFlopInputs`, `rtlStudio.xlsFlopOutputs`, `rtlStudio.xlsEnableResourceSharing`, `rtlStudio.xlsCompareMode`, `rtlStudio.xlsSimCycles`, `rtlStudio.xlsAutoOpenWaveform`, `rtlStudio.dslxStdlibPath`, `rtlStudio.dslxLsPath`, `rtlStudio.xlsCompileArgs`, and `rtlStudio.xlsSimArgs` in **Settings → Extensions → RTLStudio**.

---

## 8. Troubleshooting

| Issue | Resolution |
| :--- | :--- |
| **Toolchain tools show `✗ Not found` in Verify Setup** | Click **Install / Locate Toolchain** in **Extension Settings & Configuration**, or verify `rtlStudio.yosysPath` points to `<oss-cad-suite>/bin/yosys`. |
| **Schematics or linting don't report errors** | Open **View → Output → RTL Studio** to inspect the exact `yosys`, `slang`, or `ghdl` command and stderr output. |
| **`.fst` file opens as binary/text instead of a waveform** | Install the **VaporView** extension (`code --install-extension lramseyer.vaporview`) and reload VS Code. |
| **Missing include/package errors during linting or elaboration** | Add your RTL source folders or import your `filelist.f` under **Project Settings: Sources & Libraries** so packages and interfaces are compiled first. |
