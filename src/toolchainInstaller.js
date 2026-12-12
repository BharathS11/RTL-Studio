'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, spawn } = require('child_process');
const vscode = require('vscode');

const toolPaths = require('./toolPaths');

/**
 * Platform-aware default yosys path in the current user's home directory:
 *  - Linux:   /home/<username>/oss-cad-suite/bin/yosys
 *  - macOS:   /Users/<username>/oss-cad-suite/bin/yosys
 *  - Windows: C:\Users\<username>\oss-cad-suite\bin\yosys.exe
 */
function getDefaultYosysPath() {
  return toolPaths.getDefaultToolPath('yosys');
}

/**
 * Normalize a configured rtlSchematic.yosysPath value: expand a leading `~` and
 * replace an empty value with the current user's home default.
 */
function resolveEffectiveYosysPath(configuredPath) {
  const raw = toolPaths.expandHome(configuredPath);
  return raw || getDefaultYosysPath();
}

/**
 * Read every toolchain location from the `rtlSchematic.*` settings.
 * @returns {{ yosys: string, slang: string, ghdl: string, dot: string, binDir: string }}
 */
function readToolchainSettings() {
  const cfg = vscode.workspace.getConfiguration('rtlSchematic');
  return toolPaths.resolveToolchain({
    'rtlSchematic.yosysPath': cfg.get('yosysPath', ''),
    'rtlSchematic.slangPath': cfg.get('slangPath', ''),
    'rtlSchematic.ghdlPath': cfg.get('ghdlPath', ''),
    'rtlSchematic.dotPath': cfg.get('dotPath', '')
  });
}

/** Resolved toolchain paths derived from the user settings. */
function getToolchainPaths() {
  const toolchain = readToolchainSettings();
  return { ...toolchain, yosys: resolveEffectiveYosysPath(toolchain.yosys) };
}

/**
 * Check whether a yosys binary (either an explicit path or 'yosys' on PATH) is runnable.
 */
function checkYosysAvailable(yosysPath) {
  return new Promise((resolve) => {
    const bin = (yosysPath || '').trim();
    if (!bin) {
      resolve(false);
      return;
    }
    const isExplicit = path.isAbsolute(bin) || bin.includes(path.sep) || bin.includes('/');
    if (isExplicit && !fs.existsSync(bin)) {
      resolve(false);
      return;
    }
    execFile(bin, ['-V'], { timeout: 5000 }, (err) => {
      resolve(!err);
    });
  });
}

/**
 * Check whether GHDL (prerequisite for VHDL linting and VHDL schematics) is available
 * alongside yosys or on PATH.
 */
function checkGhdlAvailable(yosysPath, ghdlPath) {
  return new Promise((resolve) => {
    const ghdlBin = ghdlPath && ghdlPath.trim()
      ? toolPaths.expandHome(ghdlPath)
      : toolPaths.resolveToolPath('ghdl', '', yosysPath);
    execFile(ghdlBin, ['--version'], { timeout: 5000 }, (err) => {
      resolve(!err);
    });
  });
}

/**
 * Search configured path, user home directory, PATH, and standard locations for an existing OSS CAD Suite install.
 */
async function autoDetectExistingYosys(configuredPath) {
  const candidates = toolPaths.toolCandidates('yosys', configuredPath, '');

  const seen = new Set();
  for (const cand of candidates) {
    if (!cand || seen.has(cand)) continue;
    seen.add(cand);
    if (await checkYosysAvailable(cand)) {
      return cand;
    }
  }
  return null;
}

/**
 * Given a user-selected file or folder (e.g. oss-cad-suite/, oss-cad-suite/bin/, or .../yosys),
 * resolve the yosys executable path if present.
 */
function resolveYosysFromUserSelection(selectedPath) {
  if (!selectedPath) return null;
  const exeName = process.platform === 'win32' ? 'yosys.exe' : 'yosys';
  const resolved = path.resolve(selectedPath);
  if (!fs.existsSync(resolved)) return null;

  const stat = fs.statSync(resolved);
  if (stat.isFile()) {
    return resolved;
  }

  const candidates = [
    path.join(resolved, 'bin', exeName),
    path.join(resolved, exeName),
    path.join(resolved, 'oss-cad-suite', 'bin', exeName)
  ];
  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) {
      return c;
    }
  }
  return null;
}

