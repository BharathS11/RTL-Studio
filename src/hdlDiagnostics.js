'use strict';

const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const vscode = require('vscode');
const { collectProjectFiles } = require('./yosysRunner');
const { isVhdlFile, isHdlFile } = require('./hdlIndex');
const toolPaths = require('./toolPaths');
const { ghdlStdFlag, slangStdArgs } = require('./languageStandards');
const { getCompileArgs } = require('./toolArgs');

/**
 * Real-time HDL diagnostics provider powered by OSS CAD Suite:
 *  - `slang` for SystemVerilog / Verilog (project-wide via filelist.f)
 *  - `ghdl -s --std=08` (or configured project VHDL standard) for VHDL
 */
class HdlDiagnosticsManager {
  constructor(getYosysPath, statusCallbacks = {}) {
    this.getYosysPath = getYosysPath;
    this.getLanguageStandards = statusCallbacks.getLanguageStandards || (() => ({}));
    this.getToolArgs = statusCallbacks.getToolArgs || (() => ({}));
    this.onStart = statusCallbacks.onStart || (() => {});
    this.onEnd = statusCallbacks.onEnd || (() => {});
    this.logger = statusCallbacks.logger || null;
    this.collection = vscode.languages.createDiagnosticCollection('rtlStudioHdl');
    this.timers = new Map();
  }

  dispose() {
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
    this.collection.dispose();
  }

  scheduleLint(doc, delayMs = 350, { isOpenEvent = false } = {}) {
    if (!doc || doc.uri.scheme !== 'file') return;
    const cfg = vscode.workspace.getConfiguration('rtlStudio');
    if (!cfg.get('enableLinting', true)) return;
    if (isOpenEvent && !cfg.get('lintOnOpen', true)) return;

    const filePath = doc.uri.fsPath;
    if (!isHdlFile(filePath)) return;

    const prev = this.timers.get(filePath);
    if (prev) clearTimeout(prev);
    const t = setTimeout(() => {
      this.timers.delete(filePath);
      this.lintFile(filePath);
    }, delayMs);
    this.timers.set(filePath, t);
  }

  lintFile(filePath) {
    const cfg = vscode.workspace.getConfiguration('rtlStudio');
    if (!cfg.get('enableLinting', true)) {
      this.collection.clear();
      return;
    }

    if (isVhdlFile(filePath)) {
      this._lintVhdl(filePath);
    } else {
      this._lintSv(filePath);
    }
  }

  /**
   * Resolve a toolchain tool from the `rtlStudio.*` settings, falling back to
   * the yosys sibling, a well-known install, or PATH.
   */
  _resolveTool(toolName) {
    const cfg = vscode.workspace.getConfiguration('rtlStudio');
    const configured = cfg.get(`${toolName}Path`, '');
    const bin = toolPaths.resolveToolPath(toolName, configured, this.getYosysPath());
    return { bin, isExplicitPath: toolPaths.isExplicitPath(bin) };
  }

  /**
   * Environment for a lint child process: puts the OSS CAD Suite `bin`/`lib`
   * on PATH (and Qt/GTK plugin locations) so suite binaries resolve their
   * DLLs, matching the suite's bundled environment script.
   */
  _envForTool(toolName) {
    const cfg = vscode.workspace.getConfiguration('rtlStudio');
    const bin = toolPaths.resolveToolPath(toolName, cfg.get(`${toolName}Path`, ''), this.getYosysPath());
    return toolPaths.buildToolEnv({ binDir: toolPaths.binDirOf(bin) });
  }

