# RTLStudio — HDL IDE w/ Interactive Block Diagrams

**RTLStudio** brings hardware engineering intelligence and interactive RTL/testbench schematic visualization directly into Visual Studio Code for **SystemVerilog (IEEE 1800-2023)**, **Verilog (IEEE 1364-2005)**, **VHDL (IEEE 1076-2019)**, **PipelineC**, **Pypeline**, and **Google XLS (DSLX)**.

> **Documentation:** See the full **[RTLStudio User Guide](USER_GUIDE.md)** for step-by-step installation, project & library setup, linting, schematic cross-probing, PipelineC/Pypeline compilation & simulation, testbench execution, and waveform viewing.

---

## Key Features

### Interactive RTL & Testbench Block Diagrams
- **RTL Schematics:** Powered by Graphviz `dot`. Dataflow orientation -- placing inputs on the left, outputs on the right, and signals cleanly across stages.
- **IEEE Electrical Gate Symbols:** Renders native electrical symbols for `AND`, `OR`, `XOR`/`XNOR`, `NOT`, `BUF`, `MUX`, `DFF`, and ALU/comparator operators alongside structured submodule cards.
- **Testbench View Support:** Automatically falls back to non-synthesis mode for behavioral testbenches (supporting `$fscanf`, delays, `initial` blocks, tasks, and SystemVerilog interfaces), visualizing clock generators, stimulus drivers, monitors, interface buses, and DUT connections.
- **Bidirectional Source Cross-Probing:**
  - Click any block, gate, port, or net in the schematic to focus and highlight its exact source code.
  - Right-click any symbol or line in the editor (**View in RTL Block Diagram**) to jump to and pulse-highlight the corresponding block or net.
- **Hierarchy Drill-Down & Mouse Navigation:** Double-click any submodule or DUT to dive into its schematic; use **Mouse Back / Forward** buttons (or `Alt+←` / `Alt+→`, `Cmd+[` / `Cmd+]`, or toolbar arrows) to traverse hierarchy instantaneously.
- **Yosys / GHDL Cell & Gate-Count Statistics:** Click **Stats** in the schematic toolbar to inspect RTL cell counts, flip-flops, MUXes, memories, wire bits, and submodule hierarchy totals, or run on-demand **Estimate Gate-Level (`synth`)** synthesis for technology-independent gate counts.
- **Black Boxes for Missing Modules:** Modules without available source (vendor IP, FPGA primitives, empty Vivado stubs, files that fail to compile) are drawn as solid black boxes with their connected pins, and listed above the diagram. Definitions are searched in all RTL Source Folders and Libraries first. Pin widths come from elaboration; pin directions are inferred from the connections unless the cell is a known Xilinx primitive. Applies to SystemVerilog/Verilog; VHDL structural views mark components without an entity.
- **Fast on Large Designs:** Only the module on screen is elaborated; its submodules stay closed until you open them. The **Stats** panel therefore covers the module itself; use **Estimate Gate Count** for the whole hierarchy.
- **Architecture View:** Block level only: submodules and how they connect, with no gates. Repeated instances are stacked and related signals merged into one connection. Dashed connections marked *via logic* pass through gates or registers; **Show logic** brings those back as grouped logic blocks. A module that computes something itself (a filter, a butterfly) opens as its datapath: registers, delay lines, multipliers and adders grouped under their names from the source, with generate-loop copies stacked.
- **Clock/Reset Filter & SVG Export:** One-click **Hide clk/rst** toggle and clean vector **Export SVG**.

