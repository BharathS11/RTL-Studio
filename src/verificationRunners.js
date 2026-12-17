'use strict';

const { execFile, execFileSync, spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

function getPythonVersionTuple(binPath) {
  try {
    const out = execFileSync(binPath, ['-c', 'import sys; print(f"{sys.version_info.major}.{sys.version_info.minor}")'], {
      encoding: 'utf8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim();
    const m = out.match(/^(\d+)\.(\d+)/);
    return m ? [parseInt(m[1], 10), parseInt(m[2], 10)] : null;
  } catch (_) {
    return null;
  }
}

function meetsPythonMinVersion(binPath, minMinor) {
  if (!minMinor || minMinor <= 0) return true;
  const ver = getPythonVersionTuple(binPath);
  return Boolean(ver && (ver[0] > 3 || (ver[0] === 3 && ver[1] >= minMinor)));
}

/**
 * Resolve Python interpreter: explicit setting -> workspace .venv/venv ->
 * modern Python install (when `minMinor` is requested, e.g. 10 for PEP 604 `bool | None`) -> python3/python.
 */
function resolvePythonBinary(configuredPath = '', workspaceRoot = '', { minMinor = 0 } = {}) {
  if (configuredPath && String(configuredPath).trim()) {
    const raw = String(configuredPath).trim();
    return raw.startsWith('~/') ? path.join(os.homedir(), raw.slice(2)) : raw;
  }
  const isWin = process.platform === 'win32';
  const relCandidates = isWin
    ? [path.join('.venv', 'Scripts', 'python.exe'), path.join('venv', 'Scripts', 'python.exe')]
    : [path.join('.venv', 'bin', 'python'), path.join('venv', 'bin', 'python')];
  if (workspaceRoot) {
    for (const rel of relCandidates) {
      const cand = path.join(workspaceRoot, rel);
      if (fs.existsSync(cand) && meetsPythonMinVersion(cand, minMinor)) return cand;
    }
  }
  if (minMinor > 0 && !isWin) {
    const home = os.homedir();
    const probePaths = [
      '/opt/homebrew/bin/python3',
      '/usr/local/bin/python3',
      '/Library/Frameworks/Python.framework/Versions/Current/bin/python3',
      path.join(home, 'miniconda3', 'bin', 'python3'),
      path.join(home, 'anaconda3', 'bin', 'python3'),
      '/opt/miniconda3/bin/python3',
      '/opt/anaconda3/bin/python3',
      path.join(home, '.pyenv', 'shims', 'python3'),
      'python3.13',
      'python3.12',
      'python3.11',
      'python3.10',
      'python3'
    ];
    for (const cand of probePaths) {
      if (path.isAbsolute(cand) && !fs.existsSync(cand)) continue;
      if (meetsPythonMinVersion(cand, minMinor)) return cand;
    }
  }
  return isWin ? 'python' : 'python3';
}

/**
 * Unlink a stale XML report file before launching a test run so crashes never show false passes.
 */
function clearStaleXml(xmlPath) {
  if (!xmlPath) return;
  try {
    if (fs.existsSync(xmlPath)) fs.unlinkSync(xmlPath);
  } catch (_) {}
}

/**
 * Kill a spawned test runner and all of its child simulator processes.
 */
function killProcessTree(child) {
  if (!child || !child.pid) return;
  if (process.platform === 'win32') {
    execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], () => {});
    return;
  }
  try {
    process.kill(-child.pid, 'SIGTERM');
  } catch (_) {
    try { child.kill('SIGTERM'); } catch (__) {}
  }
  setTimeout(() => {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch (_) {}
  }, 2000).unref();
}

// ---------------------------------------------------------------------------
// VUnit Discovery, Execution & Parsing
// ---------------------------------------------------------------------------

/**
 * Remap VUnit preprocessed file locations (`.../preprocessed/<lib>/<file>`) back to
 * the real workspace source file (`VUnit/vunit#678`).
 */
function remapVunitPreprocessedPath(fileName, workspaceFiles = []) {
  if (!fileName) return '';
  const norm = String(fileName).replace(/\\/g, '/');
  if (!norm.includes('/preprocessed/')) return fileName;
  const after = norm.split('/preprocessed/')[1] || '';
  const parts = after.split('/').filter(Boolean);
  const libAndName = parts.length >= 2 ? parts.slice(-2).join('/') : path.basename(norm);
  const baseName = path.basename(norm);
  const exact = workspaceFiles.find(f => f.replace(/\\/g, '/').endsWith('/' + libAndName));
  if (exact) return exact;
  return workspaceFiles.find(f => path.basename(f) === baseName) || fileName;
}

/**
 * Parse the JSON output of `python3 run.py --export-json <path>`.
 */
function parseVunitExportJson(jsonData, workspaceFiles = []) {
  const data = typeof jsonData === 'string' ? JSON.parse(jsonData) : jsonData;
  const files = Array.isArray(data.files) ? data.files : [];
  const allFilePaths = [...workspaceFiles, ...files.map(f => f.file_name).filter(Boolean)];
  const tests = (Array.isArray(data.tests) ? data.tests : []).map((t) => {
    const loc = t.location || {};
    const rawFile = loc.file_name || '';
    const parts = String(t.name || '').split('.');
    return {
      name: t.name,
      library: parts[0] || '',
      testbench: parts[1] || '',
      testCase: parts.slice(2).join('.') || parts[0] || '',
      file: remapVunitPreprocessedPath(rawFile, allFilePaths),
      offset: loc.offset || 0,
      length: loc.length || 0,
      attributes: t.attributes || {}
    };
  });
  return {
    exportFormatVersion: data.export_format_version || null,
    files,
    tests
  };
}

/**
 * Build CLI arguments for running VUnit tests.
 */
function buildVunitRunArgs({ runPyPath = 'run.py', outputPath = 'vunit_out', xunitXmlPath = '', testPatterns = [], threads = 0, extraArgs = [] } = {}) {
  const args = [runPyPath, '-o', outputPath, '--no-color'];
  if (xunitXmlPath) {
    args.push('--xunit-xml', xunitXmlPath, '--xunit-xml-format', 'jenkins');
  }
  if (threads > 0) args.push('-p', String(threads));
  args.push(...extraArgs, ...testPatterns);
  return args;
}

const VUNIT_RESULT_LINE_RE = /^(pass|fail)\s+\(P=\d+\s+S=\d+\s+F=\d+\s+T=\d+\)\s+(\S+)\s+\(([0-9.]+)\s+s\)/i;

/**
 * Parse a single VUnit streaming stdout line into a progress event or null.
 */
function parseVunitStdoutLine(line) {
  const m = String(line || '').trim().match(VUNIT_RESULT_LINE_RE);
  if (!m) return null;
  return {
    passed: m[1].toLowerCase() === 'pass',
    name: m[2],
    durationSec: parseFloat(m[3])
  };
}

/**
 * Parse `<out_dir>/test_output/test_name_to_path_mapping.txt` to map test names to output dirs.
 */
function parseVunitNameToPathMap(mappingText) {
  const map = new Map();
  for (const raw of String(mappingText || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const spaceIdx = line.indexOf(' ');
    if (spaceIdx <= 0) continue;
    const outPath = line.slice(0, spaceIdx).trim();
    const testName = line.slice(spaceIdx + 1).trim();
    if (testName && outPath) map.set(testName, outPath);
  }
  return map;
}

// ---------------------------------------------------------------------------
// cocotb Discovery & Execution
// ---------------------------------------------------------------------------

/**
 * Extract cocotb configuration metadata from a Makefile.
 */
function parseCocotbMakefile(text) {
  const src = String(text || '');
  const isCocotb = /cocotb-config\s+--makefiles|Makefile\.sim/i.test(src);
  if (!isCocotb) return null;
  const getVar = (name) => {
    const m = src.match(new RegExp(`^\\s*${name}\\s*[:?]?=\\s*(.+)$`, 'm'));
    return m ? m[1].trim() : '';
  };
  return {
    toplevel: getVar('COCOTB_TOPLEVEL') || getVar('TOPLEVEL'),
    module: getVar('COCOTB_TEST_MODULES') || getVar('MODULE'),
    sim: getVar('SIM') || 'icarus',
    toplevelLang: getVar('TOPLEVEL_LANG') || 'verilog',
    verilogSources: getVar('VERILOG_SOURCES'),
    vhdlSources: getVar('VHDL_SOURCES')
  };
}

/**
 * Scan a Python test module for `@cocotb.test` decorated `async def <name>(dut, ...)`.
 */
function discoverCocotbTestsInPython(pyText, filePath = '') {
  const lines = String(pyText || '').split(/\r?\n/);
  const tests = [];
  let sawDecorator = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (/^@cocotb\.test\b/.test(line)) {
      sawDecorator = true;
      continue;
    }
    if (sawDecorator) {
      const m = line.match(/^async\s+def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/);
      if (m) {
        tests.push({ name: m[1], file: filePath, line: i + 1 });
        sawDecorator = false;
      } else if (line && !line.startsWith('@') && !line.startsWith('#')) {
        sawDecorator = false;
      }
    }
  }
  return tests;
}

/**
 * Build Makefile CLI args for cocotb with simulator-specific wave flags
 * (`WAVES=1` alone does not enable tracing for Verilator or GHDL Makefile flows).
 */
function buildCocotbMakeArgs({ sim = 'verilator', generateWaveform = false, resultsXml = '', testFilter = '', extraArgs = [] } = {}) {
  const args = [`SIM=${sim}`];
  if (generateWaveform) {
    if (sim === 'verilator') {
      args.push('EXTRA_ARGS=--trace-fst --trace-structs');
    } else if (sim === 'ghdl') {
      args.push('SIM_ARGS=--wave=sim_build/wave.fst');
    } else {
      args.push('WAVES=1');
    }
  }
  if (resultsXml) args.push(`COCOTB_RESULTS_FILE=${resultsXml}`);
  if (testFilter) args.push(`COCOTB_TEST_FILTER=${testFilter}`);
  args.push(...extraArgs);
  return args;
}

// ---------------------------------------------------------------------------
// Zero-Dependency JUnit / xUnit XML Parser (VUnit + cocotb 1.x & 2.x)
// ---------------------------------------------------------------------------

function parseXmlAttrs(attrStr) {
  const attrs = {};
  const re = /([A-Za-z0-9_:-]+)\s*=\s*"([^"]*)"/g;
  let m;
  while ((m = re.exec(attrStr || '')) !== null) {
    attrs[m[1]] = m[2]
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&amp;/g, '&');
  }
  return attrs;
}

