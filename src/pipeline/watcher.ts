import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { config } from '../config.js';
import { getDb } from '../db/schema.js';
import type { BreakingChange } from '../types.js';

interface SpecDiffResult {
  breakingChanges: BreakingChange[];
  specVersion: string;
  isNew: boolean;
  snapshotId?: number;
}

/**
 * Fetches the latest Stripe OpenAPI spec, diffs against the last-seen version,
 * and returns classified breaking changes. Stores spec hashes in SQLite
 * so we never process the same spec twice.
 */
export async function watchForChanges(useFixtures = false): Promise<SpecDiffResult> {
  const { oldSpec, newSpec } = useFixtures
    ? loadFixtures()
    : await fetchLiveSpecs();

  if (!oldSpec) {
    // First run — store the current spec as baseline, no changes to report
    storeSnapshot(newSpec.hash, newSpec.version, config.stripeSpecUrl);
    return { breakingChanges: [], specVersion: newSpec.version, isNew: true };
  }

  const db = getDb();
  if (!useFixtures) {
    const existing = db.prepare('SELECT id FROM spec_snapshots WHERE hash = ?').get(newSpec.hash);
    if (existing) {
      return { breakingChanges: [], specVersion: newSpec.version, isNew: false };
    }
  }

  const rawChanges = diffSpecs(oldSpec.content, newSpec.content);
  const changes = rawChanges.map((c) => ({
    ...c,
    specVersion: newSpec.version,
    needsManualReview: c.needsManualReview ?? (c.type !== 'field-renamed'),
  }));
  const snapshotId = storeSnapshot(newSpec.hash, newSpec.version, config.stripeSpecUrl);

  // Persist each breaking change for audit trail
  const insertChange = db.prepare(`
    INSERT INTO breaking_changes (snapshot_id, change_type, api_path, method, field, old_value, new_value, description, changelog_url)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  for (const change of changes) {
    insertChange.run(
      snapshotId, change.type, change.path, change.method,
      change.field, change.oldValue, change.newValue,
      change.description, change.changelogUrl ?? null
    );
  }

  return { breakingChanges: changes, specVersion: newSpec.version, isNew: true, snapshotId };
}

interface ParsedSpec {
  content: Record<string, unknown>;
  hash: string;
  version: string;
}

function loadFixtures(): { oldSpec: ParsedSpec; newSpec: ParsedSpec } {
  const oldRaw = readFileSync(join(config.fixturesDir, 'stripe-spec-old.json'), 'utf-8');
  const newRaw = readFileSync(join(config.fixturesDir, 'stripe-spec-new.json'), 'utf-8');

  return {
    oldSpec: parseSpec(oldRaw),
    newSpec: parseSpec(newRaw),
  };
}

async function fetchLiveSpecs(): Promise<{ oldSpec: ParsedSpec | null; newSpec: ParsedSpec }> {
  const response = await fetch(config.stripeSpecUrl, {
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    throw new Error(`Failed to fetch Stripe spec: ${response.status} ${response.statusText}`);
  }
  const raw = await response.text();
  const newSpec = parseSpec(raw);

  // Persist the fetched spec (gzipped) so future runs can diff against it
  saveSpecToDisk(newSpec.hash, raw);

  const db = getDb();
  const existing = db.prepare('SELECT id FROM spec_snapshots WHERE hash = ?').get(newSpec.hash);
  if (existing) {
    // Same spec hash already processed; return oldSpec=newSpec so watchForChanges exits early
    return { oldSpec: newSpec, newSpec };
  }

  // Load the most recent previous snapshot from DB + disk
  const lastSnapshot = db.prepare(
    'SELECT hash FROM spec_snapshots ORDER BY id DESC LIMIT 1'
  ).get() as { hash: string } | undefined;

  if (!lastSnapshot) {
    return { oldSpec: null, newSpec };
  }

  const oldRaw = loadSpecFromDisk(lastSnapshot.hash);
  if (!oldRaw) {
    return { oldSpec: null, newSpec };
  }

  return { oldSpec: parseSpec(oldRaw), newSpec };
}

function getSpecsDir(): string {
  const dir = join(config.dataDir, 'specs');
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  return dir;
}

function saveSpecToDisk(hash: string, raw: string): void {
  const gzPath = join(getSpecsDir(), `${hash}.json.gz`);
  if (!existsSync(gzPath)) {
    writeFileSync(gzPath, gzipSync(Buffer.from(raw, 'utf-8')));
  }
}

function loadSpecFromDisk(hash: string): string | null {
  const gzPath = join(getSpecsDir(), `${hash}.json.gz`);
  if (existsSync(gzPath)) {
    return gunzipSync(readFileSync(gzPath)).toString('utf-8');
  }
  const jsonPath = join(getSpecsDir(), `${hash}.json`);
  if (existsSync(jsonPath)) {
    return readFileSync(jsonPath, 'utf-8');
  }
  return null;
}

function parseSpec(raw: string): ParsedSpec {
  const content = JSON.parse(raw) as Record<string, unknown>;
  const hash = createHash('sha256').update(raw).digest('hex');
  const version = (content.info as { version?: string })?.version ?? 'unknown';
  return { content, hash, version };
}

function storeSnapshot(hash: string, version: string, sourceUrl: string): number {
  const db = getDb();
  const result = db.prepare(
    'INSERT OR IGNORE INTO spec_snapshots (hash, spec_version, source_url) VALUES (?, ?, ?)'
  ).run(hash, version, sourceUrl);
  // Return the snapshot ID — either newly inserted or existing
  if (result.changes > 0) {
    return Number(result.lastInsertRowid);
  }
  const existing = db.prepare('SELECT id FROM spec_snapshots WHERE hash = ?').get(hash) as { id: number };
  return existing.id;
}

/**
 * Structural diff between two OpenAPI specs.
 * Detects endpoint removals/deprecations, field removals/renames, and type changes
 * across requestBody and components.schemas (handling $ref, allOf, anyOf, oneOf,
 * and nested object properties up to depth 5).
 */
export function diffSpecs(
  oldSpec: Record<string, unknown>,
  newSpec: Record<string, unknown>
): BreakingChange[] {
  const changes: BreakingChange[] = [];

  const oldPaths = (oldSpec.paths ?? {}) as Record<string, Record<string, unknown>>;
  const newPaths = (newSpec.paths ?? {}) as Record<string, Record<string, unknown>>;
  const oldSchemas = ((oldSpec.components as Record<string, unknown>)?.schemas ?? {}) as Record<string, Record<string, unknown>>;
  const newSchemas = ((newSpec.components as Record<string, unknown>)?.schemas ?? {}) as Record<string, Record<string, unknown>>;

  // Detect removed/changed request parameters
  for (const [path, oldMethods] of Object.entries(oldPaths)) {
    const newMethods = newPaths[path];

    if (!newMethods) {
      changes.push({
        type: 'endpoint-removed',
        path,
        method: '*',
        field: path,
        oldValue: 'existed',
        newValue: 'removed',
        description: `Endpoint ${path} was removed from the API`,
        changelogUrl: 'https://docs.stripe.com/changelog',
        needsManualReview: true,
      });
      continue;
    }

    for (const [method, oldOperation] of Object.entries(oldMethods)) {
      const newOperation = newMethods[method] as Record<string, unknown> | undefined;
      if (!newOperation) continue;

      // Check if endpoint was deprecated
      if (!oldOperation || typeof oldOperation !== 'object') continue;
      const oldOp = oldOperation as Record<string, unknown>;
      if (newOperation.deprecated && !oldOp.deprecated) {
        changes.push({
          type: 'endpoint-removed',
          path,
          method: method.toUpperCase(),
          field: path,
          oldValue: 'active',
          newValue: 'deprecated',
          description: `${method.toUpperCase()} ${path} is now deprecated`,
          changelogUrl: 'https://docs.stripe.com/changelog',
          needsManualReview: true,
        });
      }

      // Compare request body properties (resolving $ref, allOf, nested properties)
      const oldProps = extractRequestProperties(oldOp, oldSpec);
      const newProps = extractRequestProperties(newOperation, newSpec);

      comparePropertyMaps({
        oldProps,
        newProps,
        oldSpec,
        newSpec,
        path,
        method: method.toUpperCase(),
        prefix: '',
        isResponseSchema: false,
        changes,
        depth: 0,
      });
    }
  }

  // Detect schema-level breaking changes (response shapes)
  for (const [schemaName, oldSchema] of Object.entries(oldSchemas)) {
    const newSchema = newSchemas[schemaName];
    if (!newSchema) continue;

    const oldProps = extractSchemaProperties(oldSchema, oldSpec);
    const newProps = extractSchemaProperties(newSchema, newSpec);

    comparePropertyMaps({
      oldProps,
      newProps,
      oldSpec,
      newSpec,
      path: `#/components/schemas/${schemaName}`,
      method: 'SCHEMA',
      prefix: '',
      isResponseSchema: true,
      schemaName,
      changes,
      depth: 0,
    });
  }

  return deduplicateChanges(changes);
}

