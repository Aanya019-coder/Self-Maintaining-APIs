import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { readdirSync } from 'node:fs';
import { GoogleGenerativeAI } from '@google/generative-ai';
import { config } from '../config.js';
import type { BreakingChange, AffectedLocation, FilePatch } from '../types.js';

const MAX_RETRIES = 3;

/**
 * Generates minimal code fixes for breaking API changes using an LLM.
 * Each affected file gets a targeted prompt with the change context and
 * any co-located test files. Includes retry logic with self-healing on
 * malformed responses.
 */
export async function generateFixes(
  repoPath: string,
  changes: BreakingChange[],
  locations: AffectedLocation[]
): Promise<FilePatch[]> {
  if (locations.length === 0) return [];

  const genAI = new GoogleGenerativeAI(config.geminiApiKey);
  const model = genAI.getGenerativeModel({ model: 'gemini-2.5-flash' });

  // Group locations by file so we fix each file once
  const locationsByFile = new Map<string, AffectedLocation[]>();
  for (const loc of locations) {
    const existing = locationsByFile.get(loc.file) ?? [];
    existing.push(loc);
    locationsByFile.set(loc.file, existing);
  }

  const patches: FilePatch[] = [];

  for (const [filePath, fileLocs] of locationsByFile) {
    const fullPath = join(repoPath, filePath);
    const fileContent = readFileSync(fullPath, 'utf-8');
    const testFile = findTestFile(repoPath, filePath);
    const testContent = testFile ? readFileSync(join(repoPath, testFile), 'utf-8') : null;

    const patch = await generateSingleFix(model, {
      filePath,
      fileContent,
      testFilePath: testFile,
      testContent,
      locations: fileLocs,
      changes,
    });

    if (patch) {
      patches.push(patch);
      // If there's a test file and the LLM updated it, include that patch too
      if (patch.testPatch) {
        patches.push(patch.testPatch);
      }
    }
  }

  return patches;
}

interface FixContext {
  filePath: string;
  fileContent: string;
  testFilePath: string | null;
  testContent: string | null;
  locations: AffectedLocation[];
  changes: BreakingChange[];
}

interface FixResult extends FilePatch {
  testPatch?: FilePatch;
}

async function generateSingleFix(
  model: ReturnType<GoogleGenerativeAI['getGenerativeModel']>,
  ctx: FixContext
): Promise<FixResult | null> {
  const changesDesc = ctx.changes.map(c =>
    `- ${c.description}\n  Old: "${c.oldValue}" → New: "${c.newValue}"`
  ).join('\n');

  const locationsDesc = ctx.locations.map(loc =>
    `Line ${loc.startLine}-${loc.endLine}: ${loc.codeSnippet} (${loc.reason})`
  ).join('\n');

  const testSection = ctx.testContent
    ? `\n\nTEST FILE (${ctx.testFilePath}):\n<code>\n${ctx.testContent}\n</code>\n\nIf the test file references any of the changed fields, update it to match the fix.`
    : '';

  const prompt = `You are an expert software engineer. Make the MINIMAL change to fix the breaking API changes in this code file. Preserve all existing behavior — only change what is necessary to adapt to the new API.

BREAKING CHANGES:
${changesDesc}

AFFECTED LOCATIONS IN THIS FILE:
${locationsDesc}

SOURCE FILE (${ctx.filePath}):
<code>
${ctx.fileContent}
</code>${testSection}

RESPOND WITH ONLY a JSON object (no markdown fences) with these fields:
{
  "file": "${ctx.filePath}",
  "newContent": "the complete updated file content",
  "explanation": "one paragraph explaining what you changed and why"${ctx.testContent ? `,
  "testFile": "${ctx.testFilePath}",
  "testNewContent": "the complete updated test file content (or null if no test changes needed)"` : ''}
}

RULES:
- Change ONLY the lines that reference the deprecated/renamed fields
- Do NOT refactor unrelated code, add comments, or change formatting
- Do NOT add new imports unless the fix requires them
- Preserve all existing comments and docstrings
- The newContent must be the COMPLETE file, not a partial diff`;

  let lastError = '';

  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    const retryContext = attempt > 1
      ? `\n\nPREVIOUS ATTEMPT FAILED: ${lastError}\nPlease fix the issue and try again.`
      : '';

    try {
      const result = await model.generateContent(prompt + retryContext);
      const text = result.response.text().trim();
      const jsonText = text.replace(/^```(?:json)?\n?/, '').replace(/\n?```$/, '');
      const parsed = JSON.parse(jsonText) as {
        file: string;
        newContent: string;
        explanation: string;
        testFile?: string;
        testNewContent?: string;
      };

      if (!parsed.newContent || !parsed.explanation) {
        lastError = 'Response missing required fields (newContent, explanation)';
        continue;
      }

      // Generate a simple unified diff for display
      const diff = generateSimpleDiff(ctx.fileContent, parsed.newContent, ctx.filePath);

      const fixResult: FixResult = {
        file: ctx.filePath,
        diff,
        newContent: parsed.newContent,
        explanation: parsed.explanation,
      };

      if (parsed.testNewContent && ctx.testFilePath) {
        fixResult.testPatch = {
          file: ctx.testFilePath,
          diff: generateSimpleDiff(ctx.testContent!, parsed.testNewContent, ctx.testFilePath),
          newContent: parsed.testNewContent,
          explanation: `Test file updated to match API changes in ${ctx.filePath}`,
        };
      }

      return fixResult;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      console.error(`Fix generation attempt ${attempt}/${MAX_RETRIES} failed for ${ctx.filePath}: ${lastError}`);
    }
  }

  console.error(`All ${MAX_RETRIES} fix attempts failed for ${ctx.filePath}`);
  return null;
}