### Interactive Finite State Machine (FSM) Diagram Viewer
- **VHDL, Verilog & SystemVerilog Support:** Select any FSM state variable (enum, `localparam`, `parameter`, or 1-/2-process `case` state register) and right-click → **RTLStudio: Show FSM Diagram** (or invoke with no selection to pick from auto-detected FSMs in the file).
- **Clean, Collision-Free Layout:** Uses Graphviz `dot` (with `LR` / `TB` orientation toggle), radially fanned self-loops, staggered bidirectional arcs, and automatic 2D label collision avoidance so guard expressions never overlap state bubbles or each other.
- **Visual State Diagnostics:** Automatically marks the **Reset** state (dashed `RST` arrow + double ring), **Dead-end** states (red outline), **Unused/isolated** states (dashed red), and **Unresolved** dynamic next-state targets (`?`).
- **Interactive State Transition Table & Focused View:** Auto-sized, drag-resizable transition table with live filtering and clickable **From** / **To** state chips. Selecting a state or transition pans/pulses the diagram, jumps the HDL editor to that exact state or assignment, and hides unrelated transition conditions so only the selected state's or transition's conditions remain visible.
- **Clutter Controls & Live Sync:** Toggle **Hover Labels** (hide transition signal names until hovering a wire), **Conditions**, **Comments**, **Self-loops**, auto-refresh on file save, and **Export SVG**.

### Full-Featured HDL Editing & Code Navigation
- **Hover-Over Number Base Conversion:** Hover over any static numeric literal (`16'h029A`, `8'sb1111_1110`, `x"DEAD_BEEF"`, `16#29A#`, `0x1A2B`, `666`) or static `parameter` / `localparam` / `generic` / `constant` / `#define` expression (including nested references and `$clog2(...)`) to inspect its value simultaneously in **Hex**, **Decimal**, **Unsigned**, **Octal**, and **Binary**.
- **Full Syntax Highlighting (Latest IEEE Standards):**
  - SystemVerilog (up to IEEE 1800-2023): `always_ff/comb/latch`, `interface`/`modport`, `class`/`extends`/`implements`, `typedef`/`struct`/`enum`/`union`, SVA assertions, `covergroup`, UVM macros, and preprocessor directives.
  - Verilog (IEEE 1364-1995/2001/2005).
  - VHDL (up to IEEE 1076-2019): case-insensitive highlighting including VHDL-2008 block comments and VHDL-2019 Mode Views (`view`, `private`, `interface`).
- **Project-Wide Navigation:** Go to Definition (`F12` / `Cmd+Click`), Go to Declaration, Go to Implementation (`Cmd+F12` for VHDL `entity` ↔ `architecture` and SV instances), Find All References (`Shift+F12`), Document Outline (`Cmd+Shift+O`), and Workspace Symbol Search (`Cmd+T`).
- **Intelligent Code Assist:** Hover documentation, Semantic Occurrence Highlighting, Rename Refactoring (`F2`), Context-Aware Autocomplete with **auto-instantiation port-map snippets**, HDL templates, Signature Help, Code Lenses (`Open Schematic` + `N references`), structural folding, and smart indentation formatting.
- **RTL Studio Project & Settings Sidebar:** Dedicated Activity Bar panel (also reachable from the **editor right title bar** and draggable to the right sidebar) uniting **Projects**, **RTL Source Folders & Libraries** (add/remove folders, define libraries, import/export `filelist.f`), **Hierarchy**, **Watchers**, **Tasks**, **Testbenches & Output**, and **Extension Settings & Configuration** (**Verify Setup**, **Open Global Settings Menu**, **Export/Load Settings**, and **Documentation**).
- **Real-Time Project Linting & Status Bar Progress:** Runs `slang` (SystemVerilog/Verilog) and `ghdl` (VHDL) asynchronously on open, save, and ~450ms after you pause typing — linting unsaved buffer edits live (with symlink-safe diagnostic remapping and relative `-I` include resolution) and clearing errors immediately as you fix them, while reporting live indexing, compilation, and elaboration progress in the bottom status bar.