/**
 * Curated allowlist of Stripe renames verified against official docs as direct
 * 1:1 replacements with identical behavior. Any rename inferred only from specs
 * is marked needsManualReview=true and never auto-fixed.
 */
const VERIFIED_DIRECT_RENAMES = new Set<string>([
  'POST:/v1/customers:account_balance->balance',
  'SCHEMA:#/components/schemas/Customer:account_balance->balance',
  'SCHEMA:#/components/schemas/Invoice:date->created',
]);

function isVerifiedDirectRename(
  method: string,
  path: string,
  oldField: string,
  newField: string
): boolean {
  return VERIFIED_DIRECT_RENAMES.has(`${method}:${path}:${oldField}->${newField}`);
}

const MAX_NESTED_DEPTH = 5;

function comparePropertyMaps(opts: {
  oldProps: Record<string, Record<string, unknown>>;
  newProps: Record<string, Record<string, unknown>>;
  oldSpec: Record<string, unknown>;
  newSpec: Record<string, unknown>;
  path: string;
  method: string;
  prefix: string;
  isResponseSchema: boolean;
  schemaName?: string;
  changes: BreakingChange[];
  depth: number;
}): void {
  const { oldProps, newProps, oldSpec, newSpec, path, method, prefix, isResponseSchema, schemaName, changes, depth } = opts;

  for (const [propName, oldProp] of Object.entries(oldProps)) {
    const fullField = prefix ? `${prefix}.${propName}` : propName;

    if (!(propName in newProps)) {
      const possibleRename = findPossibleRename(propName, oldProp, newProps, oldProps, oldSpec, newSpec);
      if (possibleRename) {
        const newField = prefix ? `${prefix}.${possibleRename}` : possibleRename;
        const oldType = describeSchemaType(oldProp, oldSpec);
        const newType = describeSchemaType(newProps[possibleRename], newSpec);
        const verifiedDirect = isVerifiedDirectRename(method, path, fullField, newField);
        const unclear = !verifiedDirect || oldType === 'unknown' || newType === 'unknown';
        changes.push({
          type: 'field-renamed',
          path,
          method,
          field: fullField,
          oldValue: fullField,
          newValue: newField,
          description: isResponseSchema
            ? `Response field "${fullField}" was renamed to "${newField}" on ${schemaName} schema`
            : `Parameter "${fullField}" was renamed to "${newField}" on ${method} ${path}`,
          changelogUrl: 'https://docs.stripe.com/changelog',
          needsManualReview: unclear,
        });
      } else {
        changes.push({
          type: 'field-removed',
          path,
          method,
          field: fullField,
          oldValue: fullField,
          newValue: '',
          description: isResponseSchema
            ? `Response field "${fullField}" was removed from ${schemaName} schema`
            : `Parameter "${fullField}" was removed from ${method} ${path}`,
          changelogUrl: 'https://docs.stripe.com/changelog',
          needsManualReview: true,
        });
      }
      continue;
    }

    const newProp = newProps[propName];
    const oldType = describeSchemaType(oldProp, oldSpec);
    const newType = describeSchemaType(newProp, newSpec);

    if (oldType !== newType) {
      changes.push({
        type: 'type-changed',
        path,
        method,
        field: fullField,
        oldValue: oldType,
        newValue: newType,
        description: isResponseSchema
          ? `Field "${fullField}" on ${schemaName} changed type from ${oldType} to ${newType}`
          : `Parameter "${fullField}" on ${method} ${path} changed type from ${oldType} to ${newType}`,
        changelogUrl: 'https://docs.stripe.com/changelog',
        needsManualReview: true,
      });
    }

    // Recurse into nested object properties up to MAX_NESTED_DEPTH
    if (depth < MAX_NESTED_DEPTH) {
      const oldNested = extractSchemaProperties(oldProp, oldSpec);
      const newNested = extractSchemaProperties(newProp, newSpec);
      if (Object.keys(oldNested).length > 0 && Object.keys(newNested).length > 0) {
        comparePropertyMaps({
          oldProps: oldNested,
          newProps: newNested,
          oldSpec,
          newSpec,
          path,
          method,
          prefix: fullField,
          isResponseSchema,
          schemaName,
          changes,
          depth: depth + 1,
        });
      }
    }
  }
}

