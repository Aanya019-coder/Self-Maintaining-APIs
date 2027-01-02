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

function toSnakeCase(camel: string): string {
  return camel.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
}

export function normalizeEndpointPath(path: string): string {
  return path.replace(/\{[^}]+\}/g, '{*}');
}

export interface ResolvedSdkCall {
  method: string;
  path: string;
  rawCall: string;
}

const KNOWN_SINGLE_RESOURCE_ACTIONS = new Set([
  'retrieve',
  'update',
  'del',
  'delete',
  'confirm',
  'capture',
  'cancel',
  'resume',
]);

const CUSTOM_COLLECTION_ACTIONS: Record<string, string> = {
  createPreview: 'create_preview',
  create_preview: 'create_preview',
};

/**
 * Resolves a Stripe SDK call expression (e.g. "stripe.checkout.sessions.create")
 * to its HTTP method and normalized OpenAPI path (e.g. POST /v1/checkout/sessions).
 */
export function resolveStripeSdkCall(
  lineOrCall: string,
  stripeClientVars: Set<string> = new Set(['stripe'])
): ResolvedSdkCall | null {
  if (stripeClientVars.size === 0) return null;
  const varGroup = [...stripeClientVars].map(escapeRegExp).join('|');
  const match = lineOrCall.match(
    new RegExp(`\\b(${varGroup})\\.([a-zA-Z0-9_]+(?:\\.[a-zA-Z0-9_]+)+)\\s*\\(`)
  );
  if (!match) return null;

  const clientName = match[1];
  const parts = match[2].split('.');
  if (parts.length < 2) return null;

  const action = parts[parts.length - 1];
  const resourceParts = parts.slice(0, -1).map(toSnakeCase);
  const basePath = `/v1/${resourceParts.join('/')}`;
  const rawCall = `${clientName}.${match[2]}`;

  if (action === 'create') {
    return { method: 'POST', path: basePath, rawCall };
  }
  if (action === 'list') {
    return { method: 'GET', path: basePath, rawCall };
  }
  if (action in CUSTOM_COLLECTION_ACTIONS) {
    return {
      method: 'POST',
      path: `${basePath}/${CUSTOM_COLLECTION_ACTIONS[action]}`,
      rawCall,
    };
  }
  if (action === 'retrieve') {
    return { method: 'GET', path: `${basePath}/{*}`, rawCall };
  }
  if (action === 'del' || action === 'delete') {
    return { method: 'DELETE', path: `${basePath}/{*}`, rawCall };
  }
  if (action === 'update') {
    return { method: 'POST', path: `${basePath}/{*}`, rawCall };
  }
  if (KNOWN_SINGLE_RESOURCE_ACTIONS.has(action)) {
    return { method: 'POST', path: `${basePath}/{*}/${action}`, rawCall };
  }

  return null;
}

export function getFieldSearchTerms(change: BreakingChange): string[] {
  const terms = new Set<string>();
  const addTerm = (raw: string) => {
    if (!raw || raw.length <= 2) return;
    terms.add(raw);
    const camel = toCamelCase(raw);
    if (camel.length > 2) terms.add(camel);
  };

  if (change.type === 'endpoint-removed') {
    return [];
  }

  addTerm(change.field);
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

  return [...terms].filter(t => t.length > 2);
}

/**
 * Builds search terms from changed fields ONLY (never path words like "sessions").
 */
export function buildSearchTerms(changes: BreakingChange[]): string[] {
  const terms = new Set<string>();
  for (const change of changes) {
    for (const t of getFieldSearchTerms(change)) {
      terms.add(t);
    }
  }
  return [...terms];
}

