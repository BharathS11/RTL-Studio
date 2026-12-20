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
 * Read every toolchain location from the `rtlStudio.*` settings.
 * @returns {{ yosys: string, slang: string, ghdl: string, dot: string, binDir: string }}
 */
function readToolchainSettings() {
  const cfg = vscode.workspace.getConfiguration('rtlStudio');
  return toolPaths.resolveToolchain({
    'rtlStudio.yosysPath': cfg.get('yosysPath', ''),
    'rtlStudio.slangPath': cfg.get('slangPath', ''),
    'rtlStudio.ghdlPath': cfg.get('ghdlPath', ''),
    'rtlStudio.dotPath': cfg.get('dotPath', '')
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
    // OSS CAD Suite binaries only start with the suite's bin+lib on PATH; derive
    // the same environment the runners use, keyed off the binary's own directory.
    const env = toolPaths.buildToolEnv({ binDir: toolPaths.binDirOf(bin) });
    execFile(bin, ['-V'], { timeout: 5000, env }, (err) => {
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
    const env = toolPaths.buildToolEnv({ binDir: toolPaths.binDirOf(ghdlBin) });
    execFile(ghdlBin, ['--version'], { timeout: 5000, env }, (err) => {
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
    path.join(resolved, 'oss-cad-suite', 'bin', exeName),
    path.join(resolved, toolPaths.RTLSTUDIO_ROOT_NAME, 'oss-cad-suite', 'bin', exeName)
  ];
  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) {
      return c;
    }
  }
  return null;
}

/**
 * Save rtlStudio.yosysPath in VS Code global configuration.
 */
async function saveYosysPath(yosysPath) {
  const cfg = vscode.workspace.getConfiguration('rtlStudio');
  if (typeof cfg.update === 'function') {
    const target = (vscode.ConfigurationTarget && vscode.ConfigurationTarget.Global) || 1;
    await cfg.update('yosysPath', yosysPath, target);
  }
}

/**
 * Resolve all 4 toolchain binaries (`yosys`, `slang`, `ghdl`, `dot`) from the
 * detected or user-selected yosys/tools location and record each discovered
 * location in VS Code Global Settings (`rtlStudio.yosysPath`, `slangPath`,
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
  const cfg = vscode.workspace.getConfiguration('rtlStudio');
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
 * Run one of the standalone tool installers (scripts/install-ghdl.* or
 * scripts/install-dot.*) into the user's selected directory, with live progress
 * and Output channel logging, then record the discovered tool path in Global
 * Settings (`rtlStudio.ghdlPath` / `rtlStudio.dotPath`).
 *
 * The tools are pinned to a specific release inside each installer script, so a
 * release can be tested before it becomes the default users download. Override
 * the pinned version via the installer's `--ghdl-version` / `--graphviz-version`
 * argument when testing a candidate build.
 *
 * @param {object} context Extension context (for extensionUri / globalState).
 * @param {string} tool 'ghdl', 'dot', or 'verible'.
 * @param {object} opts { logger, onConfigured, installDir, toolVersion }.
 * @returns {Promise<string|null>} Installed tool binary path, or null on failure/cancel.
 */
async function runStandaloneToolInstaller(context, tool, { logger, onConfigured, installDir, toolVersion } = {}) {
  if (tool !== 'ghdl' && tool !== 'dot' && tool !== 'verible' && tool !== 'pipelinec' && tool !== 'xls') {
    vscode.window.showErrorMessage(`Unsupported tool for the standalone installer: ${tool}`);
    return null;
  }

  const extRoot = context && context.extensionUri ? context.extensionUri.fsPath : path.resolve(__dirname, '..');
  const isWin = process.platform === 'win32';
  const scriptName = isWin ? `install-${tool}.ps1` : `install-${tool}.sh`;
  const scriptPath = path.join(extRoot, 'scripts', scriptName);

  if (!fs.existsSync(scriptPath)) {
    vscode.window.showErrorMessage(`Installer script not found: ${scriptPath}`);
    return null;
  }

  let targetDir = installDir ? toolPaths.resolveRtlStudioInstallRoot(installDir) : (await promptInstallDirectory(tool));
  if (!targetDir) {
    if (logger) logger.warn(`${tool} installation cancelled before selecting directory.`);
    return null;
  }
  if (installDir) {
    const verified = await ensureWritableInstallRoot(targetDir, tool, logger);
    if (!verified) return null;
    targetDir = verified;
  }

  const args = isWin
    ? ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, '-InstallDir', targetDir]
    : [scriptPath, targetDir];
  if (toolVersion) {
    const flagName = tool === 'ghdl' ? 'ghdl' : tool === 'verible' ? 'verible' : tool === 'pipelinec' ? 'pipelinec' : tool === 'xls' ? 'xls' : 'graphviz';
    const psName = tool === 'ghdl' ? 'Ghdl' : tool === 'verible' ? 'Verible' : tool === 'pipelinec' ? 'Pipelinec' : tool === 'xls' ? 'Xls' : 'Graphviz';
    args.push(isWin ? `-${psName}Version` : `--${flagName}-version`, toolVersion);
  }

  const label = tool === 'ghdl'
    ? 'GHDL'
    : tool === 'verible'
      ? 'Verible'
      : tool === 'pipelinec'
        ? 'PipelineC / Pypeline'
        : tool === 'xls'
          ? 'Google XLS (DSLX)'
          : 'Graphviz (dot)';
  const envKey = tool === 'verible'
    ? 'RTL_STUDIO_VERIBLE_FORMAT_PATH='
    : `RTL_STUDIO_${tool.toUpperCase()}_PATH=`;

  if (logger) {
    logger.info(`Installing ${label} into ${targetDir}...`);
    logger.cmd(isWin ? 'powershell.exe' : 'bash', args, extRoot);
    logger.show(true);
  }

  try {
    const installedPath = await runInstallerWithProgress(
      `RTL Studio: Installing ${label} to ${targetDir}…`,
      { cmd: isWin ? 'powershell.exe' : 'bash', args, cwd: extRoot, logger, envKey, label }
    );

    if (tool === 'verible') {
      await updateVeriblePathSettings(installedPath, logger);
    } else {
      await updateToolPathSetting(tool, installedPath, logger);
    }
    if (onConfigured) await onConfigured(installedPath);
    vscode.window.showInformationMessage(`RTL Studio ${label} installed and configured: ${installedPath}`);
    return installedPath;
  } catch (err) {
    if (logger) logger.error(err.message);
    vscode.window.showErrorMessage(`RTL Studio ${label} installation failed: ${err.message}`);
    return null;
  }
}

/**
 * Check write permissions for `rawDir` (normalized into `<dir>/rtlstudio`).
 * If not writable, warns the user and lets them choose another folder or cancel.
 */
async function ensureWritableInstallRoot(rawDir, label, logger) {
  const rootDir = toolPaths.resolveRtlStudioInstallRoot(rawDir);
  const perm = toolPaths.checkDirectoryWritable(rootDir);
  if (perm.writable) return rootDir;
  const warnMsg = `RTL Studio does not have write permission to installation folder "${rootDir}" (checked "${perm.checkedDir}": ${perm.reason}). Choose a writable folder or fix directory permissions.`;
  if (logger) logger.warn(warnMsg);
  const choice = await vscode.window.showWarningMessage(
    warnMsg,
    { modal: false },
    'Choose Another Folder',
    'Cancel'
  );
  if (choice === 'Choose Another Folder') {
    return promptInstallDirectory(label);
  }
  return null;
}

/**
 * Ask the user to select the parent installation directory (defaulting to their
 * home directory). Normalizes the selection to `<chosen>/rtlstudio/` (without
 * double-nesting) and warns the user if write permission is missing.
 */
async function promptInstallDirectory(tool) {
  const defaultDir = os.homedir();
  if (typeof vscode.window.showOpenDialog !== 'function') {
    return toolPaths.resolveRtlStudioInstallRoot(defaultDir);
  }
  const label = tool === 'ghdl' ? 'GHDL' : tool === 'verible' ? 'Verible' : tool === 'pipelinec' ? 'PipelineC / Pypeline' : tool === 'xls' ? 'Google XLS (DSLX)' : tool === 'dot' ? 'Graphviz' : '';
  const subFolder = tool === 'pipelinec' ? 'PipelineC' : tool === 'dot' ? 'graphviz' : tool;
  while (true) {
    const picked = await vscode.window.showOpenDialog({
      defaultUri: vscode.Uri.file(defaultDir),
      canSelectFiles: false,
      canSelectFolders: true,
      canSelectMany: false,
      openLabel: label
        ? `Install ${label} Here`
        : 'Install Toolchain Here',
      title: label
        ? `Select installation folder for ${label} (installs into rtlstudio/${subFolder}/)`
        : 'Select installation folder for RTL Studio toolchain (installs all tools under rtlstudio/)'
    });
    if (!picked || !picked[0]) return null;
    const rootDir = toolPaths.resolveRtlStudioInstallRoot(picked[0].fsPath);
    const perm = toolPaths.checkDirectoryWritable(rootDir);
    if (perm.writable) return rootDir;
    const choice = await vscode.window.showWarningMessage(
      `RTL Studio does not have write permission to installation folder "${rootDir}" (checked "${perm.checkedDir}": ${perm.reason}). Please choose a writable folder.`,
      'Choose Another Folder',
      'Cancel'
    );
    if (choice !== 'Choose Another Folder') return null;
  }
}

/**
 * Low-level installer driver: spawn an installer script, stream its output to
 * the Output channel and progress notification, and resolve with the tool path
 * the script reports (or reject on failure / user cancellation).
 *
 * `envKey` is the `RTL_STUDIO_<TOOL>_PATH=` marker line the scripts emit.
 */
function spawnInstallerProcess({ cmd, args, cwd, logger, envKey, label, progress, token, onDiscovered }) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd });
    let stderrTail = '';
    let discoveredPath = null;
    const discoveredMap = {};

    const handleLines = (chunk, isErr) => {
      const text = chunk.toString();
      if (isErr) stderrTail = (stderrTail + text).slice(-600);

      for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        if (logger) logger.raw(line);
        const markerMatch = line.match(/^(RTL_STUDIO_[A-Z0-9_]+_PATH)=(.+)$/);
        if (markerMatch) {
          discoveredMap[markerMatch[1]] = markerMatch[2].trim();
          if (typeof onDiscovered === 'function') {
            onDiscovered(markerMatch[1], markerMatch[2].trim(), discoveredMap);
          }
        }
        if (envKey && line.startsWith(envKey)) {
          discoveredPath = line.slice(envKey.length).trim();
        } else if (progress && line.startsWith('[RTL Studio]')) {
          progress.report({ message: line.replace('[RTL Studio]', '').trim() });
        }
      }
    };

    child.stdout.on('data', (d) => handleLines(d, false));
    child.stderr.on('data', (d) => handleLines(d, true));

    if (token && typeof token.onCancellationRequested === 'function') {
      token.onCancellationRequested(() => {
        try {
          // On Windows the installer is a powershell.exe that spawns tar/code
          // children; kill the whole tree so nothing keeps running.
          if (process.platform === 'win32' && child.pid) {
            try {
              execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], () => {});
            } catch (_) {}
          }
          try { child.kill(); } catch (_) {}
        } catch (_) {}
        reject(new Error(`${label} installation cancelled by user.`));
      });
    }

    child.on('error', (err) => reject(err));
    child.on('close', (code) => {
      if (code === 0 && discoveredPath) {
        resolve(discoveredPath);
      } else if (code === 0) {
        reject(new Error(`${label} installer finished without reporting ${envKey ? envKey.slice(0, -1) : 'a tool path'}.`));
      } else {
        const detail = stderrTail.trim() ? ` (${stderrTail.trim().split(/\r?\n/).slice(-1)[0]})` : '';
        reject(new Error(`${label} installer exited with code ${code}${detail}. See Output → RTL Studio.`));
      }
    });
  });
}