function resolveSchemaRef(
  schema: Record<string, unknown> | undefined,
  rootSpec: Record<string, unknown>,
  seenRefs: Set<string> = new Set()
): Record<string, unknown> | undefined {
  if (!schema) return undefined;
  const ref = schema.$ref;
  if (typeof ref !== 'string' || !ref.startsWith('#/components/schemas/')) {
    return schema;
  }
  if (seenRefs.has(ref)) return schema;
  const nextSeen = new Set(seenRefs);
  nextSeen.add(ref);

  const schemaName = ref.slice('#/components/schemas/'.length);
  const schemas = (rootSpec.components as Record<string, unknown> | undefined)?.schemas as
    | Record<string, Record<string, unknown>>
    | undefined;
  const target = schemas?.[schemaName];
  if (!target) return schema;
  return resolveSchemaRef(target, rootSpec, nextSeen);
}

function extractSchemaProperties(
  schema: Record<string, unknown> | undefined,
  rootSpec: Record<string, unknown>,
  seenRefs: Set<string> = new Set()
): Record<string, Record<string, unknown>> {
  const resolved = resolveSchemaRef(schema, rootSpec, seenRefs);
  if (!resolved) return {};

  const merged: Record<string, Record<string, unknown>> = {};

  if (Array.isArray(resolved.allOf)) {
    for (const branch of resolved.allOf) {
      if (branch && typeof branch === 'object') {
        Object.assign(
          merged,
          extractSchemaProperties(branch as Record<string, unknown>, rootSpec, seenRefs)
        );
      }
    }
  }

  if (resolved.properties && typeof resolved.properties === 'object') {
    Object.assign(merged, resolved.properties as Record<string, Record<string, unknown>>);
  }

  return merged;
}