function parseJunitXml(xmlText) {
  const src = String(xmlText || '');
  const cases = [];
  const caseRe = /<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/gi;
  let m;
  while ((m = caseRe.exec(src)) !== null) {
    const attrs = parseXmlAttrs(m[1]);
    const body = m[2] || '';
    const hasFailure = /<failure\b/i.test(body);
    const hasError = /<error\b/i.test(body);
    const hasSkipped = /<skipped\b/i.test(body);

    const status = hasFailure ? 'fail' : hasError ? 'error' : hasSkipped ? 'skipped' : 'pass';
    const failMatch = body.match(/<(?:failure|error)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:failure|error)>)/i);
    const failAttrs = failMatch ? parseXmlAttrs(failMatch[1]) : {};
    const message = failAttrs.message || (failMatch && failMatch[2] ? failMatch[2].trim() : '');

    // Parse cocotb 2.x <properties> entries alongside 1.x <testcase> attributes
    const props = {};
    const propRe = /<property\b([^>]*?)\/>/gi;
    let pm;
    while ((pm = propRe.exec(body)) !== null) {
      const pa = parseXmlAttrs(pm[1]);
      if (pa.name) props[pa.name] = pa.value;
    }

    const simTimeNs = props.sim_time_duration !== undefined
      ? parseFloat(props.sim_time_duration)
      : (attrs.sim_time_ns !== undefined ? parseFloat(attrs.sim_time_ns) : undefined);

    cases.push({
      classname: attrs.classname || '',
      name: attrs.name || '',
      timeSec: attrs.time !== undefined ? parseFloat(attrs.time) : 0,
      status,
      passed: status === 'pass',
      message,
      simTimeNs: Number.isFinite(simTimeNs) ? simTimeNs : undefined,
      file: props.file || attrs.file || '',
      line: props.line !== undefined ? parseInt(props.line, 10) : (attrs.lineno !== undefined ? parseInt(attrs.lineno, 10) : undefined),
      seed: props.random_seed || undefined
    });
  }

  return {
    total: cases.length,
    passed: cases.filter(c => c.status === 'pass').length,
    failed: cases.filter(c => c.status === 'fail' || c.status === 'error').length,
    skipped: cases.filter(c => c.status === 'skipped').length,
    cases
  };
}

function spawnManaged(cmd, args, options = {}) {
  const spawnOpts = {
    cwd: options.cwd || process.cwd(),
    env: options.env || process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: process.platform !== 'win32'
  };
  return spawn(cmd, args, spawnOpts);
}

module.exports = {
  resolvePythonBinary,
  clearStaleXml,
  killProcessTree,
  remapVunitPreprocessedPath,
  parseVunitExportJson,
  buildVunitRunArgs,
  parseVunitStdoutLine,
  parseVunitNameToPathMap,
  parseCocotbMakefile,
  discoverCocotbTestsInPython,
  buildCocotbMakeArgs,
  parseJunitXml,
  spawnManaged
};