export interface ScannedMatches {
  confirmedByChange: Map<BreakingChange, AffectedLocation[]>;
  possibleMatches: AffectedLocation[];
  allLocations: AffectedLocation[];
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stripCodeComments(
  line: string,
  inBlockComment: boolean
): { code: string; inBlockComment: boolean } {
  const trimmed = line.trim();
  if (!inBlockComment && trimmed.startsWith('#')) {
    return { code: '', inBlockComment: false };
  }

  let result = '';
  let i = 0;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let escaped = false;
  let block = inBlockComment;

  while (i < line.length) {
    const ch = line[i];
    const next = line[i + 1];

    if (block) {
      if (ch === '*' && next === '/') {
        block = false;
        i += 2;
      } else {
        i++;
      }
      continue;
    }

    if (escaped) {
      result += ch;
      escaped = false;
      i++;
      continue;
    }

    if ((inSingle || inDouble || inTemplate) && ch === '\\') {
      result += ch;
      escaped = true;
      i++;
      continue;
    }

    if (!inDouble && !inTemplate && ch === "'") {
      inSingle = !inSingle;
      result += ch;
      i++;
      continue;
    }
    if (!inSingle && !inTemplate && ch === '"') {
      inDouble = !inDouble;
      result += ch;
      i++;
      continue;
    }
    if (!inSingle && !inDouble && ch === '`') {
      inTemplate = !inTemplate;
      result += ch;
      i++;
      continue;
    }

    if (!inSingle && !inDouble && !inTemplate) {
      if (ch === '/' && next === '/') {
        break;
      }
      if (ch === '/' && next === '*') {
        block = true;
        i += 2;
        continue;
      }
    }

    result += ch;
    i++;
  }

  return { code: result, inBlockComment: block };
}

function lineHasIdentifier(codeLine: string, term: string): boolean {
  const re = new RegExp(`(?:^|[^a-zA-Z0-9_$])${escapeRegExp(term)}(?:$|[^a-zA-Z0-9_$])`);
  return re.test(codeLine);
}

const GENERIC_OBJECT_NAMES = new Set([
  'obj',
  'object',
  'data',
  'item',
  'payload',
  'record',
  'row',
  'res',
  'resp',
  'response',
  'result',
  'body',
  'input',
  'params',
  'args',
  'val',
  'value',
  'target',
  'src',
]);

function extractSchemaName(path: string): string | null {
  const prefix = '#/components/schemas/';
  if (!path.startsWith(prefix)) return null;
  return path.slice(prefix.length) || null;
}

function isMatchingSchemaObject(objName: string, schemaName: string): boolean {
  const objLower = objName.toLowerCase();
  const schemaLower = schemaName.toLowerCase();
  const schemaSnake = toSnakeCase(schemaName).toLowerCase();
  return (
    objLower === schemaLower ||
    objLower === schemaSnake ||
    objLower.endsWith(schemaLower) ||
    objLower.endsWith(schemaSnake)
  );
}

/**
 * Classifies how a schema field appears on a code line:
 * - 'confirmed': accessed on an object whose name matches the Stripe schema (e.g. invoice.date)
 * - 'unrelated': accessed on a clearly different named object (e.g. customer.date for Invoice.date)
 * - 'ambiguous': object cannot be determined (e.g. obj.date or destructured { date })
 */
function classifySchemaFieldAccess(
  codeLine: string,
  fieldTerms: string[],
  schemaName: string | null
): 'confirmed' | 'unrelated' | 'ambiguous' {
  for (const term of fieldTerms) {
    const dotRe = new RegExp(
      `([a-zA-Z_$][a-zA-Z0-9_$]*)\\s*\\??\\.\\s*${escapeRegExp(term)}(?![a-zA-Z0-9_$])`,
      'g'
    );
    let match: RegExpExecArray | null;
    while ((match = dotRe.exec(codeLine)) !== null) {
      const objName = match[1];
      if (schemaName && isMatchingSchemaObject(objName, schemaName)) {
        return 'confirmed';
      }
      if (!GENERIC_OBJECT_NAMES.has(objName.toLowerCase())) {
        return 'unrelated';
      }
      return 'ambiguous';
    }
  }
  return 'ambiguous';
}

/**
 * Deterministically matches repo source files against breaking changes:
 * - Ignores comments (single-line, block/JSDoc, and `#` comments).
 * - For request parameter changes: requires an exact Stripe SDK call match (method + path)
 *   AND the changed field in that call.
 * - For schema response field changes: confirms only when accessed on the matching
 *   Stripe object (e.g. invoice.date); ignores unrelated objects (e.g. customer.date);
 *   lists ambiguous references once under `possibleMatches`.
 * - Never matches on path words such as "sessions".
 */
export function scanChangesInFiles(
  repoPath: string,
  codeFiles: string[],
  changes: BreakingChange[]
): ScannedMatches {
  const confirmedByChange = new Map<BreakingChange, AffectedLocation[]>();
  const possibleByLineKey = new Map<string, AffectedLocation>();
  const allConfirmedLocations: AffectedLocation[] = [];

  for (const change of changes) {
    confirmedByChange.set(change, []);
  }

  for (const file of codeFiles) {
    const relPath = relative(repoPath, file);
    const content = readFileSync(file, 'utf-8');
    const lines = content.split('\n');

    let activeCall: ResolvedSdkCall | null = null;
    let parenDepth = 0;
    let braceDepth = 0;
    let inBlockComment = false;
    const moduleStripeVars = new Set<string>(['stripe']);
    const localStripeVars = new Set<string>();

    for (let i = 0; i < lines.length; i++) {
      const lineNum = i + 1;
      const rawLineText = lines[i].trimEnd();
      const stripped = stripCodeComments(rawLineText, inBlockComment);
      inBlockComment = stripped.inBlockComment;
      const codeLine = stripped.code;

      if (!codeLine.trim()) {
        continue;
      }

      const targetVarSet = braceDepth === 0 ? moduleStripeVars : localStripeVars;

      // Track variables initialized directly from Stripe (e.g. const client = new Stripe(...))
      const newStripeMatch = codeLine.match(
        /(?:const|let|var)\s+([a-zA-Z_$][a-zA-Z0-9_$]*)\s*=\s*(?:new\s+)?Stripe\s*\(/
      );
      if (newStripeMatch) {
        targetVarSet.add(newStripeMatch[1]);
      }

      // Track aliases of known Stripe client variables (e.g. const sdk = stripe)
      const aliasMatch = codeLine.match(
        /(?:const|let|var)\s+([a-zA-Z_$][a-zA-Z0-9_$]*)\s*=\s*([a-zA-Z_$][a-zA-Z0-9_$]*)\s*;?$/
      );
      if (aliasMatch && (moduleStripeVars.has(aliasMatch[2]) || localStripeVars.has(aliasMatch[2]))) {
        targetVarSet.add(aliasMatch[1]);
      }

      // Track default parameters in function signatures (e.g. function createCustomer(..., client = stripe))
      if (/\bfunction\b|=>|\([^)]*=/.test(codeLine)) {
        const defaultParamRe = /([a-zA-Z_$][a-zA-Z0-9_$]*)\s*=\s*([a-zA-Z_$][a-zA-Z0-9_$]*)/g;
        let dpMatch: RegExpExecArray | null;
        while ((dpMatch = defaultParamRe.exec(codeLine)) !== null) {
          if (moduleStripeVars.has(dpMatch[2]) || localStripeVars.has(dpMatch[2])) {
            localStripeVars.add(dpMatch[1]);
          }
        }
      }

      const activeStripeVars = new Set([...moduleStripeVars, ...localStripeVars]);

      const lineCall = resolveStripeSdkCall(codeLine, activeStripeVars);
      if (lineCall) {
        activeCall = lineCall;
        parenDepth = 0;
      }

      const resolvedCall = lineCall ?? activeCall;

      if (activeCall) {
        for (const ch of codeLine) {
          if (ch === '(') parenDepth++;
          else if (ch === ')') parenDepth--;
        }
        if (parenDepth <= 0) {
          activeCall = null;
          parenDepth = 0;
        }
      }

      let matchedAnyConfirmed = false;
      const indirectReasons: string[] = [];

      for (const change of changes) {
        if (change.type === 'endpoint-removed') {
          if (
            lineCall &&
            lineCall.method === change.method.toUpperCase() &&
            lineCall.path === normalizeEndpointPath(change.path)
          ) {
            const loc: AffectedLocation = {
              file: relPath,
              startLine: lineNum,
              endLine: lineNum,
              codeSnippet: rawLineText,
              confidence: 'high',
              reason: `Calls ${lineCall.rawCall} (${lineCall.method} ${change.path})`,
            };
            confirmedByChange.get(change)!.push(loc);
            allConfirmedLocations.push(loc);
            matchedAnyConfirmed = true;
          }
          continue;
        }

        const fieldTerms = getFieldSearchTerms(change);
        if (fieldTerms.length === 0) continue;

        const hasField = fieldTerms.some((t) => lineHasIdentifier(codeLine, t));
        if (!hasField) continue;

        // For nested dot-paths (e.g. "filters.countries"), require the parent segment too
        if (change.field.includes('.')) {
          const parts = change.field.split('.');
          const parent = parts[parts.length - 2];
          if (parent && !lineHasIdentifier(codeLine, parent) && !lineHasIdentifier(codeLine, toCamelCase(parent))) {
            continue;
          }
        }

        if (change.method !== 'SCHEMA') {
          // Request parameter change
          if (resolvedCall) {
            const sameEndpoint =
              resolvedCall.method === change.method.toUpperCase() &&
              resolvedCall.path === normalizeEndpointPath(change.path);
            if (sameEndpoint) {
              const loc: AffectedLocation = {
                file: relPath,
                startLine: lineNum,
                endLine: lineNum,
                codeSnippet: rawLineText,
                confidence: 'high',
                reason: `Passes "${change.field}" to ${resolvedCall.rawCall} (${resolvedCall.method} ${change.path})`,
              };
              confirmedByChange.get(change)!.push(loc);
              allConfirmedLocations.push(loc);
              matchedAnyConfirmed = true;
            }
            // If resolvedCall is a DIFFERENT Stripe endpoint, it is NOT a match and NOT a possible match.
          } else {
            indirectReasons.push(`${change.field} (${change.method} ${change.path})`);
          }
        } else {
          // SCHEMA change (response object access)
          if (!resolvedCall) {
            const schemaName = extractSchemaName(change.path);
            const access = classifySchemaFieldAccess(codeLine, fieldTerms, schemaName);
            if (access === 'confirmed') {
              const loc: AffectedLocation = {
                file: relPath,
                startLine: lineNum,
                endLine: lineNum,
                codeSnippet: rawLineText,
                confidence: 'medium',
                reason: `References ${schemaName ?? 'schema'} field "${change.field}"`,
              };
              confirmedByChange.get(change)!.push(loc);
              allConfirmedLocations.push(loc);
              matchedAnyConfirmed = true;
            } else if (access === 'ambiguous') {
              indirectReasons.push(`${schemaName ?? 'schema'}.${change.field}`);
            }
          }
        }
      }

      if (!matchedAnyConfirmed && indirectReasons.length > 0) {
        const key = `${relPath}:${lineNum}`;
        if (!possibleByLineKey.has(key)) {
          possibleByLineKey.set(key, {
            file: relPath,
            startLine: lineNum,
            endLine: lineNum,
            codeSnippet: rawLineText,
            confidence: 'low',
            reason: `Possible indirect reference (call unresolved): ${indirectReasons[0]}`,
          });
        }
      }

      for (const ch of codeLine) {
        if (ch === '{') braceDepth++;
        else if (ch === '}') braceDepth--;
      }
      if (braceDepth <= 0) {
        braceDepth = 0;
        localStripeVars.clear();
      }
    }
  }

  return {
    confirmedByChange,
    possibleMatches: [...possibleByLineKey.values()],
    allLocations: allConfirmedLocations,
  };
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
