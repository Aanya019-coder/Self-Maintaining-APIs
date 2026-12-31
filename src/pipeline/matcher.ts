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

function toCamelCase(snake: string): string {
  return snake.replace(/_([a-z0-9])/g, (_, ch: string) => ch.toUpperCase());
}

export function buildSearchTerms(changes: BreakingChange[]): string[] {
  const terms = new Set<string>();
  const addTerm = (raw: string) => {
    if (!raw || raw.length <= 2) return;
    terms.add(raw);
    const camel = toCamelCase(raw);
    if (camel.length > 2) terms.add(camel);
  };

  for (const change of changes) {
    addTerm(change.field);
    // Also extract leaf name for nested dot-paths like "filters.countries" or "country_options.at.igic"
    if (change.field.includes('.')) {
      const leaf = change.field.split('.').pop() ?? '';
      addTerm(leaf);
    }
    if (change.oldValue && change.oldValue !== 'existed' && change.oldValue !== 'active') {
      addTerm(change.oldValue);
      if (change.oldValue.includes('.')) {
        const leaf = change.oldValue.split('.').pop() ?? '';
        addTerm(leaf);
      }
    }
    // Extract endpoint path segments for grep (e.g., "charges" from "/v1/charges")
    const pathSegments = change.path
      .split('/')
      .filter(s => s && s !== 'v1' && !s.startsWith('#') && !s.startsWith('{'));
    pathSegments.forEach(s => addTerm(s));
  }
  return [...terms].filter(t => t.length > 2); // Skip very short terms that would false-positive
}

export function collectCodeFiles(repoPath: string): string[] {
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

export function staticGrep(repoPath: string, files: string[], terms: string[]): GrepCandidate[] {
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
- "confidence": "high" if it directly uses the changed field/API, "medium" if it references it indirectly, "low" if uncertain
- "reason": one sentence explaining why this code is affected

RULES:
- Only include locations that genuinely use the affected API fields/endpoints
- Exclude test assertion strings, comments, documentation, and log messages that merely mention the field name
- Include indirect usages: destructured objects, aliased variables, wrapper functions that pass through the field
- If a candidate file is NOT actually affected (e.g., "source" appears in an unrelated context), exclude it

Respond with ONLY a valid JSON array, no markdown, no explanation.`;

  const text = (await llm.generateText(prompt)).trim();
  console.log('[matcher] Raw LLM response:\n' + text);

  const parsed = parseMatcherJsonResponse(text);
  if (parsed !== null) {
    // Populate codeSnippet deterministically from the source file lines
    const byFile = new Map(candidates.map((c) => [c.relativePath, c.content.split('\n')]));
    return parsed.map((loc) => {
      if (loc.codeSnippet) return loc;
      const lines = byFile.get(loc.file) ?? [];
      const snippet = lines.slice(Math.max(0, loc.startLine - 1), loc.endLine || loc.startLine).join('\n');
      return { ...loc, codeSnippet: snippet };
    });
  }

  console.error('[matcher] Failed to parse LLM response as JSON; falling back to static grep.');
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

/**
 * Safely extracts and parses a JSON array of AffectedLocation from an LLM response,
 * handling markdown code fences and surrounding prose.
 */
export function parseMatcherJsonResponse(raw: string): AffectedLocation[] | null {
  const trimmed = raw.trim();

  // Try extracting content inside a markdown code fence first
  const fenceMatch = trimmed.match(/```(?:json)?\s*\n?([\s\S]*?)\n?```/i);
  const candidate = fenceMatch ? fenceMatch[1].trim() : trimmed;

  const tryParseArray = (input: string): AffectedLocation[] | null => {
    try {
      const parsed: unknown = JSON.parse(input);
      if (!Array.isArray(parsed)) return null;
      return parsed.filter(
        (loc): loc is AffectedLocation =>
          Boolean(loc) &&
          typeof loc === 'object' &&
          typeof (loc as AffectedLocation).file === 'string' &&
          typeof (loc as AffectedLocation).startLine === 'number' &&
          (loc as AffectedLocation).startLine > 0 &&
          typeof (loc as AffectedLocation).confidence === 'string' &&
          !isTestFile((loc as AffectedLocation).file)
      );
    } catch {
      return null;
    }
  };

  const direct = tryParseArray(candidate);
  if (direct !== null) return direct;

  // Extract balanced [...] JSON array if prose precedes or follows it
  const start = candidate.indexOf('[');
  if (start === -1) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < candidate.length; i++) {
    const ch = candidate[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\' && inString) {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (!inString) {
      if (ch === '[') depth++;
      else if (ch === ']') {
        depth--;
        if (depth === 0) {
          return tryParseArray(candidate.slice(start, i + 1));
        }
      }
    }
  }

  return null;
}
