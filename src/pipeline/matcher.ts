import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, extname } from 'node:path';
import { createQwenClient, type LlmClient } from './llm.js';
import { redactSecrets } from './redact.js';
import { isTestFile } from './test-files.js';
import type { BreakingChange, AffectedLocation } from '../types.js';

export interface MatchOptions {
  allowAi?: boolean;
  llmClient?: LlmClient;
}

const CODE_EXTENSIONS = new Set(['.ts', '.js', '.tsx', '.jsx', '.mjs', '.cjs', '.py', '.rb', '.go', '.java']);
const IGNORE_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', 'coverage', '__pycache__']);
const SECRET_PATTERNS = [/\.env/, /\.secret\./, /\.key$/, /credentials/i, /\.pem$/];

/**
 * Scans a repo for code locations affected by a breaking API change.
 * Phase 1: fast static grep for direct references.
 * Phase 2: LLM pass on candidates to catch indirect usages and filter false positives.
 */
export async function matchAffectedCode(
  repoPath: string,
  changes: BreakingChange[],
  options: MatchOptions = {}
): Promise<AffectedLocation[]> {
  if (changes.length === 0) return [];

  if (!options.allowAi) {
    throw new Error('AI consent required: pass --allow-ai (CLI) or grant per-repo AI consent (server) before sending code to the AI model.');
  }

  const searchTerms = buildSearchTerms(changes);
  const codeFiles = collectCodeFiles(repoPath).filter(
    (fullPath) => !isTestFile(relative(repoPath, fullPath))
  );
  const candidates = staticGrep(repoPath, codeFiles, searchTerms);

  if (candidates.length === 0) return [];

  return refineWithLlm(candidates, changes, options.llmClient ?? createQwenClient());
}

interface GrepCandidate {
  file: string;
  relativePath: string;
  content: string;
  matchedTerms: string[];
  matchedLines: { line: number; text: string }[];
}

function buildSearchTerms(changes: BreakingChange[]): string[] {
  const terms = new Set<string>();
  for (const change of changes) {
    terms.add(change.field);
    if (change.oldValue && change.oldValue !== 'existed' && change.oldValue !== 'active') {
      terms.add(change.oldValue);
    }
    // Extract endpoint path segments for grep (e.g., "charges" from "/v1/charges")
    const pathSegments = change.path.split('/').filter(s => s && s !== 'v1' && !s.startsWith('#'));
    pathSegments.forEach(s => terms.add(s));
  }
  return [...terms].filter(t => t.length > 2); // Skip very short terms that would false-positive
}

function collectCodeFiles(repoPath: string): string[] {
  const files: string[] = [];

  function walk(dir: string): void {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (IGNORE_DIRS.has(entry.name)) continue;
      const fullPath = join(dir, entry.name);

      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (CODE_EXTENSIONS.has(extname(entry.name))) {
        // Skip files that match secret patterns
        if (SECRET_PATTERNS.some(p => p.test(entry.name))) continue;
        // Skip files larger than 100KB (likely generated/vendored)
        if (statSync(fullPath).size > 100_000) continue;
        files.push(fullPath);
      }
    }
  }

  walk(repoPath);
  return files;
}

function staticGrep(repoPath: string, files: string[], terms: string[]): GrepCandidate[] {
  const candidates: GrepCandidate[] = [];

  for (const file of files) {
    const content = readFileSync(file, 'utf-8');
    const matchedTerms: string[] = [];
    const matchedLines: { line: number; text: string }[] = [];

    const lines = content.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      for (const term of terms) {
        if (line.includes(term)) {
          if (!matchedTerms.includes(term)) matchedTerms.push(term);
          matchedLines.push({ line: i + 1, text: line.trimEnd() });
          break; // One match per line is enough
        }
      }
    }

    if (matchedTerms.length > 0) {
      candidates.push({
        file,
        relativePath: relative(repoPath, file),
        content,
        matchedTerms,
        matchedLines,
      });
    }
  }

  return candidates;
}

async function refineWithLlm(
  candidates: GrepCandidate[],
  changes: BreakingChange[],
  llm: LlmClient
): Promise<AffectedLocation[]> {
  const changesDescription = changes.map(c =>
    `- ${c.description} (${c.type}: "${c.oldValue}" → "${c.newValue}")`
  ).join('\n');

  const filesContext = redactSecrets(
    candidates.map(c => {
      const relevantLines = c.matchedLines.map(m =>
        `  Line ${m.line}: ${m.text}`
      ).join('\n');
      return `File: ${c.relativePath}\nMatched terms: ${c.matchedTerms.join(', ')}\nRelevant lines:\n${relevantLines}`;
    }).join('\n\n---\n\n')
  );

  const prompt = `You are an expert code analyst. Given the following API breaking changes and candidate code files, determine which code locations are ACTUALLY affected and need to be updated.

BREAKING CHANGES:
${changesDescription}

CANDIDATE FILES:
${filesContext}

For each truly affected location, respond with a JSON array. Each element must have:
- "file": the relative file path
- "startLine": first affected line number
- "endLine": last affected line number  
- "codeSnippet": the exact affected code (copy from the lines above)
- "confidence": "high" if it directly uses the changed field/API, "medium" if it references it indirectly, "low" if uncertain
- "reason": one sentence explaining why this code is affected

RULES:
- Only include locations that genuinely use the affected API fields/endpoints
- Exclude test assertion strings, comments, documentation, and log messages that merely mention the field name
- Include indirect usages: destructured objects, aliased variables, wrapper functions that pass through the field
- If a candidate file is NOT actually affected (e.g., "source" appears in an unrelated context), exclude it

Respond with ONLY a valid JSON array, no markdown, no explanation.`;

  const text = (await llm.generateText(prompt)).trim();

  // Strip markdown code fences if the model wraps the response
  const jsonText = text.replace(/^```(?:json)?\n?/, '').replace(/\n?```$/, '');

  try {
    const locations = JSON.parse(jsonText) as AffectedLocation[];
    return locations.filter(loc =>
      loc.file && loc.startLine > 0 && loc.confidence && !isTestFile(loc.file)
    );
  } catch {
    console.error('Failed to parse LLM response as JSON. Raw output:', text.slice(0, 500));
    // Fallback: convert static grep results to locations without LLM refinement
    return candidates
      .filter(c => !isTestFile(c.relativePath))
      .flatMap(c =>
        c.matchedLines.map(m => ({
          file: c.relativePath,
          startLine: m.line,
          endLine: m.line,
          codeSnippet: m.text,
          confidence: 'medium' as const,
          reason: `Contains reference to: ${c.matchedTerms.join(', ')}`,
        }))
      );
  }
}
