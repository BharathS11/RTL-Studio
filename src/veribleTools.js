'use strict';

const { execFile, spawn } = require('child_process');
const path = require('path');

// Matches Verible lint lines (including Windows drive letters like C:\path\file.sv:10:5: ...)
//   FILE:LINE:COL: <message> [Style: <section>] [<rule-name>]
const VERIBLE_LINT_RE = /^(.+?):(\d+):(\d+):\s+(.*?)(?:\s+\[Style:\s+([^\]]+)\])?(?:\s+\[([a-z0-9-]+)\])?\s*$/;

/**
 * Parse stdout/stderr from `verible-verilog-lint` into structured diagnostic objects.
 * Converts 1-based LINE/COL to 0-based line/col for VS Code.
 */
function parseVeribleLintOutput(output, baseDir = '') {
  const diags = [];
  if (!output) return diags;
  for (const rawLine of String(output).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const m = line.match(VERIBLE_LINT_RE);
    if (!m) continue;
    const rawFile = m[1].trim();
    const file = path.isAbsolute(rawFile)
      ? path.resolve(rawFile)
      : (baseDir ? path.resolve(baseDir, rawFile) : rawFile);
    const lineIdx = Math.max(0, parseInt(m[2], 10) - 1);
    const colIdx = Math.max(0, parseInt(m[3], 10) - 1);
    const message = m[4].trim();
    const styleRef = m[5] ? m[5].trim() : '';
    const rule = m[6] ? m[6].trim() : '';
    const isSyntaxError = !rule && /syntax error/i.test(message);
    diags.push({
      file,
      line: lineIdx,
      col: colIdx,
      severity: isSyntaxError ? 'error' : 'warning',
      message,
      styleRef,
      rule
    });
  }
  return diags;
}

/**
 * Build CLI arguments for `verible-verilog-format` operating over stdin -> stdout.
 * Supports optional 1-based inclusive line range (`startLine`, `endLine`).
 */
function buildVeribleFormatArgs({ stdinName, startLine, endLine, columnLimit, indentationSpaces, wrapSpaces } = {}) {
  const args = ['--failsafe_success=false'];
  if (stdinName) args.push(`--stdin_name=${stdinName}`);
  if (Number.isInteger(startLine) && Number.isInteger(endLine) && startLine >= 1 && endLine >= startLine) {
    args.push(`--lines=${startLine}-${endLine}`);
  }
  if (Number.isInteger(columnLimit) && columnLimit > 0) args.push(`--column_limit=${columnLimit}`);
  if (Number.isInteger(indentationSpaces) && indentationSpaces > 0) args.push(`--indentation_spaces=${indentationSpaces}`);
  if (Number.isInteger(wrapSpaces) && wrapSpaces > 0) args.push(`--wrap_spaces=${wrapSpaces}`);
  args.push('-');
  return args;
}

/**
 * Format SystemVerilog/Verilog source text using `verible-verilog-format` via stdin/stdout.
 */
function formatWithVerible(binary, sourceText, options = {}) {
  const args = buildVeribleFormatArgs(options);
  return new Promise((resolve, reject) => {
    const proc = spawn(binary, args, {
      cwd: options.cwd || undefined,
      env: options.env || process.env,
      stdio: ['pipe', 'pipe', 'pipe']
    });
    const outChunks = [];
    const errChunks = [];
    proc.stdout.on('data', c => outChunks.push(c));
    proc.stderr.on('data', c => errChunks.push(c));
    proc.on('error', reject);
    proc.on('close', (code) => {
      const stdout = Buffer.concat(outChunks).toString('utf8');
      const stderr = Buffer.concat(errChunks).toString('utf8').trim();
      if (code === 0) {
        resolve(stdout);
      } else {
        reject(new Error(stderr || `verible-verilog-format exited with code ${code}`));
      }
    });
    proc.stdin.write(sourceText, 'utf8');
    proc.stdin.end();
  });
}

/**
 * Build CLI arguments for `verible-verilog-lint`.
 */
function buildVeribleLintArgs({ files = [], rulesConfig, ruleset, autofix, waiverFiles = [] } = {}) {
  const args = ['--lint_fatal=false', '--parse_fatal=false'];
  if (ruleset) args.push(`--ruleset=${ruleset}`);
  if (rulesConfig) {
    args.push(`--rules_config=${rulesConfig}`);
  } else {
    args.push('--rules_config_search');
  }
  if (autofix) args.push(`--autofix=${autofix}`);
  if (Array.isArray(waiverFiles) && waiverFiles.length > 0) {
    args.push(`--waiver_files=${waiverFiles.join(',')}`);
  }
  args.push(...files);
  return args;
}

/**
 * Run `verible-verilog-lint` on one or more files and return parsed diagnostics.
 */
function lintWithVerible(binary, files, options = {}) {
  const args = buildVeribleLintArgs({ ...options, files });
  const cwd = options.cwd || (files[0] ? path.dirname(files[0]) : process.cwd());
  return new Promise((resolve, reject) => {
    execFile(
      binary,
      args,
      { cwd, env: options.env || process.env, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err && err.code === 'ENOENT') {
          return reject(err);
        }
        const combined = `${stderr || ''}\n${stdout || ''}`;
        resolve({
          diagnostics: parseVeribleLintOutput(combined, cwd),
          rawOutput: combined.trim()
        });
      }
    );
  });
}

/**
 * Parse unified diff output produced by `verible-verilog-lint --autofix=patch`
 * into non-destructive hunks: [{ file, oldStart, oldCount, newStart, newCount, lines }].
 */
function parseVeribleAutofixPatch(patchText) {
  const hunks = [];
  if (!patchText) return hunks;
  const lines = String(patchText).split(/\r?\n/);
  let currentFile = '';
  let currentHunk = null;

  for (const line of lines) {
    if (line.startsWith('--- ')) {
      currentFile = line.slice(4).trim().replace(/^a\//, '');
      continue;
    }
    if (line.startsWith('+++ ')) {
      const nextFile = line.slice(4).trim().replace(/^b\//, '');
      if (nextFile && nextFile !== '/dev/null') currentFile = nextFile;
      continue;
    }
    const hm = line.match(/^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/);
    if (hm) {
      currentHunk = {
        file: currentFile,
        oldStart: parseInt(hm[1], 10),
        oldCount: hm[2] !== undefined ? parseInt(hm[2], 10) : 1,
        newStart: parseInt(hm[3], 10),
        newCount: hm[4] !== undefined ? parseInt(hm[4], 10) : 1,
        removed: [],
        added: []
      };
      hunks.push(currentHunk);
      continue;
    }
    if (currentHunk) {
      if (line.startsWith('-') && !line.startsWith('---')) {
        currentHunk.removed.push(line.slice(1));
      } else if (line.startsWith('+') && !line.startsWith('+++')) {
        currentHunk.added.push(line.slice(1));
      }
    }
  }
  return hunks;
}

module.exports = {
  VERIBLE_LINT_RE,
  parseVeribleLintOutput,
  buildVeribleFormatArgs,
  formatWithVerible,
  buildVeribleLintArgs,
  lintWithVerible,
  parseVeribleAutofixPatch
};
