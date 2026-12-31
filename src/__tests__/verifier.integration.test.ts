import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { verifyPatches } from '../pipeline/verifier.js';

function getDockerUnavailableReason(): string | false {
  try {
    const pathEnv = [
      process.env.PATH,
      '/Applications/OrbStack.app/Contents/MacOS/xbin',
      '/opt/homebrew/bin',
      '/usr/local/bin',
      '/usr/bin',
      '/bin',
    ]
      .filter(Boolean)
      .join(':');
    execFileSync('docker', ['info', '--format', '{{.ServerVersion}}'], {
      timeout: 5000,
      stdio: 'ignore',
      env: { ...process.env, PATH: pathEnv },
    });
    return false;
  } catch {
    return 'Docker is unavailable or daemon is not running';
  }
}

const dockerSkip = getDockerUnavailableReason();

describe('verifier integration (real Docker container)', { skip: dockerSkip }, () => {
  const demoRepoPath = resolve('demo-repo');

  it('installs dependencies from lockfile and runs demo-repo tests inside a real isolated container', async () => {
    const result = await verifyPatches(demoRepoPath, []);
    assert.equal(result.passed, true, `Expected tests to pass in container, got:\n${result.output}`);
    assert.match(result.output, /pass/i);
  });

  it('fails inside a real container when a patch breaks demo-repo tests', async () => {
    const result = await verifyPatches(demoRepoPath, [
      {
        file: 'src/webhooks.js',
        explanation: 'Broken code to verify real container test gate',
        newContent: 'throw new Error("Deliberate break in container");',
        diff: '',
      },
    ]);
    assert.equal(result.passed, false);
    assert.match(result.output, /Tests failed|Deliberate break in container/);
  });
});
