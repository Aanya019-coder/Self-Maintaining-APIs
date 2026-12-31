/**
 * Returns true if a relative repo path is a test file or test helper.
 * Such files must NEVER be modified as source patches in Phase 1 verification.
 */
export function isTestFile(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, '/');
  if (/(?:^|\/)(?:__tests__|tests?|spec|test-helpers?)\//i.test(normalized)) {
    return true;
  }
  if (/\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(normalized)) {
    return true;
  }
  if (/(?:^|\/)test_[^/]+\.py$/i.test(normalized) || /_test\.(?:py|go)$/i.test(normalized)) {
    return true;
  }
  if (/_spec\.rb$/i.test(normalized) || /Test\.java$/i.test(normalized)) {
    return true;
  }
  return false;
}