  _lintSv(filePath) {
    const { bin: slangPath, isExplicitPath } = this._resolveTool('slang');
    if (isExplicitPath && !fs.existsSync(slangPath)) return;

    const { files, projectRoot } = collectProjectFiles(filePath);
    const standards = this.getLanguageStandards(filePath);
    const extraCompileArgs = getCompileArgs('slang', this.getToolArgs());
    // slang has no `--no-color` flag (color is opt-in via `--color-diagnostics`);
    // passing an unknown option makes it exit before parsing, so diagnostics vanish.
    const args = [
      ...slangStdArgs(files, standards),
      '--timescale', '1ns/1ps',
      '--error-limit', '50',
      ...extraCompileArgs,
      ...files
    ];

    this.onStart(`Compiling ${path.basename(filePath)} with slang…`);
    if (this.logger) this.logger.cmd(slangPath, args, projectRoot);

    execFile(
      slangPath,
      args,
      { cwd: projectRoot, maxBuffer: 16 * 1024 * 1024, env: this._envForTool('slang') },
      (_err, stdout, stderr) => {
        try {
          const output = `${stderr || ''}\n${stdout || ''}`;
          const perFile = new Map();
          for (const f of files) perFile.set(path.resolve(f), []);

          const lines = output.split(/\r?\n/);
          for (const line of lines) {
            const m = line.match(/^(.+?):(\d+):(\d+):\s*(error|warning|note):\s*(.+)$/i);
            if (!m) continue;
            const rawFile = m[1].trim();
            const absFile = path.isAbsolute(rawFile) ? rawFile : path.resolve(projectRoot, rawFile);
            const lineIdx = Math.max(0, parseInt(m[2], 10) - 1);
            const colIdx = Math.max(0, parseInt(m[3], 10) - 1);
            const sevStr = m[4].toLowerCase();
            const message = m[5].trim();

            if (sevStr === 'note') continue;
            const severity = sevStr === 'error'
              ? vscode.DiagnosticSeverity.Error
              : vscode.DiagnosticSeverity.Warning;

            const range = new vscode.Range(lineIdx, colIdx, lineIdx, colIdx + 12);
            const diag = new vscode.Diagnostic(range, message, severity);
            diag.source = 'RTL Studio (slang)';
            if (!perFile.has(absFile)) perFile.set(absFile, []);
            perFile.get(absFile).push(diag);
          }

          let totalDiags = 0;
          for (const [f, diags] of perFile.entries()) {
            totalDiags += diags.length;
            this.collection.set(vscode.Uri.file(f), diags);
          }
          if (this.logger) this.logger.info(`slang lint finished for ${path.basename(filePath)} (${totalDiags} diagnostic${totalDiags === 1 ? '' : 's'})`);
        } finally {
          this.onEnd();
        }
      }
    );
  }

  _lintVhdl(filePath) {
    const { bin: ghdlPath, isExplicitPath } = this._resolveTool('ghdl');
    if (isExplicitPath && !fs.existsSync(ghdlPath)) return;

    const absFile = path.resolve(filePath);
    // Analyze the project's VHDL sources together so `use work.<pkg>.all` resolves,
    // and enable the legacy Synopsys packages (std_logic_arith/_unsigned/_signed)
    // used by Quartus/Altera-generated VHDL.
    let files = [absFile];
    let projectRoot = path.dirname(absFile);
    try {
      const collected = collectProjectFiles(absFile);
      if (collected && Array.isArray(collected.files) && collected.files.length > 0) {
        files = collected.files;
        projectRoot = collected.projectRoot || projectRoot;
      }
    } catch (_) {
      files = [absFile];
    }

    const standards = this.getLanguageStandards(filePath);
    const extraCompileArgs = getCompileArgs('ghdl', this.getToolArgs());
    const args = ['-s', ghdlStdFlag(standards), '-fsynopsys', ...extraCompileArgs, ...files];

    this.onStart(`Compiling ${path.basename(filePath)} with ghdl…`);
    if (this.logger) this.logger.cmd(ghdlPath, args, projectRoot);

    execFile(
      ghdlPath,
      args,
      { cwd: projectRoot, maxBuffer: 8 * 1024 * 1024, env: this._envForTool('ghdl') },
      (_err, stdout, stderr) => {
        try {
          const output = `${stderr || ''}\n${stdout || ''}`;
          const perFile = new Map();
          for (const f of files) perFile.set(path.resolve(f), []);

          for (const line of output.split(/\r?\n/)) {
            const m = line.match(/^(.+?):(\d+):(\d+):\s*(error|warning)?\s*:?\s*(.+)$/i);
            if (!m) continue;
            const rawFile = m[1].trim();
            const absFileOf = path.isAbsolute(rawFile) ? rawFile : path.resolve(projectRoot, rawFile);
            const lineIdx = Math.max(0, parseInt(m[2], 10) - 1);
            const colIdx = Math.max(0, parseInt(m[3], 10) - 1);
            const sevStr = (m[4] || 'error').toLowerCase();
            const message = m[5].trim();
            if (sevStr === 'note') continue;
            const severity = sevStr === 'warning'
              ? vscode.DiagnosticSeverity.Warning
              : vscode.DiagnosticSeverity.Error;

            const range = new vscode.Range(lineIdx, colIdx, lineIdx, colIdx + 12);
            const diag = new vscode.Diagnostic(range, message, severity);
            diag.source = 'RTL Studio (ghdl)';
            if (!perFile.has(absFileOf)) perFile.set(absFileOf, []);
            perFile.get(absFileOf).push(diag);
          }

          let totalDiags = 0;
          for (const [f, diags] of perFile.entries()) {
            totalDiags += diags.length;
            this.collection.set(vscode.Uri.file(f), diags);
          }
          if (this.logger) this.logger.info(`ghdl lint finished for ${path.basename(filePath)} (${totalDiags} diagnostic${totalDiags === 1 ? '' : 's'})`);
        } finally {
          this.onEnd();
        }
      }
    );
  }
}

module.exports = { HdlDiagnosticsManager };