export function describeSchemaType(
  schema: Record<string, unknown> | undefined,
  rootSpec: Record<string, unknown>,
  seenRefs: Set<string> = new Set()
): string {
  if (!schema) return 'unknown';

  if (typeof schema.$ref === 'string' && schema.$ref.startsWith('#/components/schemas/')) {
    const refName = schema.$ref.slice('#/components/schemas/'.length);
    if (seenRefs.has(schema.$ref)) return `ref(${refName})`;
    const nextSeen = new Set(seenRefs);
    nextSeen.add(schema.$ref);
    const resolved = resolveSchemaRef(schema, rootSpec, seenRefs);
    if (resolved && resolved !== schema) {
      const inner = describeSchemaType(resolved, rootSpec, nextSeen);
      return inner === 'unknown' ? `ref(${refName})` : inner;
    }
    return `ref(${refName})`;
  }

  if (Array.isArray(schema.anyOf)) {
    const parts = schema.anyOf
      .filter((b): b is Record<string, unknown> => Boolean(b) && typeof b === 'object')
      .map((b) => describeSchemaType(b, rootSpec, seenRefs));
    return parts.length > 0 ? `anyOf(${parts.join(', ')})` : 'unknown';
  }

  if (Array.isArray(schema.oneOf)) {
    const parts = schema.oneOf
      .filter((b): b is Record<string, unknown> => Boolean(b) && typeof b === 'object')
      .map((b) => describeSchemaType(b, rootSpec, seenRefs));
    return parts.length > 0 ? `oneOf(${parts.join(', ')})` : 'unknown';
  }

  if (Array.isArray(schema.allOf)) {
    const parts = schema.allOf
      .filter((b): b is Record<string, unknown> => Boolean(b) && typeof b === 'object')
      .map((b) => describeSchemaType(b, rootSpec, seenRefs));
    return parts.length > 0 ? `allOf(${parts.join(', ')})` : 'unknown';
  }

  if (typeof schema.type === 'string' && schema.type.length > 0) {
    return schema.type;
  }

  if (schema.properties && typeof schema.properties === 'object') {
    return 'object';
  }

  return 'unknown';
}

