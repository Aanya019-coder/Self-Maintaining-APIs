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
    needsManualReview: c.type !== 'field-renamed',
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
 * Detects field removals, renames, type changes, and endpoint deprecations.
 * This is a purpose-built differ for the Stripe-specific breaking changes we track,
 * not a general-purpose OpenAPI diff engine.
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
        });
      }

      // Compare request body properties (resolving $ref if present)
      const oldProps = extractRequestProperties(oldOp, oldSpec);
      const newProps = extractRequestProperties(newOperation, newSpec);

      for (const [propName, oldProp] of Object.entries(oldProps)) {
        if (!(propName in newProps)) {
          // Field removed — check if it was renamed by looking for new fields not in old
          const possibleRename = findPossibleRename(propName, oldProp, newProps, oldProps);
          if (possibleRename) {
            changes.push({
              type: 'field-renamed',
              path,
              method: method.toUpperCase(),
              field: propName,
              oldValue: propName,
              newValue: possibleRename,
              description: `Parameter "${propName}" was renamed to "${possibleRename}" on ${method.toUpperCase()} ${path}`,
              changelogUrl: 'https://docs.stripe.com/changelog',
            });
          } else {
            changes.push({
              type: 'field-removed',
              path,
              method: method.toUpperCase(),
              field: propName,
              oldValue: propName,
              newValue: '',
              description: `Parameter "${propName}" was removed from ${method.toUpperCase()} ${path}`,
              changelogUrl: 'https://docs.stripe.com/changelog',
            });
          }
        }
      }
    }
  }

  // Detect schema-level breaking changes (response shapes)
  for (const [schemaName, oldSchema] of Object.entries(oldSchemas)) {
    const newSchema = newSchemas[schemaName];
    if (!newSchema) continue;

    const oldProps = (oldSchema.properties ?? {}) as Record<string, Record<string, unknown>>;
    const newProps = (newSchema.properties ?? {}) as Record<string, Record<string, unknown>>;

    for (const [propName, oldProp] of Object.entries(oldProps)) {
      if (!(propName in newProps)) {
        const possibleRename = findPossibleRename(propName, oldProp, newProps, oldProps);
        if (possibleRename) {
          changes.push({
            type: 'field-renamed',
            path: `#/components/schemas/${schemaName}`,
            method: 'SCHEMA',
            field: propName,
            oldValue: propName,
            newValue: possibleRename,
            description: `Response field "${propName}" was renamed to "${possibleRename}" on ${schemaName} schema`,
            changelogUrl: 'https://docs.stripe.com/changelog',
          });
        } else {
          changes.push({
            type: 'field-removed',
            path: `#/components/schemas/${schemaName}`,
            method: 'SCHEMA',
            field: propName,
            oldValue: propName,
            newValue: '',
            description: `Response field "${propName}" was removed from ${schemaName} schema`,
            changelogUrl: 'https://docs.stripe.com/changelog',
          });
        }
      } else {
        // Check for type changes
        const newProp = newProps[propName];
        if (oldProp.type !== newProp.type) {
          changes.push({
            type: 'type-changed',
            path: `#/components/schemas/${schemaName}`,
            method: 'SCHEMA',
            field: propName,
            oldValue: String(oldProp.type),
            newValue: String(newProp.type),
            description: `Field "${propName}" on ${schemaName} changed type from ${oldProp.type} to ${newProp.type}`,
            changelogUrl: 'https://docs.stripe.com/changelog',
          });
        }
      }
    }
  }

  return deduplicateChanges(changes);
}

function resolveSchemaRef(
  schema: Record<string, unknown> | undefined,
  rootSpec: Record<string, unknown>
): Record<string, unknown> | undefined {
  if (!schema) return undefined;
  const ref = schema.$ref;
  if (typeof ref !== 'string' || !ref.startsWith('#/components/schemas/')) {
    return schema;
  }
  const schemaName = ref.slice('#/components/schemas/'.length);
  const schemas = (rootSpec.components as Record<string, unknown> | undefined)?.schemas as
    | Record<string, Record<string, unknown>>
    | undefined;
  return schemas?.[schemaName] ?? schema;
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
  const schema = resolveSchemaRef(
    formData.schema as Record<string, unknown> | undefined,
    rootSpec
  );
  if (!schema) return {};
  return (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
}

/**
 * Heuristic rename detection: if a field was removed and a new field with the same
 * type/description pattern appeared, it's likely a rename rather than a remove+add.
 */
function findPossibleRename(
  removedField: string,
  removedProp: Record<string, unknown>,
  newProps: Record<string, Record<string, unknown>>,
  oldProps: Record<string, Record<string, unknown>>
): string | null {
  const removedType = removedProp.type;

  for (const [newName, newProp] of Object.entries(newProps)) {
    // Skip fields that existed in the old spec (they weren't added as part of a rename)
    if (newName in oldProps) continue;
    // Type must match for a rename to be plausible
    if (newProp.type !== removedType) continue;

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
 * Remove duplicate changes (same field + path reported from both request and schema analysis).
 */
function deduplicateChanges(changes: BreakingChange[]): BreakingChange[] {
  const seen = new Set<string>();
  return changes.filter(c => {
    const key = `${c.type}:${c.field}:${c.oldValue}:${c.newValue}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