/** Run an installer script inside a VS Code progress notification. */
async function runInstallerWithProgress(title, spawnOptions) {
  if (typeof vscode.window.withProgress === 'function') {
    return vscode.window.withProgress(
      {
        location: (vscode.ProgressLocation && vscode.ProgressLocation.Notification) || 15,
        title,
        cancellable: true
      },
      (progress, token) => spawnInstallerProcess({ ...spawnOptions, progress, token })
    );
  }
  return spawnInstallerProcess(spawnOptions);
}

/** Record a tool path in the matching `rtlStudio.<tool>Path` Global Setting. */
async function updateToolPathSetting(tool, toolPath, logger) {
  if (!toolPath) return;
  const cfg = vscode.workspace.getConfiguration('rtlStudio');
  const key = `${tool}Path`;
  const target = (vscode.ConfigurationTarget && vscode.ConfigurationTarget.Global) || 1;
  if (typeof cfg.update === 'function') {
    await cfg.update(key, toolPath, target);
  }
  if (logger) logger.info(`Recorded ${key}=${toolPath} in Global Settings.`);
}

/** Record Verible formatter and sibling linter paths in Global Settings. */
async function updateVeriblePathSettings(formatPath, logger) {
  if (!formatPath) return;
  const cfg = vscode.workspace.getConfiguration('rtlStudio');
  const target = (vscode.ConfigurationTarget && vscode.ConfigurationTarget.Global) || 1;
  if (typeof cfg.update === 'function') {
    await cfg.update('veribleFormatPath', formatPath, target);
  }
  if (logger) logger.info(`Recorded veribleFormatPath=${formatPath} in Global Settings.`);
  const lintExe = toolPaths.exeName('verible-verilog-lint');
  const siblingLint = path.join(path.dirname(formatPath), lintExe);
  if (fs.existsSync(siblingLint)) {
    if (typeof cfg.update === 'function') {
      await cfg.update('veribleLintPath', siblingLint, target);
    }
    if (logger) logger.info(`Recorded veribleLintPath=${siblingLint} in Global Settings.`);
  }
}