/**
 * Save rtlSchematic.yosysPath in VS Code global configuration.
 */
async function saveYosysPath(yosysPath) {
  const cfg = vscode.workspace.getConfiguration('rtlSchematic');
  if (typeof cfg.update === 'function') {
    const target = (vscode.ConfigurationTarget && vscode.ConfigurationTarget.Global) || 1;
    await cfg.update('yosysPath', yosysPath, target);
  }
}

/**
 * Resolve all 4 toolchain binaries (`yosys`, `slang`, `ghdl`, `dot`) from the
 * detected or user-selected yosys/tools location and record each discovered
 * location in VS Code Global Settings (`rtlSchematic.yosysPath`, `slangPath`,
 * `ghdlPath`, `dotPath`).
 *
 * When `overwrite` is false (auto-detect on startup), existing non-empty Global
 * settings are preserved and only unset tool paths are populated.
 * When `overwrite` is true (user ran Install or Locate Existing), all 4 tool
 * paths found in that installation are updated in Global Settings.
 *
 * @returns {Promise<{ updated: Record<string, string>, resolved: Record<string, string> }>}
 */
async function saveDetectedToolchainPaths(yosysPath, { logger, overwrite = false } = {}) {
  const cfg = vscode.workspace.getConfiguration('rtlSchematic');
  const canUpdate = typeof cfg.update === 'function';
  const target = (vscode.ConfigurationTarget && vscode.ConfigurationTarget.Global) || 1;
  const resolved = {};
  const updated = {};

  const effectiveYosys = toolPaths.resolveExecutableInPath('yosys', yosysPath);

  for (const tool of toolPaths.TOOLS) {
    const key = `${tool}Path`;
    const info = typeof cfg.inspect === 'function' ? cfg.inspect(key) : null;
    const existingGlobal = info && typeof info.globalValue === 'string' ? info.globalValue.trim() : '';

    // Respect an already-set global path during passive auto-detection.
    if (!overwrite && existingGlobal) {
      resolved[key] = existingGlobal;
      continue;
    }

    let candidate = tool === 'yosys'
      ? effectiveYosys
      : toolPaths.resolveToolPath(tool, overwrite ? '' : existingGlobal, effectiveYosys);

    // If resolution fell back to a bare command name, resolve its concrete PATH location
    // so the Global Settings menu displays the actual path on disk.
    if (candidate && !toolPaths.isExplicitPath(candidate)) {
      const onPath = toolPaths.findOnPath(tool);
      if (onPath) candidate = onPath;
    }

    const existsOnDisk = candidate && toolPaths.isExplicitPath(candidate) && fs.existsSync(candidate);
    if (existsOnDisk) {
      resolved[key] = candidate;
      if (canUpdate && existingGlobal !== candidate) {
        await cfg.update(key, candidate, target);
        updated[key] = candidate;
      }
    }
  }

  if (logger && Object.keys(updated).length > 0) {
    const summary = Object.entries(updated).map(([k, v]) => `${k}=${v}`).join(', ');
    logger.info(`Recorded toolchain locations in Global Settings: ${summary}`);
  }
  return { updated, resolved };
}

/**
 * Ask the user to select the installation directory (defaulting to their home directory).
 */
async function promptInstallDirectory() {
  const defaultDir = os.homedir();
  if (typeof vscode.window.showOpenDialog !== 'function') {
    return defaultDir;
  }
  const picked = await vscode.window.showOpenDialog({
    defaultUri: vscode.Uri.file(defaultDir),
    canSelectFiles: false,
    canSelectFolders: true,
    canSelectMany: false,
    openLabel: 'Install OSS CAD Suite Here',
    title: 'Select directory to install OSS CAD Suite (creates oss-cad-suite/ inside)'
  });
  if (!picked || !picked[0]) return null;
  return picked[0].fsPath;
}

