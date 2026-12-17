'use strict';

const fs = require('fs');
const path = require('path');
const { LspClient } = require('./lspClient');

/**
 * Generate `.slang/server.json` and `.slang/build.f` content from an RTL-Studio project
 * so `slang-server` picks up project libraries, include dirs, and top module automatically.
 */
function buildSlangServerConfig({ projectRoot, files = [], includeDirs = [], topModule = '', extraFlags = '' } = {}) {
  const relFiles = files.map((f) => {
    if (!projectRoot || !path.isAbsolute(f)) return f;
    const rel = path.relative(projectRoot, f);
    return rel && !rel.startsWith('..') ? rel.split(path.sep).join('/') : f;
  });
  const buildLines = [];
  for (const inc of includeDirs) {
    buildLines.push(`-I ${inc}`);
  }
  if (topModule) buildLines.push(`--top ${topModule}`);
  buildLines.push(...relFiles);

  const serverJson = {
    build: '.slang/build.f',
    flags: extraFlags || '--timescale 1ns/1ps'
  };
  return {
    serverJson,
    buildFilelist: buildLines.join('\n') + (buildLines.length ? '\n' : '')
  };
}

/**
 * Generate `vhdl_ls.toml` content for `vhdl_ls` (rust_hdl) from project libraries and standards.
 */
function buildVhdlLsToml({ standard = '2008', libraries = [], lint = {} } = {}) {
  const stdClean = String(standard).replace(/^--std=/, '');
  const stdVal = stdClean === '93' ? '1993' : (stdClean === '19' ? '2019' : '2008');
  const lines = [
    `standard = "${stdVal}"`,
    '',
    '[libraries]'
  ];
  for (const lib of libraries) {
    if (!lib || !lib.name || !Array.isArray(lib.files) || lib.files.length === 0) continue;
    const quoted = lib.files.map(f => `"${String(f).split(path.sep).join('/')}"`).join(', ');
    lines.push(`${lib.name}.files = [${quoted}]`);
    if (lib.isThirdParty) lines.push(`${lib.name}.is_third_party = true`);
  }
  if (lint && Object.keys(lint).length > 0) {
    lines.push('', '[lint]');
    for (const [k, v] of Object.entries(lint)) {
      lines.push(`${k} = ${typeof v === 'boolean' ? String(v) : `"${v}"`}`);
    }
  }
  return lines.join('\n') + '\n';
}

/**
 * Write generated LSP config files only when they do not already exist (never clobber user configs).
 */
function ensureLspConfigs({ projectRoot, svFiles = [], vhdlLibraries = [], vhdlStandard = '2008', topModule = '' } = {}) {
  const written = [];
  if (!projectRoot || !fs.existsSync(projectRoot)) return written;

  if (svFiles.length > 0) {
    const slangDir = path.join(projectRoot, '.slang');
    const serverPath = path.join(slangDir, 'server.json');
    const buildPath = path.join(slangDir, 'build.f');
    if (!fs.existsSync(serverPath)) {
      fs.mkdirSync(slangDir, { recursive: true });
      const { serverJson, buildFilelist } = buildSlangServerConfig({ projectRoot, files: svFiles, topModule });
      fs.writeFileSync(serverPath, JSON.stringify(serverJson, null, 2) + '\n', 'utf8');
      if (!fs.existsSync(buildPath)) {
        fs.writeFileSync(buildPath, buildFilelist, 'utf8');
      }
      written.push(serverPath);
    }
  }

  if (vhdlLibraries.some(l => l.files && l.files.length > 0)) {
    const tomlPath = path.join(projectRoot, 'vhdl_ls.toml');
    if (!fs.existsSync(tomlPath)) {
      fs.writeFileSync(tomlPath, buildVhdlLsToml({ standard: vhdlStandard, libraries: vhdlLibraries }), 'utf8');
      written.push(tomlPath);
    }
  }
  return written;
}

/**
 * Manages optional external HDL LSP clients (`slang-server` for SV/Verilog, `vhdl_ls` for VHDL).
 * Tracks diagnostic ownership per language so RTL-Studio's built-in `HdlDiagnosticsManager`
 * suppresses duplicate diagnostics only for languages actively served by a ready external LSP.
 */