### External HDL LSP, Verible Formatting/Linting, MCP Server & Verification (v0.10.0)
- **Optional External HDL LSP (`slang-server` & `vhdl_ls`):** Zero-dependency LSP 3.17 stdio client that auto-starts when `slang-server` or `vhdl_ls` is installed (and `rtlStudio.enableExternalLsp` is enabled), generating `.slang/server.json` / `vhdl_ls.toml` only when missing so user configs are never overwritten.
- **Verible Formatting & Style Linting:** Built-in SystemVerilog/Verilog formatter (`verible-verilog-format`) and style linter (`verible-verilog-lint`) via `rtlStudio.formatDocument` and `rtlStudio.veribleLint`.
- **Built-In Read-Only MCP Server & Waveform Metadata:** Localhost-only (`127.0.0.1`) Streamable HTTP MCP server with 11 read-only HDL tools (projects, hierarchy, definitions, references, symbols, linting, diagnostics, schematics, FSMs, waveforms, and zero-Python `.vcd`/`.fst` metadata queries), Host/Origin checks, and optional Bearer token auth (`rtlStudio.toggleMcpServer`, `rtlStudio.copyMcpConfig`). Disabled by default.
- **VUnit, cocotb & WCP Waveform Integration:** Run VUnit (`run.py`) and cocotb (`Makefile`) test suites with JUnit/xUnit XML parsing (`rtlStudio.runVunitSuite`, `rtlStudio.runCocotbSuite`), and send signals directly to Surfer/VaporView via the Waveform Control Protocol (`rtlStudio.sendSignalToWaveform`).

---

## Requirements

RTL Studio relies on open-source HDL tools from the **YosysHQ OSS CAD Suite** for synthesis elaboration, testbench AST analysis, schematic layout, and real-time compiler diagnostics:

