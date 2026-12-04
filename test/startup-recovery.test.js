const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');

// Failed bootstrap can already own sockets/timers. Its CLI must actually exit.
test('CLI exits after failed startup even when runtime handles remain open', async () => {
  const exits = [];
  const script = path.join(__dirname, '../bin/cyberboss.js');
  vm.runInNewContext(fs.readFileSync(script, 'utf8'), {
    require: () => ({ main: async () => { throw new Error('database is locked'); } }),
    console: { error() {} },
    process: { exit: code => exits.push(code) },
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(exits, [1]);
});

test('required webpage failure rejects startup before background pollers start', async () => {
  const script = path.join(__dirname, '../src/core/app.js');
  const nativeRequire = createRequire(script);
  const pollers = [];
  const exports = {};
  const testModule = { exports };
  vm.runInNewContext(fs.readFileSync(script, 'utf8'), {
    require: id => {
      if (id === '../app/time-manager-server') return { runTimeManagerServer: () => { throw new Error('database is locked'); } };
      if (id === './runtime-log-maintenance') return { startRuntimeLogMaintenance: () => () => {} };
      if (id === '../app/system-checkin-poller') return { runSystemCheckinPoller: () => pollers.push('checkin') };
      if (id === '../app/time-manager-poller') return { runTimeManagerPoller: () => pollers.push('time-manager') };
      if (id === '../jobs/scheduler') return { startScheduler: () => pollers.push('scheduler') };
      return nativeRequire(id);
    },
    module: testModule, exports, __dirname: path.dirname(script),
    console: { log() {}, error() {} }, process,
  });
  const app = Object.create(testModule.exports.CyberbossApp.prototype);
  app.config = { startWithTimeManagerPoller: true, startWithCheckin: true };
  app.channelAdapter = {
    resolveAccount: () => ({ accountId: 'test' }),
    getKnownContextTokens: () => ({}), loadSyncBuffer: () => null,
    describe: () => ({ id: 'test' }),
  };
  app.runtimeAdapter = { initialize: async () => ({}), describe: () => ({ id: 'codex' }) };
  app.timelineIntegration = { describe: () => ({ id: 'test' }) };
  app.restoreBoundThreadSubscriptions = async () => {};
  await assert.rejects(app.start(), /database is locked/);
  assert.deepEqual(pollers, []);
});
