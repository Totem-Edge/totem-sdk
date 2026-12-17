'use strict';
const path = require('node:path');
const { spawnSync } = require('node:child_process');

function runProbe(filename) {
  if (process.env.JEST_WORKER_ID) return;
  const root = path.resolve(__dirname, '..', '..', '..', '..');
  const config = require('./probe.config.cjs');
  const jest = path.join(root, 'node_modules', 'jest', 'bin', 'jest.js');
  const run = spawnSync(process.execPath, [jest, '--config', JSON.stringify(config), '--runInBand', filename], {
    stdio: 'inherit',
    cwd: root,
  });
  process.exit(run.status === null ? 1 : run.status);
}

module.exports = { runProbe };
