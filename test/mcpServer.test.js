'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');

const { McpRouter, McpHttpServer, isPathInsideRoots } = require('../src/mcpServer');
const { parseVcdMetadata, parseFstMetadata } = require('../src/waveformMetadata');

function httpPost(url, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const data = JSON.stringify(body);
    const req = http.request({
      hostname: u.hostname,
      port: u.port,
      path: u.pathname,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(data, 'utf8'),
        ...headers
      }
    }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

test('McpRouter supports dual-era 2025-11-25 and 2026-07-28 handshakes and tool calls', async () => {
  const router = new McpRouter({
    workspaceRoots: ['/tmp'],
    handlers: {
      rtl_list_projects: async () => ({ projects: [{ id: 'demo', name: 'demo', fileCount: 3 }] })
    }
  });

  const init = await router.handleMessage({
    jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' }
  });
  assert.equal(init.result.protocolVersion, '2025-11-25');

  const disc = await router.handleMessage({ jsonrpc: '2.0', id: 2, method: 'server/discover' });
  assert.ok(disc.result.protocolVersions.includes('2026-07-28'));

  const list = await router.handleMessage({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
  assert.equal(list.result.tools.length, 11);
  assert.ok(list.result.tools.every(t => t.annotations.readOnlyHint === true));

  const callV2 = await router.handleMessage({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: {
      name: 'rtl_list_projects',
      arguments: {},
      _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' }
    }
  });
  assert.equal(callV2.result.resultType, 'complete');
  assert.equal(callV2.result.isError, false);
  assert.equal(callV2.result.structuredContent.projects[0].name, 'demo');

  const unknown = await router.handleMessage({
    jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'does_not_exist' }
  });
  assert.equal(unknown.error.code, -32602);
});

test('McpHttpServer enforces Bearer auth, Origin/Host checks, and 2026-07-28 header consistency', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rtl-mcp-'));
  const router = new McpRouter({
    workspaceRoots: [tmp],
    handlers: { rtl_list_projects: async () => ({ projects: [] }) }
  });
  const srv = new McpHttpServer({ router, port: 0, requireAuth: true, token: 'secret-token-123', workspaceRoot: tmp });
  try {
    const info = await srv.start();
    assert.ok(info.url.startsWith('http://127.0.0.1:'));

    const unauth = await httpPost(info.url, { jsonrpc: '2.0', id: 1, method: 'ping' });
    assert.equal(unauth.status, 401);

    const badOrigin = await httpPost(info.url, { jsonrpc: '2.0', id: 1, method: 'ping' }, {
      Authorization: 'Bearer secret-token-123',
      Origin: 'https://evil.example.com'
    });
    assert.equal(badOrigin.status, 403);

    const mismatch = await httpPost(info.url, { jsonrpc: '2.0', id: 1, method: 'ping' }, {
      Authorization: 'Bearer secret-token-123',
      'MCP-Protocol-Version': '2026-07-28',
      'Mcp-Method': 'tools/list'
    });
    assert.equal(mismatch.status, 400);
    assert.equal(JSON.parse(mismatch.body).error.code, -32020);

    const ok = await httpPost(info.url, { jsonrpc: '2.0', id: 1, method: 'ping' }, {
      Authorization: 'Bearer secret-token-123'
    });
    assert.equal(ok.status, 200);

    const notif = await httpPost(info.url, { jsonrpc: '2.0', method: 'notifications/initialized' }, {
      Authorization: 'Bearer secret-token-123'
    });
    assert.equal(notif.status, 202);
  } finally {
    await srv.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('waveformMetadata parses VCD and synthetic GZip FST metadata and blocks path traversal', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rtl-wave-'));
  try {
    const vcdPath = path.join(tmp, 'sim.vcd');
    fs.writeFileSync(vcdPath, [
      '$date Today $end',
      '$version Verilator $end',
      '$timescale 1ns $end',
      '$scope module top $end',
      '$var wire 1 ! clk $end',
      '$var reg 8 " data [7:0] $end',
      '$upscope $end',
      '$enddefinitions $end',
      '#0',
      '0!',
      'b00000000 "',
      '#250',
      '1!'
    ].join('\n'), 'utf8');

    const vcdMeta = parseVcdMetadata(vcdPath);
    assert.equal(vcdMeta.format, 'vcd');
    assert.equal(vcdMeta.timescale, '1ns');
    assert.equal(vcdMeta.timeRange.end, '250');
    assert.equal(vcdMeta.totalSignals, 2);
    assert.equal(vcdMeta.scopes[0].path, 'top');

    // Build minimal synthetic FST file with FST_BL_HDR (0) + FST_BL_HIER gzip (4)
    const hdrBody = Buffer.alloc(321);
    hdrBody.writeBigUInt64BE(0n, 0);      // start_time
    hdrBody.writeBigUInt64BE(500n, 8);    // end_time
    hdrBody.writeBigUInt64BE(1n, 32);     // num_scopes
    hdrBody.writeBigUInt64BE(1n, 40);     // num_vars
    hdrBody.writeInt8(-9, 64);            // 1ns
    hdrBody.write('RTLStudioTest', 65, 'utf8');

    const hdrBlock = Buffer.alloc(9 + hdrBody.length);
    hdrBlock[0] = 0;
    hdrBlock.writeBigUInt64BE(BigInt(hdrBody.length + 8), 1);
    hdrBody.copy(hdrBlock, 9);

    const hierRaw = Buffer.concat([
      Buffer.from([254, 0]), Buffer.from('tb\0'), Buffer.from('\0'),
      Buffer.from([1, 1]), Buffer.from('clk\0'), Buffer.from([1, 1]),
      Buffer.from([255])
    ]);
    const hierGz = zlib.gzipSync(hierRaw);
    const hierBlock = Buffer.alloc(9 + hierGz.length);
    hierBlock[0] = 4; // FST_BL_HIER
    hierBlock.writeBigUInt64BE(BigInt(hierGz.length + 8), 1);
    hierGz.copy(hierBlock, 9);

    const fstPath = path.join(tmp, 'sim.fst');
    fs.writeFileSync(fstPath, Buffer.concat([hdrBlock, hierBlock]));

    const fstMeta = parseFstMetadata(fstPath);
    assert.equal(fstMeta.format, 'fst');
    assert.equal(fstMeta.timescale, '1ns');
    assert.equal(fstMeta.timeRange.end, '500');
    assert.equal(fstMeta.writer, 'RTLStudioTest');
    assert.equal(fstMeta.scopes[0].path, 'tb');
    assert.equal(fstMeta.scopes[0].signals[0].name, 'clk');

    assert.equal(isPathInsideRoots(vcdPath, [tmp]), true);
    assert.equal(isPathInsideRoots('/etc/passwd', [tmp]), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
