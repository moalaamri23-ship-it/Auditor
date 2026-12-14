// Run: npm test  (Node 23+ strips the TypeScript types)
import assert from 'node:assert/strict';
import { isShellOrigin, SHELL_ORIGIN } from '../src/services/storage/shellOrigin.ts';

// Production: only the deployed Shell.
assert.equal(isShellOrigin(SHELL_ORIGIN, false), true);
assert.equal(isShellOrigin('http://localhost:5173', false), false);
assert.equal(isShellOrigin('http://localhost', false), false);
assert.equal(isShellOrigin('http://127.0.0.1:8787', false), false);

// Dev: the deployed Shell or a local one.
assert.equal(isShellOrigin(SHELL_ORIGIN, true), true);
assert.equal(isShellOrigin('http://localhost:5173', true), true);
assert.equal(isShellOrigin('http://127.0.0.1:8787', true), true);

// Never: look-alikes, https localhost, other hosts.
for (const dev of [false, true]) {
  assert.equal(isShellOrigin('https://relshell.moalaamri23.workers.dev.evil.com', dev), false);
  assert.equal(isShellOrigin('http://relshell.moalaamri23.workers.dev', dev), false);
  assert.equal(isShellOrigin('http://localhost.evil.com', dev), false);
  assert.equal(isShellOrigin('https://localhost:5173', dev), false);
  assert.equal(isShellOrigin('null', dev), false);
}
console.log('shell origin tests passed');