/**
 * Run scripts/install-deps.sh (macOS/Linux) or scripts/install-deps.ps1 (Windows)
 * into the user's selected directory (defaulting to their home directory),
 * with live progress and Output channel logging, then configure rtlSchematic.yosysPath.
 */
async function runAutomatedInstaller(context, { logger, onConfigured, installDir } = {}) {
  const extRoot = context && context.extensionUri ? context.extensionUri.fsPath : path.resolve(__dirname, '..');
  const isWin = process.platform === 'win32';
  const scriptPath = path.join(extRoot, 'scripts', isWin ? 'install-deps.ps1' : 'install-deps.sh');

  if (!fs.existsSync(scriptPath)) {
    vscode.window.showErrorMessage(`Installer script not found: ${scriptPath}`);
    return null;
  }

  const targetDir = installDir || (await promptInstallDirectory());
  if (!targetDir) {
    if (logger) logger.warn('OSS CAD Suite installation cancelled before selecting directory.');
    return null;
  }

  const cmd = isWin ? 'powershell' : 'bash';
  const args = isWin
    ? ['-ExecutionPolicy', 'Bypass', '-File', scriptPath, '-InstallDir', targetDir]
    : [scriptPath, targetDir];

  if (logger) {
    logger.info(`Installing OSS CAD Suite into ${targetDir}...`);
    logger.cmd(cmd, args, extRoot);
    logger.show(true);
  }

  const runInstall = (progress, token) => new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd: extRoot });
    let stderrTail = '';
    let discoveredYosys = null;

    const handleLines = (chunk, isErr) => {
      const text = chunk.toString();
      if (isErr) stderrTail = (stderrTail + text).slice(-600);

      for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        if (logger) logger.raw(line);
        if (line.startsWith('RTL_STUDIO_YOSYS_PATH=')) {
          discoveredYosys = line.slice('RTL_STUDIO_YOSYS_PATH='.length).trim();
        } else if (progress && line.startsWith('[RTL Studio]')) {
          progress.report({ message: line.replace('[RTL Studio]', '').trim() });
        }
      }
    };

    child.stdout.on('data', (d) => handleLines(d, false));
    child.stderr.on('data', (d) => handleLines(d, true));

    if (token && typeof token.onCancellationRequested === 'function') {
      token.onCancellationRequested(() => {
        try { child.kill(); } catch (_) {}
        reject(new Error('Dependency installation cancelled by user.'));
      });
    }

    child.on('error', (err) => reject(err));
    child.on('close', (code) => {
      if (code === 0 && discoveredYosys) {
        resolve(discoveredYosys);
      } else if (code === 0) {
        const fallbackBin = path.join(targetDir, 'oss-cad-suite', 'bin', isWin ? 'yosys.exe' : 'yosys');
        if (fs.existsSync(fallbackBin)) {
          resolve(fallbackBin);
        } else {
          reject(new Error('Installer finished but did not report RTL_STUDIO_YOSYS_PATH.'));
        }
      } else {
        const detail = stderrTail.trim() ? ` (${stderrTail.trim().split(/\r?\n/).slice(-1)[0]})` : '';
        reject(new Error(`Installer exited with code ${code}${detail}. See Output → RTL Studio.`));
      }
    });
  });

  try {
    const installedYosys = typeof vscode.window.withProgress === 'function'
      ? await vscode.window.withProgress(
          {
            location: (vscode.ProgressLocation && vscode.ProgressLocation.Notification) || 15,
            title: `RTL Studio: Installing OSS CAD Suite to ${targetDir}…`,
            cancellable: true
          },
          runInstall
        )
      : await runInstall(null, null);

    await saveDetectedToolchainPaths(installedYosys, { logger, overwrite: true });
    if (logger) logger.info(`Configured toolchain from ${installedYosys}`);
    if (onConfigured) await onConfigured(installedYosys);
    vscode.window.showInformationMessage(`RTL Studio dependencies installed and configured: ${installedYosys}`);
    return installedYosys;
  } catch (err) {
    if (logger) logger.error(err.message);
    vscode.window.showErrorMessage(`RTL Studio dependency installation failed: ${err.message}`);
    return null;
  }
}