/**
 * Finds a co-located test file for a given source file.
 * Checks: same dir with .test/.spec suffix, __tests__ dir, tests/ dir.
 */
function findTestFile(repoPath: string, sourcePath: string): string | null {
  const dir = dirname(sourcePath);
  const base = sourcePath.replace(/\.(ts|js|tsx|jsx)$/, '');
  const ext = sourcePath.match(/\.(ts|js|tsx|jsx)$/)?.[0] ?? '.ts';

  const candidates = [
    `${base}.test${ext}`,
    `${base}.spec${ext}`,
    join(dirname(sourcePath), '__tests__', `${sourcePath.split('/').pop()!.replace(/\.\w+$/, '')}.test${ext}`),
  ];

  // Also check tests/ directory at repo root
  const fileName = sourcePath.split('/').pop()!.replace(/\.\w+$/, '');
  candidates.push(join('tests', `${fileName}.test${ext}`));

  for (const candidate of candidates) {
    try {
      readFileSync(join(repoPath, candidate), 'utf-8');
      return candidate;
    } catch {
      // File doesn't exist, try next candidate
    }
  }

  return null;
}

/**
 * Generates a minimal unified diff between old and new content for PR display.
 */
function generateSimpleDiff(oldContent: string, newContent: string, filePath: string): string {
  const oldLines = oldContent.split('\n');
  const newLines = newContent.split('\n');
  const diffLines: string[] = [`--- a/${filePath}`, `+++ b/${filePath}`];

  let i = 0, j = 0;

  while (i < oldLines.length || j < newLines.length) {
    if (i < oldLines.length && j < newLines.length && oldLines[i] === newLines[j]) {
      i++;
      j++;
      continue;
    }

    // Found a difference — output a hunk
    const contextStart = Math.max(0, i - 3);
    const hunkOldLines: string[] = [];
    const hunkNewLines: string[] = [];

    // Add context before
    for (let c = contextStart; c < i; c++) {
      hunkOldLines.push(` ${oldLines[c]}`);
      hunkNewLines.push(` ${oldLines[c]}`);
    }

    // Collect changed lines
    while (i < oldLines.length && j < newLines.length && oldLines[i] !== newLines[j]) {
      hunkOldLines.push(`-${oldLines[i]}`);
      hunkNewLines.push(`+${newLines[j]}`);
      i++;
      j++;
    }

    // Handle length differences
    while (i < oldLines.length && (j >= newLines.length || oldLines[i] !== newLines[j])) {
      hunkOldLines.push(`-${oldLines[i]}`);
      i++;
    }
    while (j < newLines.length && (i >= oldLines.length || oldLines[i] !== newLines[j])) {
      hunkNewLines.push(`+${newLines[j]}`);
      j++;
    }

    // Add context after
    const contextEnd = Math.min(oldLines.length, i + 3);
    for (let c = i; c < contextEnd; c++) {
      hunkOldLines.push(` ${oldLines[c]}`);
    }

    diffLines.push(`@@ -${contextStart + 1} +${contextStart + 1} @@`);
    diffLines.push(...hunkOldLines, ...hunkNewLines);
  }

  return diffLines.join('\n');
}
