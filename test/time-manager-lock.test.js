const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { TimeManagerService } = require('../src/services/time-manager-service');

test('Time Manager survives another process holding a brief database write lock', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cyberboss-lock-test-'));
  const file = path.join(dir, 'time-manager.sqlite');
  const config = { timeManagerDbFile: file, timeZone: 'America/New_York' };
  const first = new TimeManagerService({ config });
  first.store.db.close();
  const child = spawn(process.execPath, ['-e', `
    const {DatabaseSync}=require('node:sqlite');
    const db=new DatabaseSync(process.argv[1]);
    db.exec('BEGIN IMMEDIATE');
    process.stdout.write('locked');
    setTimeout(()=>{db.exec('COMMIT');db.close();},400);
  `, file], { stdio: ['ignore', 'pipe', 'ignore'] });
  const exited = once(child, 'exit');
  t.after(() => { child.kill(); fs.rmSync(dir, { recursive: true, force: true }); });
  await once(child.stdout, 'data');
  const second = new TimeManagerService({ config });
  try {
    const task = second.createTask({ title: 'survived lock' });
    assert.equal(second.listTasks().tasks[0].id, task.id);
  } finally { second.store.db.close(); }
  const [code] = await exited;
  assert.equal(code, 0);
});