/** True when `bin` runs successfully with the tool's version flag. */
function isToolRunnable(bin, tool) {
  return new Promise((resolve) => {
    if (!bin || !fs.existsSync(bin)) { resolve(false); return; }
    const args = (tool === 'ghdl' || tool === 'verible' || tool === 'verible-verilog-format' || tool === 'verible-verilog-lint')
      ? ['--version']
      : ['-V'];
    execFile(bin, args, { timeout: 8000, env: toolPaths.buildToolEnv({ binDir: toolPaths.binDirOf(bin) }) }, (err) => {
      resolve(!err);
    });
  });
}

/**
 * Locate an already-installed, runnable binary for `tool` by probing the
 * configured setting, the yosys sibling directory, well-known install locations,
 * and PATH. Returns the absolute path, or '' when nothing was found.
 */
async function findInstalledTool(tool, yosysHint) {
  const cfg = vscode.workspace.getConfiguration('rtlStudio');
  const binTool = tool === 'verible' ? 'verible-verilog-format' : tool;
  const settingKey = tool === 'verible' ? 'veribleFormatPath' : `${tool}Path`;
  const configured = cfg.get(settingKey, '') || '';
  const exe = toolPaths.exeName(binTool);
  const seen = new Set();
  const candidates = [];
  const push = (value) => {
    if (value && !seen.has(value)) { seen.add(value); candidates.push(value); }
  };

  const fromSetting = toolPaths.resolveExecutableInPath(binTool, configured);
  if (fromSetting) push(fromSetting);
  if (yosysHint) {
    const sibling = toolPaths.binDirOf(toolPaths.resolveExecutableInPath('yosys', yosysHint));
    if (sibling) push(path.join(sibling, exe));
  }
  for (const dir of toolPaths.knownInstallDirs()) push(path.join(dir, exe));
  if (tool === 'verible') {
    push(path.join('/opt/homebrew/bin', exe));
    push(path.join('/usr/local/bin', exe));
  }

  for (const cand of candidates) {
    if (await isToolRunnable(cand, tool)) return cand;
  }
  const onPath = toolPaths.findOnPath(binTool);
  if (onPath && await isToolRunnable(onPath, tool)) return onPath;
  return '';
}

