# RTLStudio User Guide

**RTLStudio** is a Visual Studio Code extension for **SystemVerilog (IEEE 1800-2023)**, **Verilog (IEEE 1364-2005)**, and **VHDL (IEEE 1076-2019)** development. It combines HDL code navigation, real-time compiler linting (`slang` and `ghdl`), project and library management, interactive RTL/testbench block diagrams (`yosys` + `dot`), testbench checks, and `.fst` waveform viewing (**VaporView**).

---

## 1. Installation & Dependency Setup

### Prerequisites
- **Visual Studio Code** `>= 1.80.0` (with the `code` CLI in your `PATH`)
- **OSS CAD Suite** (`yosys` with `read_slang`, `slang`, `dot` / Graphviz, and `ghdl`) — can be installed automatically by RTL Studio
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
2. Your home directory (`~/oss-cad-suite/bin/yosys`)
3. Your system `PATH`
4. Standard locations (`~/Documents/oss-cad-suite`, `/opt/oss-cad-suite`, `/usr/local/oss-cad-suite`)

If OSS CAD Suite is not found, RTLStudio prompts you with three options:
- **Install Dependencies** — opens a folder picker defaulting to your home directory (`/home/<username>` on Linux, `/Users/<username>` on macOS, `%USERPROFILE%` on Windows), downloads the latest [YosysHQ/oss-cad-suite-build](https://github.com/YosysHQ/oss-cad-suite-build/releases) into `<selected-dir>/oss-cad-suite`, clears macOS quarantine attributes automatically, and configures `rtlStudio.yosysPath`.
- **Locate Existing...** — lets you select an existing `oss-cad-suite` directory, its `bin/` folder, or the `yosys` binary directly.
- **Later** — dismisses the startup prompt (you can re-run setup anytime via **Install / Locate Toolchain** in the sidebar).

### Terminal Installer Scripts (Optional)
You can also install OSS CAD Suite directly from a terminal:
```bash
# macOS / Linux (defaults to $HOME/oss-cad-suite)
bash scripts/install-deps.sh --with-vaporview
```
```powershell
# Windows PowerShell (defaults to %USERPROFILE%\oss-cad-suite)
powershell -ExecutionPolicy Bypass -File scripts\install-deps.ps1 -WithVaporView
```

### Verifying Your Setup
1. Click the **RTL Studio** icon in the Activity Bar (or click the **gear icon** in the top-right title bar of any HDL editor).
2. Expand **Extension Settings & Configuration** at the bottom of the sidebar.
3. Click **Verify Setup**. Confirm that `yosys`, `slang`, `dot (Graphviz)`, `ghdl`, and **VaporView (waveforms)** all report green checkmarks (`✓`).

---

## 2. Project Setup: Sources, Libraries & Settings

RTL Studio organizes your workspace from the **RTL Studio** sidebar (which can also be dragged to the right-hand Secondary Side Bar). Project metadata is stored in `.rtl-studio.json` at the root of your workspace.

### Managing Projects
- Open **Projects** in the RTL Studio sidebar.
- On first open, RTL Studio auto-discovers existing `rtl/`, `tb/`, and `filelist.f` layouts into a default project.
- Click **`+` (New RTL Project)** to add additional projects, click a project name to make it active, or click the trash icon to remove it.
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
- **Automatic Linting:** Opening or saving any `.sv`/`.v` file runs `slang` across your project files; opening or saving a `.vhd`/`.vhdl` file runs `ghdl -s --std=08 -fsynopsys` across the project's VHDL sources (the Synopsys packages `std_logic_arith`/`std_logic_unsigned`/`std_logic_signed` used by Quartus-generated VHDL are enabled). Errors and warnings appear inline in the editor and in VS Code's **Problems** panel.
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
- **Toolbar Controls:** Use the search box to filter blocks/nets/ports, toggle **Hide clk/rst** to declutter control signals, **Fit** / **`+`** / **`−`** to zoom, **Reload** after RTL edits, or **Export SVG** to save a vector diagram.

---

## 5. Running Testbenches & Viewing Waveforms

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

## 6. Troubleshooting

| Issue | Resolution |
| :--- | :--- |
| **Toolchain tools show `✗ Not found` in Verify Setup** | Click **Install / Locate Toolchain** in **Extension Settings & Configuration**, or verify `rtlStudio.yosysPath` points to `<oss-cad-suite>/bin/yosys`. |
| **Schematics or linting don't report errors** | Open **View → Output → RTL Studio** to inspect the exact `yosys`, `slang`, or `ghdl` command and stderr output. |
| **`.fst` file opens as binary/text instead of a waveform** | Install the **VaporView** extension (`code --install-extension lramseyer.vaporview`) and reload VS Code. |
| **Missing include/package errors during linting or elaboration** | Add your RTL source folders or import your `filelist.f` under **Project Settings: Sources & Libraries** so packages and interfaces are compiled first. |
