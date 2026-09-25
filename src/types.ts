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
}

export interface PipelineResult {
  runId: number;
  changes: BreakingChange[];
  locations: AffectedLocation[];
  patches: FilePatch[];
  testsPassed: boolean;
  prUrl: string | null;
  error: string | null;
}

export interface VerificationResult {
  passed: boolean;
  output: string;
  patches: FilePatch[];
}
