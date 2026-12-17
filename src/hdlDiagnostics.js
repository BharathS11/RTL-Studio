'use strict';

const { execFile } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vscode = require('vscode');
const { collectProjectFiles } = require('./yosysRunner');
const { isVhdlFile, isHdlFile } = require('./hdlIndex');
const { computeFilesHash } = require('./artifactCache');
const { generateVhdlBlackboxStubs } = require('./vhdlStubGen');
const toolPaths = require('./toolPaths');
const { ghdlStdFlag, slangStdArgs } = require('./languageStandards');
const { getCompileArgs } = require('./toolArgs');

function canonicalPath(p) {
  if (!p) return '';
  let resolved = path.resolve(p);
  try {
    resolved = fs.realpathSync(resolved);
  } catch (_) {}
  return (process.platform === 'win32' || process.platform === 'darwin')
    ? resolved.toLowerCase()
    : resolved;
}

function sameFilePath(a, b) {
  if (!a || !b) return false;
  return canonicalPath(a) === canonicalPath(b);
}

function matchesTempFile(candidatePath, dirty) {
  if (!candidatePath || !dirty || !dirty.tempFile) return false;
  if (sameFilePath(candidatePath, dirty.tempFile)) return true;
  if (dirty.realTemp && canonicalPath(candidatePath) === dirty.realTemp) return true;
  if (dirty.tempBase && path.basename(candidatePath).toLowerCase() === dirty.tempBase.toLowerCase()) return true;
  return false;
}

/**
 * Real-time HDL diagnostics provider powered by OSS CAD Suite:
 *  - `slang` for SystemVerilog / Verilog (project-wide via filelist.f, with
 *    auto-generated Verilog blackbox stubs for any instantiated VHDL entities)
 *  - `ghdl -s --std=08` (or configured project VHDL standard) for VHDL
 *
 * Includes per-file debouncing, live unsaved-buffer linting via temporary shadow
 * files with symlink-safe path remapping, content-hash deduplication, and
 * in-flight process cancellation so stale runs never overwrite newer diagnostics.
 */
class HdlDiagnosticsManager {
  constructor(getYosysPath, statusCallbacks = {}) {
    this.getYosysPath = getYosysPath;
    this.getLanguageStandards = statusCallbacks.getLanguageStandards || (() => ({}));
    this.getToolArgs = statusCallbacks.getToolArgs || (() => ({}));
    this.getProjectVhdlFiles = statusCallbacks.getProjectVhdlFiles || (() => []);
    this.onStart = statusCallbacks.onStart || (() => {});
    this.onEnd = statusCallbacks.onEnd || (() => {});
    this.logger = statusCallbacks.logger || null;
    this.collection = vscode.languages.createDiagnosticCollection('rtlStudioHdl');
    this.timers = new Map();
    this.lastLintHash = new Map(); // scopeKey -> sha256
    this.activeRuns = new Map(); // scopeKey -> { runId, child }
    this._runSeq = 0;
  }

  dispose() {
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
    for (const run of this.activeRuns.values()) {
      try { if (run.child && !run.child.killed) run.child.kill(); } catch (_) {}
      if (typeof run.cleanup === 'function') {
        try { run.cleanup(); } catch (_) {}
      }
    }
    this.activeRuns.clear();
    this.lastLintHash.clear();
    this.collection.dispose();
  }

  invalidateCache() {
    this.lastLintHash.clear();
  }

  _createDirtyTempFile(filePath, unsavedText) {
    if (typeof unsavedText !== 'string') {
      return { tempFile: '', absTemp: '', realTemp: '', tempBase: '', cleanup: () => {} };
    }
    const ext = path.extname(filePath) || '.sv';
    const hash = crypto.createHash('sha1').update(`${filePath}:${Date.now()}:${Math.random()}`).digest('hex').slice(0, 12);
    const tempFile = path.join(os.tmpdir(), `rtl_studio_live_${hash}${ext}`);
    fs.writeFileSync(tempFile, unsavedText, 'utf8');
    const absTemp = path.resolve(tempFile);
    const realTemp = canonicalPath(tempFile);
    const tempBase = path.basename(tempFile);
    let cleaned = false;
    return {
      tempFile,
      absTemp,
      realTemp,
      tempBase,
      cleanup: () => {
        if (cleaned) return;
        cleaned = true;
        try { if (fs.existsSync(tempFile)) fs.unlinkSync(tempFile); } catch (_) {}
      }
    };
  }

