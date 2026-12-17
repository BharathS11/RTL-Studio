'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');

const { WcpClient, buildWaveSignalCandidates, parseWaveSignalPath } = require('../src/wcpClient');
const {
  remapVunitPreprocessedPath,
  parseVunitExportJson,
  buildVunitRunArgs,
  parseVunitStdoutLine,
  parseVunitNameToPathMap,
  parseCocotbMakefile,
  discoverCocotbTestsInPython,
  buildCocotbMakeArgs,
  parseJunitXml
} = require('../src/verificationRunners');

test('WCP client completes greeting and command round-trip over loopback TCP', async () => {
  const received = [];
  const server = net.createServer((sock) => {
    let buf = '';
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let idx;
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        received.push(msg);
        if (msg.type === 'greeting') {
          sock.write(JSON.stringify({ type: 'greeting', version: '0', commands: ['add_variables'] }) + '\n');
        } else {
          sock.write(JSON.stringify({ type: 'response', command: 'ack' }) + '\n');
        }
      }
    });
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const client = new WcpClient({ port });
  try {
    await client.connect();
    await client.addVariables(['TOP.tb.dut.clk']);
    assert.equal(received[0].type, 'greeting');
    assert.deepEqual(received[1], { type: 'command', command: 'add_variables', names: ['TOP.tb.dut.clk'] });
  } finally {
    client.close();
    await new Promise(resolve => server.close(resolve));
  }

  const cands = buildWaveSignalCandidates({ signalName: 'valid', moduleName: 'u_dut', topModule: 'tb' });
  assert.ok(cands.includes('TOP.tb.u_dut.valid'));
  assert.ok(cands.includes('tb.u_dut.valid'));
  assert.deepEqual(parseWaveSignalPath('TOP.tb.u_dut.valid'), {
    scopePrefix: 'tb.u_dut',
    moduleHint: 'u_dut',
    signalName: 'valid'
  });
});

test('VUnit discovery, preprocessed path remapping, args, stdout, and path map', () => {
  const realFile = '/repo/tb/tb_fifo.vhd';
  const remapped = remapVunitPreprocessedPath('/repo/vunit_out/preprocessed/lib/tb_fifo.vhd', [realFile]);
  assert.equal(remapped, realFile);

  const parsed = parseVunitExportJson({
    export_format_version: { major: 1, minor: 0, patch: 0 },
    files: [{ library_name: 'lib', file_name: realFile }],
    tests: [{ name: 'lib.tb_fifo.test_overflow', location: { file_name: '/repo/vunit_out/preprocessed/lib/tb_fifo.vhd', offset: 10, length: 20 } }]
  }, [realFile]);
  assert.equal(parsed.tests[0].file, realFile);
  assert.equal(parsed.tests[0].library, 'lib');
  assert.equal(parsed.tests[0].testCase, 'test_overflow');

  const args = buildVunitRunArgs({ runPyPath: 'run.py', outputPath: 'out', xunitXmlPath: 'out/results.xml', threads: 4 });
  assert.ok(args.includes('--xunit-xml'));
  assert.ok(args.includes('jenkins'));
  assert.ok(args.includes('-p'));

  const ev = parseVunitStdoutLine('pass (P=1 S=0 F=0 T=2) lib.tb_fifo.test_overflow (1.23 s)');
  assert.deepEqual(ev, { passed: true, name: 'lib.tb_fifo.test_overflow', durationSec: 1.23 });

  const map = parseVunitNameToPathMap('/repo/out/test_output/abc123 lib.tb_fifo.test_overflow\n');
  assert.equal(map.get('lib.tb_fifo.test_overflow'), '/repo/out/test_output/abc123');
});

test('cocotb Makefile discovery, Python decorator scan, trace args, and 1.x/2.x JUnit XML', () => {
  const mk = parseCocotbMakefile([
    'SIM ?= verilator',
    'TOPLEVEL_LANG ?= verilog',
    'COCOTB_TOPLEVEL = my_dut',
    'COCOTB_TEST_MODULES = test_my_dut',
    'include $(shell cocotb-config --makefiles)/Makefile.sim'
  ].join('\n'));
  assert.equal(mk.toplevel, 'my_dut');
  assert.equal(mk.module, 'test_my_dut');
  assert.equal(mk.sim, 'verilator');

  const pyTests = discoverCocotbTestsInPython([
    '@cocotb.test()',
    'async def test_reset(dut):',
    '    pass',
    '@cocotb.test(timeout_time=100, timeout_unit="ns")',
    'async def test_stream(dut):',
    '    pass'
  ].join('\n'), 'test_my_dut.py');
  assert.equal(pyTests.length, 2);
  assert.equal(pyTests[0].name, 'test_reset');
  assert.equal(pyTests[1].line, 5);

  const vArgs = buildCocotbMakeArgs({ sim: 'verilator', generateWaveform: true, testFilter: 'test_reset' });
  assert.ok(vArgs.includes('EXTRA_ARGS=--trace-fst --trace-structs'));
  assert.ok(vArgs.includes('COCOTB_TEST_FILTER=test_reset'));

  const gArgs = buildCocotbMakeArgs({ sim: 'ghdl', generateWaveform: true });
  assert.ok(gArgs.includes('SIM_ARGS=--wave=sim_build/wave.fst'));

  const xml = `
    <testsuites>
      <testsuite name="test_my_dut" tests="2" failures="1" errors="0" skipped="0">
        <testcase classname="test_my_dut" name="test_reset" time="0.12">
          <properties>
            <property name="sim_time_duration" value="150.0"/>
            <property name="random_seed" value="42"/>
            <property name="file" value="test_my_dut.py"/>
            <property name="line" value="2"/>
          </properties>
        </testcase>
        <testcase classname="test_my_dut" name="test_legacy" time="0.05" sim_time_ns="20.0" file="legacy.py" lineno="8">
          <failure message="AssertionError">mismatch</failure>
        </testcase>
      </testsuite>
    </testsuites>
  `;
  const res = parseJunitXml(xml);
  assert.equal(res.total, 2);
  assert.equal(res.passed, 1);
  assert.equal(res.failed, 1);
  assert.equal(res.cases[0].simTimeNs, 150);
  assert.equal(res.cases[0].seed, '42');
  assert.equal(res.cases[1].simTimeNs, 20);
  assert.equal(res.cases[1].line, 8);
  assert.equal(res.cases[1].message, 'AssertionError');
});