class HdlLspManager {
  constructor(options = {}) {
    this.logger = options.logger || null;
    this.onDiagnostics = options.onDiagnostics || (() => {});
    this.onOwnershipChange = options.onOwnershipChange || (() => {});
    this.clients = new Map(); // 'sv' | 'vhdl' | 'dslx' -> LspClient
  }

  static getKeyForLanguage(languageId, fsPath = '') {
    if (languageId === 'vhdl' || /\.(vhd|vhdl|vho|vht)$/i.test(fsPath || '')) return 'vhdl';
    if (languageId === 'dslx' || /\.x$/i.test(fsPath || '')) return 'dslx';
    if (languageId === 'systemverilog' || languageId === 'verilog' || /\.(sv|svh|sva|svp|v|vh|vl)$/i.test(fsPath || '')) return 'sv';
    return null;
  }

  isLanguageServed(languageId) {
    const key = HdlLspManager.getKeyForLanguage(languageId);
    if (!key) return false;
    const client = this.clients.get(key);
    return Boolean(client && client.isReady());
  }

  getClientForLanguage(languageId, fsPath = '') {
    const key = HdlLspManager.getKeyForLanguage(languageId, fsPath);
    if (!key) return null;
    const client = this.clients.get(key);
    return client && client.isReady() ? client : null;
  }

  async startServer(key, { command, args = [], cwd, rootUri, env }) {
    if (this.clients.has(key)) {
      const prev = this.clients.get(key);
      if (prev.isReady()) return prev;
      await prev.stop();
    }
    const name = key === 'vhdl' ? 'vhdl_ls' : key === 'dslx' ? 'dslx_ls' : 'slang-server';
    const client = new LspClient({
      name,
      command,
      args,
      cwd,
      env,
      logger: this.logger,
      onDiagnostics: (uri, diags) => this.onDiagnostics(key, uri, diags),
      onStateChange: (state) => {
        this.onOwnershipChange(key, state === 'ready', name);
      }
    });
    this.clients.set(key, client);
    await client.start(rootUri);
    return client;
  }

  notifyOpen(doc) {
    if (!doc || !doc.uri || doc.uri.scheme !== 'file') return false;
    const client = this.getClientForLanguage(doc.languageId, doc.uri.fsPath);
    if (!client) return false;
    return client.didOpen(doc.uri.toString(), doc.languageId, doc.version || 1, doc.getText());
  }

  notifyChange(event) {
    const doc = event && event.document;
    if (!doc || !doc.uri || doc.uri.scheme !== 'file') return false;
    const client = this.getClientForLanguage(doc.languageId, doc.uri.fsPath);
    if (!client) return false;
    const uri = doc.uri.toString();
    const version = doc.version || 1;
    if (!client.isDocumentOpen(uri)) {
      return client.didOpen(uri, doc.languageId, version, doc.getText());
    }
    const incremental = Array.isArray(event.contentChanges)
      ? event.contentChanges
        .filter(c => c && c.range && c.range.start && c.range.end)
        .map(c => ({
          range: {
            start: { line: c.range.start.line, character: c.range.start.character },
            end: { line: c.range.end.line, character: c.range.end.character }
          },
          text: c.text
        }))
      : null;
    return client.didChange(uri, version, doc.getText(), incremental);
  }

  notifySave(doc) {
    if (!doc || !doc.uri || doc.uri.scheme !== 'file') return false;
    const client = this.getClientForLanguage(doc.languageId, doc.uri.fsPath);
    if (!client) return false;
    return client.didSave(doc.uri.toString(), doc.getText());
  }

  notifyClose(doc) {
    if (!doc || !doc.uri || doc.uri.scheme !== 'file') return false;
    const client = this.getClientForLanguage(doc.languageId, doc.uri.fsPath);
    if (!client) return false;
    return client.didClose(doc.uri.toString());
  }

  syncOpenDocuments(textDocuments = []) {
    let count = 0;
    for (const doc of textDocuments || []) {
      if (this.notifyOpen(doc)) count++;
    }
    return count;
  }

  async stopAll() {
    const stops = [];
    for (const client of this.clients.values()) {
      stops.push(client.stop());
    }
    await Promise.allSettled(stops);
    this.clients.clear();
  }
}

module.exports = {
  buildSlangServerConfig,
  buildVhdlLsToml,
  ensureLspConfigs,
  HdlLspManager
};
