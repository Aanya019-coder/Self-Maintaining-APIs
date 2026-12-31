/**
 * Shared types for the PatchPilot pipeline.
 * Each interface maps to exactly one pipeline stage's output.
 */

export interface BreakingChange {
  type: 'field-removed' | 'field-renamed' | 'type-changed' | 'endpoint-removed' | 'parameter-changed';
  path: string;
  method: string;
  field: string;
  oldValue: string;
  newValue: string;
  description: string;
  changelogUrl?: string;
  specVersion?: string;
  needsManualReview?: boolean;
}

export interface StripeVersionInfo {
  usesStripe: boolean;
  sdkLanguage: 'node' | 'python' | 'go' | 'ruby' | 'java' | 'unknown';
  sdkVersion: string | null;
  pinnedApiVersion: string | null;
}

export interface AffectedLocation {
  file: string;
  startLine: number;
  endLine: number;
  codeSnippet: string;
  confidence: 'high' | 'medium' | 'low';
  reason: string;
}

export interface FilePatch {
  file: string;
  diff: string;
  newContent: string;
  explanation: string;
  isTest?: boolean;
}

export type VerificationStatus = 'verified' | 'unverified-draft' | 'failed';

export interface VersionConflict {
  detected: string;
  provided: string;
}

export type LineCoverageStatus =
  | 'executed by original tests (passed)'
  | 'executed by original tests (failed)'
  | 'executed only by AI-updated tests (passed)'
  | 'executed only by AI-updated tests (failed)'
  | 'not run'
  | 'not checked';

export interface ChangedLineStatus {
  file: string;
  line: number;
  kind: 'changed' | 'removed';
  text: string;
  status: LineCoverageStatus;
}

export interface PipelineResult {
  runId: number;
  changes: BreakingChange[];
  manualReviewChanges?: BreakingChange[];
  locations: AffectedLocation[];
  patches: FilePatch[];
  testsPassed: boolean;
  verificationStatus: VerificationStatus;
  isDraft: boolean;
  lineCoverage?: ChangedLineStatus[];
  stripeVersionInfo?: StripeVersionInfo;
  versionUnknown?: boolean;
  versionConflict?: VersionConflict | null;
  prUrl: string | null;
  error: string | null;
}

export interface VerificationResult {
  passed: boolean;
  status: VerificationStatus;
  originalTestsPassed: boolean;
  originalOutput: string;
  updatedTestsPassed: boolean | null;
  updatedOutput: string | null;
  output: string;
  patches: FilePatch[];
  sourcePatches: FilePatch[];
  testPatches: FilePatch[];
  lineCoverage?: ChangedLineStatus[];
}