function extractRequestProperties(
  operation: Record<string, unknown>,
  rootSpec: Record<string, unknown>
): Record<string, Record<string, unknown>> {
  const requestBody = operation.requestBody as Record<string, unknown> | undefined;
  if (!requestBody) return {};
  const content = requestBody.content as Record<string, Record<string, unknown>> | undefined;
  if (!content) return {};
  const formData = content['application/x-www-form-urlencoded'] ?? content['application/json'];
  if (!formData) return {};
  return extractSchemaProperties(formData.schema as Record<string, unknown> | undefined, rootSpec);
}

/**
 * Heuristic rename detection: if a field was removed and a new field with the same
 * type/description pattern appeared, it's likely a rename rather than a remove+add.
 */
function findPossibleRename(
  removedField: string,
  removedProp: Record<string, unknown>,
  newProps: Record<string, Record<string, unknown>>,
  oldProps: Record<string, Record<string, unknown>>,
  oldSpec: Record<string, unknown>,
  newSpec: Record<string, unknown>
): string | null {
  const removedType = describeSchemaType(removedProp, oldSpec);
  if (removedType === 'unknown') return null;

  for (const [newName, newProp] of Object.entries(newProps)) {
    // Skip fields that existed in the old spec (they weren't added as part of a rename)
    if (newName in oldProps) continue;
    // Type must match for a rename to be plausible
    if (describeSchemaType(newProp, newSpec) !== removedType) continue;

    // Check for semantic similarity in field names or descriptions
    const removedDesc = String(removedProp.description ?? '').toLowerCase();
    const newDesc = String(newProp.description ?? '').toLowerCase();
    const nameOverlap = removedField.split('_').some(part =>
      newName.includes(part) || newName.toLowerCase().includes(part)
    );
    const descOverlap = removedDesc.length > 0 && newDesc.length > 0 &&
      removedDesc.split(' ').filter(w => w.length > 3).some(word => newDesc.includes(word));

    if (nameOverlap || descOverlap) {
      return newName;
    }
  }
  return null;
}

/**
 * Remove duplicate changes while preserving distinct endpoint paths and methods.
 */
function deduplicateChanges(changes: BreakingChange[]): BreakingChange[] {
  const seen = new Set<string>();
  return changes.filter(c => {
    const key = `${c.type}:${c.path}:${c.method}:${c.field}:${c.oldValue}:${c.newValue}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