| Dependency | Version Tested | Purpose |
| :--- | :--- | :--- |
| **Visual Studio Code** | `>= 1.80.0` | Extension host |
| **[VaporView](https://marketplace.visualstudio.com/items?itemName=lramseyer.vaporview)** (`lramseyer.vaporview`) | Latest | Required VS Code extension for viewing `.fst`, `.vcd`, and `.ghw` simulation waveforms from **Testbenches - Output** |
| **OSS CAD Suite** | `2026-12-08` (`darwin-arm64`) | Bundled HDL synthesis, AST, layout, and linting toolchain below |
| — `yosys` (with `read_slang` & `-m ghdl`) | `0.71+218` | Synthesizable SystemVerilog/Verilog (`read_slang`) and VHDL (`-m ghdl`) RTL elaboration |
| — `slang` | `12.1.0` | Non-synthesizable SV/Verilog testbench AST schematics & project-wide linting |
| — `dot` (Graphviz) | Not bundled in the latest suite — install separately with `scripts/install-dot.{ps1,sh}` (pinned **16.1.2**) or from `PATH` | Landscape (`rankdir=LR`) schematic graph layout |
| — `ghdl` (VHDL prerequisite) | Not bundled in the latest suite — install separately with `scripts/install-ghdl.{ps1,sh}` (pinned **6.1.0**) or from `PATH` | Required for VHDL (`--std=08`) linting, testbench checks, and `yosys -m ghdl` VHDL schematics |
| — `verible` (`verible-verilog-format` & `verible-verilog-lint`) | Installed via `scripts/install-verible.{ps1,sh}` (pinned **v0.0-4318-g18044dc8**, prebuilt macOS / Linux x86_64 & arm64 / Windows x64) or from `PATH` | SystemVerilog/Verilog document formatting and style linting |

> **Note:** The Yosys GHDL plugin (`ghdl.so`) is only shipped by the OSS CAD Suite for `linux-x64` and `darwin-arm64`. On Windows, `yosys -m ghdl` is unavailable, so VHDL schematics use RTLStudio's structural elaboration fallback. The **Verify Setup** check reports this as informational rather than an error.

### Automated Dependency Installation (OSS CAD Suite, GHDL, Graphviz, Verible & VaporView)
On first launch, RTLStudio checks whether `yosys` is already installed (configured path, `~/rtlstudio/oss-cad-suite/bin/yosys`, `~/oss-cad-suite/bin/yosys`, `PATH`, or standard locations). If not found, it prompts you to either:
- **Install Dependencies** — asks you to pick an installation folder (defaulting to your home directory, normalized to `<chosen>/rtlstudio/` without double-nesting) and **verifies write permissions** before installing (warning you to choose another folder if unwritable). It then runs the bundled installers **in order** — OSS CAD Suite (`scripts/install-deps.*`), GHDL (`scripts/install-ghdl.*`), Graphviz (`scripts/install-dot.*`), and Verible (`scripts/install-verible.*`) — into `<chosen>/rtlstudio/{oss-cad-suite,ghdl,graphviz,verible}` and records each tool path automatically. Before each step, RTLStudio checks whether that tool is already installed; if it is, you are asked whether to **Reinstall** it or **Skip** it, so a working installation is never overwritten without your consent.
- **Locate Existing...** — lets you select an existing `rtlstudio` / `oss-cad-suite` folder or `yosys` binary on disk.

The same orchestrated flow is available from the sidebar (**Install / Locate Toolchain**).

You can also run the installer scripts directly from a terminal (each script automatically creates `<target>/rtlstudio/` and warns & exits if the destination is not writable):
```bash
# macOS / Linux — installs OSS CAD Suite + Verible into ~/rtlstudio/ by default
bash scripts/install-deps.sh --with-vaporview
```
```powershell
# Windows (PowerShell) — installs OSS CAD Suite + Verible into %USERPROFILE%\rtlstudio\ by default
powershell -ExecutionPolicy Bypass -File scripts\install-deps.ps1 -WithVaporView
```

### Standalone GHDL, Graphviz & Verible Installers (Pinned Releases)
`install-deps` installs OSS CAD Suite and Verible together (`--skip-verible` / `-SkipVerible` to skip Verible). GHDL, Graphviz, and Verible can also be installed individually from **pinned** releases into `<target>/rtlstudio/`. Each installer has a version constant at the top of the script; override it to test a candidate release:

```bash
# macOS / Linux — installs into ~/rtlstudio/{ghdl,graphviz,verible} by default
bash scripts/install-ghdl.sh                    # pinned GHDL 6.1.0
bash scripts/install-ghdl.sh --ghdl-version 6.1.0
bash scripts/install-dot.sh                     # pinned Graphviz 16.1.2
bash scripts/install-dot.sh --graphviz-version 16.1.2
bash scripts/install-verible.sh                 # pinned Verible v0.0-4318-g18044dc8
bash scripts/install-verible.sh --verible-version v0.0-4318-g18044dc8
```
```powershell
# Windows — installs into %USERPROFILE%\rtlstudio\{ghdl,graphviz,verible}
powershell -ExecutionPolicy Bypass -File scripts\install-ghdl.ps1
powershell -ExecutionPolicy Bypass -File scripts\install-ghdl.ps1 -GhdlVersion 6.1.0
powershell -ExecutionPolicy Bypass -File scripts\install-dot.ps1
powershell -ExecutionPolicy Bypass -File scripts\install-dot.ps1 -GraphvizVersion 16.1.2
powershell -ExecutionPolicy Bypass -File scripts\install-verible.ps1
powershell -ExecutionPolicy Bypass -File scripts\install-verible.ps1 -VeribleVersion v0.0-4318-g18044dc8
```

The installers print the installed binary location (`RTL_STUDIO_GHDL_PATH=` /
`RTL_STUDIO_DOT_PATH=` / `RTL_STUDIO_VERIBLE_FORMAT_PATH=`) and RTLStudio records it in the `rtlStudio.ghdlPath` /
`rtlStudio.dotPath` / `rtlStudio.veribleFormatPath` & `rtlStudio.veribleLintPath` Global Settings. They are invoked automatically as part of
the orchestrated **Install / Locate Toolchain** flow. On macOS/Linux, Graphviz is
built from the pinned source tarball; if no build tooling is available the
installer falls back to the system package manager (which does not honor the
pinned version). macOS x86_64 has no official GHDL release asset and falls back
to Homebrew.

### Installing VaporView (Waveform Viewer)
Install via VS Code Extensions Marketplace (`lramseyer.vaporview`) or command line:
```bash
code --install-extension lramseyer.vaporview
```

### Installing OSS CAD Suite Manually (macOS / Linux / Windows)
1. Download the latest release for your platform from [YosysHQ/oss-cad-suite-build](https://github.com/YosysHQ/oss-cad-suite-build/releases).
2. Extract it to your home directory (e.g., `/home/<username>/oss-cad-suite` on Linux or `/Users/<username>/oss-cad-suite` on macOS).
3. Set **`rtlStudio.yosysPath`** in VS Code Settings to `<install-dir>/oss-cad-suite/bin/yosys`. RTLStudio automatically resolves `slang`, `dot`, and `ghdl` from the same `bin/` directory; override any of them with `rtlStudio.slangPath`, `rtlStudio.ghdlPath`, or `rtlStudio.dotPath`.

---

## Extension Settings

Configure RTLStudio via **Settings (`Cmd+,`) → Extensions → RTLStudio**:

| Setting | Default | Description |
| :--- | :--- | :--- |
| `rtlStudio.yosysPath` | `~/rtlstudio/oss-cad-suite/bin/yosys` | Path to the `yosys` binary (Global Setting). A leading `~` is expanded. |
| `rtlStudio.slangPath` | `""` | Path to `slang` (Global Setting). Leave empty to auto-detect next to `yosys`, in a standard install location, or on `PATH`. |
| `rtlStudio.ghdlPath` | `""` | Path to `ghdl` (Global Setting). Leave empty to auto-detect next to `yosys`, in a standard install location, or on `PATH`. |
| `rtlStudio.dotPath` | `""` | Path to Graphviz `dot` (Global Setting). Leave empty to auto-detect next to `yosys`, in a standard install location, or on `PATH`. |
| `rtlStudio.enableLinting` | `true` | Enable real-time project-wide SystemVerilog/Verilog linting (`slang`) and VHDL linting (`ghdl`). |
| `rtlStudio.lintOnOpen` | `true` | Automatically run compiler linting when opening an HDL file (in addition to on save). |
| `rtlStudio.showCodeLenses` | `true` | Show `Open Schematic` and reference-count Code Lenses above `module`, `entity`, and `interface` declarations. |
| `rtlStudio.hideClkRstByDefault` | `false` | Hide clock and reset nets by default when opening a schematic. |
| `rtlStudio.ghdlCompileArgs` | `""` | Extra CLI arguments passed to GHDL during compilation (`-a`/`-e`/`-s` and `yosys -m ghdl`) (Global Setting). |
| `rtlStudio.ghdlSimArgs` | `""` | Extra CLI arguments passed to GHDL during simulation (`ghdl -r`, e.g. `--stop-time=10us --wave=sim.ghw`) (Global Setting). |
| `rtlStudio.verilatorCompileArgs` | `""` | Extra CLI arguments passed to Verilator during compilation (e.g. `--trace-fst -Wno-WIDTHEXPAND`) (Global Setting). |
| `rtlStudio.verilatorSimArgs` | `""` | Extra CLI arguments passed to the compiled Verilator simulation binary (e.g. `+verilator+seed+42`) (Global Setting). |
| `rtlStudio.slangCompileArgs` | `""` | Extra CLI arguments passed to Slang during compilation, linting, and elaboration (e.g. `-DDEBUG=1 -Irtl/inc`) (Global Setting). |
| `rtlStudio.slangSimArgs` | `""` | Extra CLI arguments passed to Slang during simulation / testbench analysis (Global Setting). |
| `rtlStudio.yosysCompileArgs` | `""` | Extra CLI arguments passed to Yosys during compilation / synthesis elaboration (e.g. `-q -v 2`) (Global Setting). |
| `rtlStudio.yosysSimArgs` | `""` | Extra CLI arguments passed to Yosys during simulation (`sim` pass, e.g. `-n 100 -clock clk`) (Global Setting). |
| `rtlStudio.enableExternalLsp` | `true` | Auto-start external HDL LSP servers (`slang-server`, `vhdl_ls`) when installed (Global Setting). |
| `rtlStudio.slangServerPath` | `""` | Path to `slang-server` binary; leave empty to auto-detect on `PATH` (Global Setting). |
| `rtlStudio.vhdlLsPath` | `""` | Path to `vhdl_ls` binary; leave empty to auto-detect on `PATH` (Global Setting). |
| `rtlStudio.veribleFormatPath` | `""` | Path to `verible-verilog-format` binary; leave empty to auto-detect in `~/verible/bin` or on `PATH` (Global Setting). |
| `rtlStudio.veribleLintPath` | `""` | Path to `verible-verilog-lint` binary; leave empty to auto-detect in `~/verible/bin` or on `PATH` (Global Setting). |
| `rtlStudio.mcp.enabled` | `false` | Auto-start the localhost-only (`127.0.0.1`) MCP server on activation (Global Setting). |
| `rtlStudio.mcp.port` | `0` | TCP port for the built-in MCP server (`0` picks an ephemeral port) (Global Setting). |
| `rtlStudio.mcp.requireAuth` | `true` | Require Bearer token auth for HTTP requests to the built-in MCP server (Global Setting). |
| `rtlStudio.pythonPath` | `""` | Python interpreter for VUnit/cocotb suites; leave empty to auto-detect `.venv`/`venv` or `python3` (Global Setting). |
| `rtlStudio.wcpPort` | `0` | TCP port for Surfer/VaporView Waveform Control Protocol (WCP) server on `127.0.0.1` (Global Setting). |
| `rtlStudio.xlsPath` | `""` | Path to Google XLS release/bin directory (`ir_converter_main`, `opt_main`, `codegen_main`, `interpreter_main`, `dslx_fmt`, `dslx_ls`); leave empty for auto-detection (Global Setting). |
| `rtlStudio.xlsGenerator` | `"pipeline"` | XLS `codegen_main` generator mode: `pipeline` or `combinational` (Global Setting). |
| `rtlStudio.xlsDelayModel` | `"unit"` | XLS `codegen_main` delay model: `unit`, `asap7`, or `sky130` (Global Setting). |
| `rtlStudio.xlsPipelineStages` / `xlsClockPeriodPs` | `1` / `0` | Pipeline stage count (or target clock period in ps when non-zero) for XLS pipelined codegen (Global Setting). |
| `rtlStudio.xlsOptLevel` / `xlsEnableResourceSharing` | `3` / `false` | Optimization level (`0`–`3`) and resource sharing toggle for XLS `opt_main` (Global Setting). |
| `rtlStudio.xlsUseSystemVerilog` / `xlsResetSignal` / `xlsResetActiveLow` / `xlsFlopInputs` / `xlsFlopOutputs` | `true` / `"rst"` / `false` / `true` / `true` | Verilog/SystemVerilog output, reset polarity, and I/O register controls for XLS `codegen_main` (Global Setting). |
| `rtlStudio.xlsCompareMode` / `xlsSimCycles` / `xlsAutoOpenWaveform` | `"jit"` / `64` / `true` | DSLX `interpreter_main` comparison mode (`jit`/`interpreter`/`none`), Verilator harness cycle count, and VaporView auto-open (Global Setting). |
| `rtlStudio.dslxStdlibPath` / `dslxLsPath` / `xlsCompileArgs` / `xlsSimArgs` | `""` | Optional DSLX stdlib path, `dslx_ls` LSP binary path, and extra CLI arguments for XLS compile/interpreter runs (Global Setting). |

### Settings File (single source of truth)

Every location and parameter above is mirrored into the `settings` block of the workspace
`.rtl-studio.json`, which the extension writes on activation and on every configuration
change. The file is the authoritative record of your configuration:

```json
{
  "settings": {
    "toolchain": {
      "yosysPath": "/path/to/oss-cad-suite/bin/yosys",
      "slangPath": "",
      "ghdlPath": "",
      "dotPath": ""
    },
    "parameters": {
      "enableLinting": true,
      "lintOnOpen": true,
      "showCodeLenses": true,
      "hideClkRstByDefault": false
    },
    "test": {
      "projectRoot": "",
      "testbenchFile": "",
      "topFile": "",
      "packageFile": "",
      "muxFile": ""
    }
  }
}
```

`toolchain` holds tool locations and `parameters` holds the product parameters; the
extension maintains both. The `test` block declares the files the automated test suites
exercise and is the one part you declare yourself — start from
[test/rtl-studio.test.example.json](test/rtl-studio.test.example.json). Entries the user
never set are left out rather than written back as empty strings.

## PipelineC & Pypeline Support

RTLStudio includes first-class support for **[PipelineC](https://github.com/JulianKemmerer/PipelineC)** (C-based HDL) and **Pypeline** (Python-based HDL):

- **Syntax Highlighting & Language Intelligence:** Dedicated language modes (`pipelinec` for `.pc`/`.pch`/`.pipelinec`, `pypeline` for `.pyp`/`.pypeline`) plus automatic TextMate injection into `source.c`/`source.cpp` and `source.python`, with content-aware detection for `.c`/`.h`/`.py` hardware files (without interfering with ordinary C/Python files). Includes Go to Definition, Find References, Document/Workspace Symbols, Hover docs, Autocomplete (`uintN_t`, `intN_t`, `float_e_m_t`, pragmas, `@MAIN`, `Reg`/`Wire`/`Input`/`Output`), Call Hierarchy, and `#pragma MAIN` / `@MAIN` CodeLenses.
- **Compile, Simulate & View Waveforms:** Compile to VHDL/Verilog (`--comb` or `autopipeline` mode), run Pypeline native Python simulation or `pipelinec`/`pypelinec --sim` (`verilator`, `ghdl`, `cxxrtl`, `cocotb`, `modelsim`), and auto-open generated `.fst`/`.vcd` waveforms in **VaporView**.
- **Generated RTL Schematics & One-Click Install:** Run **Open Generated Schematic** to compile and visualize the generated top-level VHDL/Verilog directly in RTLStudio's interactive block diagram, and click **Install PipelineC / Pypeline** in **Tools & Configuration** to install automatically.

## Google XLS (DSLX) Support

RTLStudio includes full IDE and end-to-end hardware flow support for **[Google XLS / DSLX](https://google.github.io/xls/)** (`.x` files):

- **Language Intelligence & Formatting:** Full DSLX syntax highlighting, Go to Definition, Find References, Document/Workspace Symbols, Hover docs (with **Hex / Decimal / Unsigned / Octal / Binary** conversion on typed literals like `u32:0xFF` and `s8:-2`), Autocomplete snippets, `dslx_fmt` formatting, optional `dslx_ls` LSP, and inline CodeLenses above `fn`, `proc`, `#[test]`, and `#[test_proc]` declarations.
- **Single-Click Full XLS Flow:** Run **DSLX: Run Full XLS Flow** to synthesize (`ir_converter_main` → `opt_main` → `codegen_main`), open the synthesized SystemVerilog/Verilog in RTLStudio's interactive block diagram, simulate with Verilator (using your own `*_tb.sv` or an auto-generated `.fst` stimulus harness), and auto-open the waveform in **VaporView**.
- **Interpreter Tests, One-Click Install & Full Settings:** Run `#[test]`/`#[test_proc]` units directly with `interpreter_main` (`--compare=jit|interpreter|none`), install Google XLS via **Install Google XLS (DSLX)** in **Tools & Configuration**, and tune every compiler, synthesis, and simulation option under **Global Settings** (`rtlStudio.xls*`).

---

## Quick Start

1. Open any SystemVerilog (`.sv`), Verilog (`.v`), VHDL (`.vhd`), PipelineC (`.pc`/`.c`), Pypeline (`.pyp`/`.py`), or Google XLS DSLX (`.x`) project in VS Code.
2. Watch the bottom status bar (**RTLStudio**) — indexing completes asynchronously in the background so menus and navigation are available immediately.
3. Click the **circuit-board icon** in the editor title bar (or click **Open Schematic** above any module or `#pragma MAIN`/`@MAIN` unit) to launch the interactive block diagram, and click **Stats** in the toolbar to inspect Yosys/GHDL cell and gate counts.
4. Right-click any signal, block, or instantiation in your HDL editor and choose **RTLStudio: View in Block Diagram** to cross-probe directly into the diagram.
5. Select an FSM state variable in any VHDL, Verilog, or SystemVerilog file and right-click → **RTLStudio: Show FSM Diagram** to inspect the state machine and its interactive State Transition Table.

---

## Contributing

Contributions are welcome! Please read **[CONTRIBUTING.md](CONTRIBUTING.md)** for the full workflow (creating an issue, branching from `main` as `feature/contrib_issue<number>`, testing, and submitting for review). You can reach out anytime at **[rtlstudio@2silicon.ai](mailto:rtlstudio@2silicon.ai)**.

If you find RTLStudio useful, please leave a **Star** on [GitHub](https://github.com/fpga2K/RTL-Studio) to help other hardware engineers discover it.