/**
 * Prompt the user to locate an existing yosys / oss-cad-suite installation.
 */
async function promptLocateExisting({ logger, onConfigured } = {}) {
  const picked = await vscode.window.showOpenDialog({
    defaultUri: vscode.Uri.file(os.homedir()),
    canSelectFiles: true,
    canSelectFolders: true,
    canSelectMany: false,
    openLabel: 'Select yosys binary or oss-cad-suite folder'
  });
  if (!picked || !picked[0]) return null;

  const resolved = resolveYosysFromUserSelection(picked[0].fsPath);
  if (!resolved || !(await checkYosysAvailable(resolved))) {
    vscode.window.showErrorMessage(
      `Could not find a runnable yosys binary in "${picked[0].fsPath}". Select the oss-cad-suite folder or bin/yosys executable.`
    );
    return null;
  }

  await saveDetectedToolchainPaths(resolved, { logger, overwrite: true });
  if (logger) logger.info(`Configured existing toolchain from ${resolved}`);
  if (onConfigured) await onConfigured(resolved);
  vscode.window.showInformationMessage(`RTL Studio toolchain configured: ${resolved}`);
  return resolved;
}

/**
 * On startup (or via rtlStudio.setupToolchain), check whether OSS CAD Suite is already installed.
 * If missing, ask the user whether to install dependencies into their chosen folder (defaulting to home)
 * or point to an existing installation.
 */
async function promptToolchainSetupIfNeeded(context, { getYosysPath, logger, onConfigured, forcePrompt = false } = {}) {
  const current = getYosysPath ? getYosysPath() : getDefaultYosysPath();
  const detected = await autoDetectExistingYosys(current);

  if (detected && !forcePrompt) {
    const { updated } = await saveDetectedToolchainPaths(detected, { logger, overwrite: false });
    if (detected !== current || Object.keys(updated).length > 0) {
      if (logger) logger.info(`Auto-detected existing OSS CAD Suite at ${detected}`);
      if (onConfigured) await onConfigured(detected);
    }
    return { status: 'already_configured', yosysPath: detected, updated };
  }

  const dismissed = context && context.globalState && context.globalState.get('rtlStudio.toolchainPromptDismissed');
  if (!forcePrompt && dismissed) {
    return { status: 'dismissed' };
  }

  const message = detected
    ? `RTL Studio toolchain is configured (${detected}). Reinstall OSS CAD Suite (yosys, slang, dot, ghdl) or point to a different location?`
    : `RTL Studio requires OSS CAD Suite (yosys, slang, dot, and ghdl for VHDL linting/schematics). Install dependencies now (default: ${os.homedir()}/oss-cad-suite) or locate an existing installation?`;

  const choice = await vscode.window.showInformationMessage(
    message,
    'Install Dependencies',
    'Locate Existing...',
    'Later'
  );

  if (choice === 'Install Dependencies') {
    if (context && context.globalState) {
      await context.globalState.update('rtlStudio.toolchainPromptDismissed', false);
    }
    const yosysPath = await runAutomatedInstaller(context, { logger, onConfigured });
    return { status: yosysPath ? 'installed' : 'failed', yosysPath };
  }

  if (choice === 'Locate Existing...') {
    if (context && context.globalState) {
      await context.globalState.update('rtlStudio.toolchainPromptDismissed', false);
    }
    const yosysPath = await promptLocateExisting({ logger, onConfigured });
    return { status: yosysPath ? 'located' : 'cancelled', yosysPath };
  }

  if (choice === 'Later' && context && context.globalState) {
    await context.globalState.update('rtlStudio.toolchainPromptDismissed', true);
  }
  return { status: 'dismissed' };
}

module.exports = {
  getDefaultYosysPath,
  resolveEffectiveYosysPath,
  readToolchainSettings,
  getToolchainPaths,
  checkYosysAvailable,
  checkGhdlAvailable,
  autoDetectExistingYosys,
  resolveYosysFromUserSelection,
  saveDetectedToolchainPaths,
  promptInstallDirectory,
  runAutomatedInstaller,
  promptLocateExisting,
  promptToolchainSetupIfNeeded
};
