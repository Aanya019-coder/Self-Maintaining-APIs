import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createVerify, generateKeyPairSync } from 'node:crypto';
import type { Octokit } from '@octokit/rest';
import {
  createAppJwt,
  getInstallationToken,
  LEAST_PRIVILEGE_PERMISSIONS,
  verifyGitHubAppInstallation,
} from '../pipeline/github-auth.js';

describe('GitHub App least-privilege auth', () => {
  it('signs a valid RS256 JWT for the GitHub App', () => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });

    const jwt = createAppJwt('12345', privateKey, 1_700_000_000);
    const parts = jwt.split('.');
    assert.equal(parts.length, 3);

    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf-8')) as {
      iss: string;
      iat: number;
      exp: number;
    };
    assert.equal(payload.iss, '12345');
    assert.equal(payload.iat, 1_700_000_000 - 60);
    assert.equal(payload.exp, 1_700_000_000 + 9 * 60);

    const verifier = createVerify('RSA-SHA256');
    verifier.update(`${parts[0]}.${parts[1]}`);
    verifier.end();
    assert.equal(verifier.verify(publicKey, parts[2], 'base64url'), true);
  });

  it('requests least-privilege installation token scoped to the target repo', async () => {
    let capturedParams: Record<string, unknown> | null = null;

    const fakeOctokit = {
      apps: {
        getRepoInstallation: async () => ({ data: { id: 4242 } }),
        createInstallationAccessToken: async (params: Record<string, unknown>) => {
          capturedParams = params;
          return { data: { token: 'ghs_scoped_token' } };
        },
      },
    } as unknown as Octokit;

    const token = await getInstallationToken('acme', 'billing', {
      createJwt: () => 'fake.jwt.token',
      createAppOctokit: () => fakeOctokit,
    });

    assert.equal(token, 'ghs_scoped_token');
    assert.deepEqual(capturedParams, {
      installation_id: 4242,
      repositories: ['billing'],
      permissions: {
        contents: LEAST_PRIVILEGE_PERMISSIONS.contents,
        pull_requests: LEAST_PRIVILEGE_PERMISSIONS.pull_requests,
        metadata: LEAST_PRIVILEGE_PERMISSIONS.metadata,
      },
    });
  });

  it('fails closed when GitHub App is not installed on repo (404)', async () => {
    const fakeOctokit = {
      apps: {
        getRepoInstallation: async () => {
          const err = new Error('Not Found') as Error & { status?: number };
          err.status = 404;
          throw err;
        },
      },
    } as unknown as Octokit;

    await assert.rejects(
      () =>
        verifyGitHubAppInstallation('acme', 'uninstalled', {
          createJwt: () => 'fake.jwt.token',
          createAppOctokit: () => fakeOctokit,
        }),
      /GitHub App is not installed on acme\/uninstalled/
    );
  });
});