  scheduleLint(doc, delayMs = 350, { isOpenEvent = false, force = false, isChangeEvent = false } = {}) {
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
      const unsavedText = (doc && typeof doc.getText === 'function' && (doc.isDirty || isChangeEvent))
        ? doc.getText()
        : null;
      this.lintFile(filePath, { force, unsavedText });
    }, delayMs);
    this.timers.set(filePath, t);
  }

  lintFile(filePath, { force = false, unsavedText = null } = {}) {
    const cfg = vscode.workspace.getConfiguration('rtlStudio');
    if (!cfg.get('enableLinting', true)) {
      this.collection.clear();
      return;
    }

    if (isVhdlFile(filePath)) {
      this._lintVhdl(filePath, { force, unsavedText });
    } else {
      this._lintSv(filePath, { force, unsavedText });
    }
  }

  _cancelInFlight(scopeKey) {
    const prev = this.activeRuns.get(scopeKey);
    if (prev) {
      if (prev.child && !prev.child.killed) {
        try { prev.child.kill(); } catch (_) {}
      }
      if (typeof prev.cleanup === 'function') {
        try { prev.cleanup(); } catch (_) {}
      }
    }
    this.activeRuns.delete(scopeKey);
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

  _envForTool(toolName) {
    const cfg = vscode.workspace.getConfiguration('rtlStudio');
    const bin = toolPaths.resolveToolPath(toolName, cfg.get(`${toolName}Path`, ''), this.getYosysPath());
    return toolPaths.buildToolEnv({ binDir: toolPaths.binDirOf(bin) });
  }

  _lintSv(filePath, { force = false, unsavedText = null } = {}) {
    const { bin: slangPath, isExplicitPath } = this._resolveTool('slang');
    if (isExplicitPath && !fs.existsSync(slangPath)) return;

    const { files, projectRoot } = collectProjectFiles(filePath);
    const extraVhdlFiles = this.getProjectVhdlFiles(filePath) || [];
    const stubs = generateVhdlBlackboxStubs({ targetFile: filePath, svFiles: files, extraVhdlFiles });
    const standards = this.getLanguageStandards(filePath);
    const extraCompileArgs = getCompileArgs('slang', this.getToolArgs());
    const scopeKey = `sv:${path.resolve(projectRoot)}`;
    const fingerprint = computeFilesHash({
      kind: 'lint-sv',
      topModule: scopeKey,
      files: stubs.vhdlFiles.length > 0 ? [...files, ...stubs.vhdlFiles] : files,
      inlineText: typeof unsavedText === 'string' ? unsavedText : '',
      extra: {
        standards,
        extraCompileArgs,
        bin: slangPath,
        stubbedModules: stubs.stubbedModules,
        dirtyFile: typeof unsavedText === 'string' ? path.resolve(filePath) : ''
      }
    });

    if (!force && this.lastLintHash.get(scopeKey) === fingerprint) {
      stubs.cleanup();
      return;
    }

    this._cancelInFlight(scopeKey);
    const runId = ++this._runSeq;

    const absTarget = path.resolve(filePath);
    const dirty = this._createDirtyTempFile(filePath, unsavedText);
    const absTemp = dirty.absTemp;
    const effectiveFiles = absTemp
      ? files.map(f => (sameFilePath(f, absTarget) ? dirty.tempFile : f))
      : files;
    if (absTemp && !effectiveFiles.some(f => sameFilePath(f, dirty.tempFile))) {
      effectiveFiles.push(dirty.tempFile);
    }
    const includeArgs = absTemp ? ['-I', path.dirname(absTarget)] : [];
    const slangFiles = stubs.stubFile ? [...effectiveFiles, stubs.stubFile] : effectiveFiles;
    const args = [
      ...slangStdArgs(effectiveFiles, standards),
      '--timescale', '1ns/1ps',
      '--error-limit', '50',
      ...includeArgs,
      ...extraCompileArgs,
      ...slangFiles
    ];
    const cleanupAll = () => {
      dirty.cleanup();
      stubs.cleanup();
    };

    this.onStart(`Compiling ${path.basename(filePath)} with slang…`);
    if (this.logger) {
      if (stubs.stubbedModules.length > 0) {
        this.logger.info(`Generated Verilog blackbox stubs for VHDL entities: ${stubs.stubbedModules.join(', ')}`);
      }
      this.logger.cmd(slangPath, args, projectRoot);
    }

    const absStubFile = stubs.stubFile ? path.resolve(stubs.stubFile) : '';
    const child = execFile(
      slangPath,
      args,
      { cwd: projectRoot, maxBuffer: 16 * 1024 * 1024, env: this._envForTool('slang') },
      (_err, stdout, stderr) => {
        try {
          const cur = this.activeRuns.get(scopeKey);
          if (!cur || cur.runId !== runId) return;
          this.activeRuns.delete(scopeKey);
          this.lastLintHash.set(scopeKey, fingerprint);

          const output = `${stderr || ''}\n${stdout || ''}`;
          const perFile = new Map();
          for (const f of files) perFile.set(path.resolve(f), []);
          perFile.set(absTarget, []);

          const lines = output.split(/\r?\n/);
          for (const line of lines) {
            const m = line.match(/^(.+?):(\d+):(\d+):\s*(error|warning|note):\s*(.+)$/i);
            if (!m) continue;
            const rawFile = m[1].trim();
            let absFile = path.isAbsolute(rawFile) ? rawFile : path.resolve(projectRoot, rawFile);
            if (absStubFile && sameFilePath(absFile, absStubFile)) continue;
            if (matchesTempFile(absFile, dirty)) {
              absFile = absTarget;
            } else {
              const existingKey = Array.from(perFile.keys()).find(k => sameFilePath(k, absFile));
              if (existingKey) absFile = existingKey;
            }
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
          cleanupAll();
          this.onEnd();
        }
      }
    );
    this.activeRuns.set(scopeKey, { runId, child, cleanup: cleanupAll });
  }

  _lintVhdl(filePath, { force = false, unsavedText = null } = {}) {
    const { bin: ghdlPath, isExplicitPath } = this._resolveTool('ghdl');
    if (isExplicitPath && !fs.existsSync(ghdlPath)) return;

    const absTarget = path.resolve(filePath);
    let files = [absTarget];
    let projectRoot = path.dirname(absTarget);
    try {
      const collected = collectProjectFiles(absTarget);
      if (collected && Array.isArray(collected.files) && collected.files.length > 0) {
        files = collected.files;
        projectRoot = collected.projectRoot || projectRoot;
      }
    } catch (_) {
      files = [absTarget];
    }

    const standards = this.getLanguageStandards(filePath);
    const extraCompileArgs = getCompileArgs('ghdl', this.getToolArgs());
    const scopeKey = `vhdl:${path.resolve(projectRoot)}`;
    const fingerprint = computeFilesHash({
      kind: 'lint-vhdl',
      topModule: scopeKey,
      files,
      inlineText: typeof unsavedText === 'string' ? unsavedText : '',
      extra: {
        standards,
        extraCompileArgs,
        bin: ghdlPath,
        dirtyFile: typeof unsavedText === 'string' ? absTarget : ''
      }
    });

    if (!force && this.lastLintHash.get(scopeKey) === fingerprint) {
      return;
    }

    this._cancelInFlight(scopeKey);
    const runId = ++this._runSeq;

    const dirty = this._createDirtyTempFile(filePath, unsavedText);
    const absTemp = dirty.absTemp;
    const effectiveFiles = absTemp
      ? files.map(f => (sameFilePath(f, absTarget) ? dirty.tempFile : f))
      : files;
    if (absTemp && !effectiveFiles.some(f => sameFilePath(f, dirty.tempFile))) {
      effectiveFiles.push(dirty.tempFile);
    }
    const args = ['-s', ghdlStdFlag(standards), '-fsynopsys', ...extraCompileArgs, ...effectiveFiles];

    this.onStart(`Compiling ${path.basename(filePath)} with ghdl…`);
    if (this.logger) this.logger.cmd(ghdlPath, args, projectRoot);

    const child = execFile(
      ghdlPath,
      args,
      { cwd: projectRoot, maxBuffer: 8 * 1024 * 1024, env: this._envForTool('ghdl') },
      (_err, stdout, stderr) => {
        try {
          const cur = this.activeRuns.get(scopeKey);
          if (!cur || cur.runId !== runId) return;
          this.activeRuns.delete(scopeKey);
          this.lastLintHash.set(scopeKey, fingerprint);

          const output = `${stderr || ''}\n${stdout || ''}`;
          const perFile = new Map();
          for (const f of files) perFile.set(path.resolve(f), []);
          perFile.set(absTarget, []);

          for (const line of output.split(/\r?\n/)) {
            const m = line.match(/^(.+?):(\d+):(\d+):\s*(error|warning)?\s*:?\s*(.+)$/i);
            if (!m) continue;
            const rawFile = m[1].trim();
            let absFileOf = path.isAbsolute(rawFile) ? rawFile : path.resolve(projectRoot, rawFile);
            if (matchesTempFile(absFileOf, dirty)) {
              absFileOf = absTarget;
            } else {
              const existingKey = Array.from(perFile.keys()).find(k => sameFilePath(k, absFileOf));
              if (existingKey) absFileOf = existingKey;
            }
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
          dirty.cleanup();
          this.onEnd();
        }
      }
    );
    this.activeRuns.set(scopeKey, { runId, child, cleanup: dirty.cleanup });
  }
}

module.exports = { HdlDiagnosticsManager, sameFilePath, matchesTempFile };