/**
 * Ask the user whether to reinstall an already-installed tool.
 * @returns {Promise<'reinstall'|'skip'|'abort'>}
 */
async function promptReinstallIfNeeded(tool, label, existingPath, logger) {
  const choice = await vscode.window.showWarningMessage(
    `${label} is already installed (${existingPath}). Reinstall it?`,
    {
      detail: 'Choose "Reinstall" to download and install it again, or "Skip" to keep the current installation.'
    },
    'Reinstall',
    'Skip'
  );
  if (!choice) return 'abort';
  return choice === 'Reinstall' ? 'reinstall' : 'skip';
}

/**
 * Orchestrated dependency installation: runs every installer script in turn —
 * OSS CAD Suite (yosys/slang), GHDL, then Graphviz — into one selected directory.
 *
 * Before each step the tool is checked for an existing runnable installation; if
 * one is found the user is asked whether to reinstall it or keep it. Steps the
 * user skips are left untouched. Each step reports its discovered path into the
 * matching `rtlStudio.*Path` Global Setting.
 */
async function runFullToolchainInstall(context, { logger, onConfigured } = {}) {
  const extRoot = context && context.extensionUri ? context.extensionUri.fsPath : path.resolve(__dirname, '..');
  const isWin = process.platform === 'win32';

  const targetDir = await promptInstallDirectory();
  if (!targetDir) {
    if (logger) logger.warn('Dependency installation cancelled before selecting directory.');
    return null;
  }

  const steps = [
    { tool: 'yosys', label: 'OSS CAD Suite', script: 'install-deps', envKey: 'RTL_STUDIO_YOSYS_PATH=' },
    { tool: 'ghdl', label: 'GHDL', script: 'install-ghdl', envKey: 'RTL_STUDIO_GHDL_PATH=' },
    { tool: 'dot', label: 'Graphviz', script: 'install-dot', envKey: 'RTL_STUDIO_DOT_PATH=' },
    { tool: 'verible', label: 'Verible', script: 'install-verible', envKey: 'RTL_STUDIO_VERIBLE_FORMAT_PATH=' }
  ];

  const results = {};
  for (const step of steps) {
    const scriptName = isWin ? `${step.script}.ps1` : `${step.script}.sh`;
    const scriptPath = path.join(extRoot, 'scripts', scriptName);
    if (!fs.existsSync(scriptPath)) {
      if (logger) logger.warn(`Installer script not found: ${scriptPath}`);
      continue;
    }

    // Check for an existing runnable installation and ask before overwriting it.
    const existing = await findInstalledTool(step.tool, results.yosys);
    let force = false;
    if (existing) {
      const action = await promptReinstallIfNeeded(step.tool, step.label, existing, logger);
      if (action === 'abort') {
        if (logger) logger.warn(`Dependency installation stopped by user at ${step.label}.`);
        return null;
      }
      if (action === 'skip') {
        if (logger) logger.info(`Skipping ${step.label} (already installed at ${existing}).`);
        results[step.tool] = existing;
        continue;
      }
      force = true;
    }

    const args = isWin
      ? ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, '-InstallDir', targetDir]
      : [scriptPath, targetDir];
    if (step.script === 'install-deps') {
      // Step 4 installs Verible with its own Reinstall/Skip check and progress bar.
      args.push(isWin ? '-SkipVerible' : '--skip-verible');
    }
    if (force) args.push(isWin ? '-Force' : '--force');

    const cmd = isWin ? 'powershell.exe' : 'bash';
    if (logger) {
      logger.info(`Installing ${step.label} into ${targetDir}...`);
      logger.cmd(cmd, args, extRoot);
      logger.show(true);
    }

    try {
      const discovered = await runInstallerWithProgress(
        `RTL Studio: Installing ${step.label} to ${targetDir}…`,
        { cmd, args, cwd: extRoot, logger, envKey: step.envKey, label: step.label }
      );
      results[step.tool] = discovered;
      if (step.tool === 'yosys') {
        // The suite also provides slang; record every tool it ships.
        await saveDetectedToolchainPaths(discovered, { logger, overwrite: true });
      } else if (step.tool === 'verible') {
        await updateVeriblePathSettings(discovered, logger);
      } else {
        await updateToolPathSetting(step.tool, discovered, logger);
      }
      if (onConfigured) await onConfigured(discovered);
      if (logger) logger.info(`${step.label} installed: ${discovered}`);
    } catch (err) {
      if (logger) logger.error(`${step.label} installation failed: ${err.message}`);
      vscode.window.showErrorMessage(`RTL Studio ${step.label} installation failed: ${err.message}`);
      return null;
    }
  }

  const summary = steps
    .filter(s => results[s.tool])
    .map(s => `${s.label}: ${results[s.tool]}`)
    .join('\n');
  vscode.window.showInformationMessage(`RTL Studio dependencies installed and configured:\n${summary}`);
  return results.yosys || '';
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

  let targetDir = installDir ? toolPaths.resolveRtlStudioInstallRoot(installDir) : (await promptInstallDirectory());
  if (!targetDir) {
    if (logger) logger.warn('Toolchain installation cancelled before selecting directory.');
    return null;
  }
  if (installDir) {
    const verified = await ensureWritableInstallRoot(targetDir, '', logger);
    if (!verified) return null;
    targetDir = verified;
  }

  const cmd = isWin ? 'powershell.exe' : 'bash';
  const args = isWin
    ? ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, '-InstallDir', targetDir]
    : [scriptPath, targetDir];

  if (logger) {
    logger.info(`Installing RTL Studio toolchain (OSS CAD Suite + Verible) into ${targetDir}...`);
    logger.cmd(cmd, args, extRoot);
    logger.show(true);
  }

  const discoveredExtra = {};
  try {
    const installedYosys = await runInstallerWithProgress(
      `RTL Studio: Installing toolchain to ${targetDir}…`,
      {
        cmd,
        args,
        cwd: extRoot,
        logger,
        envKey: 'RTL_STUDIO_YOSYS_PATH=',
        label: 'RTL Studio Toolchain',
        onDiscovered: (k, v) => { discoveredExtra[k] = v; }
      }
    );

    await saveDetectedToolchainPaths(installedYosys, { logger, overwrite: true });
    if (discoveredExtra.RTL_STUDIO_VERIBLE_FORMAT_PATH) {
      await updateVeriblePathSettings(discoveredExtra.RTL_STUDIO_VERIBLE_FORMAT_PATH, logger);
    }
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

  const defaultRoot = toolPaths.resolveRtlStudioInstallRoot(os.homedir());
  const message = detected
    ? `RTL Studio toolchain is configured (${detected}). Reinstall dependencies (yosys, slang, dot, ghdl, verible) into ${defaultRoot} or point to a different location?`
    : `RTL Studio requires OSS CAD Suite (yosys, slang, dot), GHDL, and Verible (SV formatting/style lint). Install dependencies now (default: ${defaultRoot}) or locate an existing installation?`;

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
    // Run the full dependency install: OSS CAD Suite, GHDL, Graphviz, then Verible.
    const yosysPath = await runFullToolchainInstall(context, { logger, onConfigured });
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
  resolveRtlStudioInstallRoot: toolPaths.resolveRtlStudioInstallRoot,
  checkDirectoryWritable: toolPaths.checkDirectoryWritable,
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
  runFullToolchainInstall,
  runStandaloneToolInstaller,
  promptLocateExisting,
  promptToolchainSetupIfNeeded
};
