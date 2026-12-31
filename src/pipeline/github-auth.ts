import { createSign } from 'node:crypto';
import { Octokit } from '@octokit/rest';
import { config } from '../config.js';

export const LEAST_PRIVILEGE_PERMISSIONS = Object.freeze({
  contents: 'write',
  pull_requests: 'write',
  metadata: 'read',
} as const);

function base64UrlEncode(input: Buffer | string): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

/**
 * Creates a short-lived RS256 JWT for authenticating as the GitHub App.
 */
export function createAppJwt(
  appId: string = config.githubAppId,
  privateKey: string = config.githubAppPrivateKey,
  nowSeconds: number = Math.floor(Date.now() / 1000)
): string {
  const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = base64UrlEncode(
    JSON.stringify({
      iat: nowSeconds - 60,
      exp: nowSeconds + 9 * 60,
      iss: appId,
    })
  );

  const signingInput = `${header}.${payload}`;
  const signer = createSign('RSA-SHA256');
  signer.update(signingInput);
  signer.end();
  const signature = base64UrlEncode(signer.sign(privateKey));

  return `${signingInput}.${signature}`;
}

export interface GitHubAppClientDeps {
  createJwt?: () => string;
  createAppOctokit?: (jwt: string) => Octokit;
}

/**
 * Verifies that the GitHub App is installed on owner/repo and returns its installation ID.
 * Throws if the app is not installed on the target repository.
 */
export async function verifyGitHubAppInstallation(
  owner: string,
  repo: string,
  deps: GitHubAppClientDeps = {}
): Promise<number> {
  const jwt = (deps.createJwt ?? (() => createAppJwt()))();
  const appOctokit = (deps.createAppOctokit ?? ((token) => new Octokit({ auth: token })))(jwt);

  try {
    const { data } = await appOctokit.apps.getRepoInstallation({ owner, repo });
    return data.id;
  } catch (err: unknown) {
    const status = (err as { status?: number })?.status;
    if (status === 404) {
      throw new Error(`GitHub App is not installed on ${owner}/${repo}`);
    }
    throw err;
  }
}

/**
 * Exchanges the GitHub App JWT for a short-lived, repo-scoped, least-privilege
 * installation access token (contents: write, pull_requests: write, metadata: read).
 */
export async function getInstallationToken(
  owner: string,
  repo: string,
  deps: GitHubAppClientDeps = {}
): Promise<string> {
  const jwt = (deps.createJwt ?? (() => createAppJwt()))();
  const appOctokit = (deps.createAppOctokit ?? ((token) => new Octokit({ auth: token })))(jwt);

  const installationId = await verifyGitHubAppInstallation(owner, repo, {
    createJwt: () => jwt,
    createAppOctokit: () => appOctokit,
  });

  const { data } = await appOctokit.apps.createInstallationAccessToken({
    installation_id: installationId,
    repositories: [repo],
    permissions: {
      contents: LEAST_PRIVILEGE_PERMISSIONS.contents,
      pull_requests: LEAST_PRIVILEGE_PERMISSIONS.pull_requests,
      metadata: LEAST_PRIVILEGE_PERMISSIONS.metadata,
    },
  });

  return data.token;
}
