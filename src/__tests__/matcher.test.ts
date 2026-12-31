import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseMatcherJsonResponse } from '../pipeline/matcher.js';

describe('matcher JSON parsing', () => {
  it('parses fenced JSON with surrounding prose and filters test files', () => {
    const raw = `Here are the affected locations:\n\`\`\`json\n[\n  {\n    "file": "src/customers.js",\n    "startLine": 12,\n    "endLine": 12,\n    "codeSnippet": "account_balance: accountBalance,",\n    "confidence": "high",\n    "reason": "Uses account_balance"\n  },\n  {\n    "file": "tests/customers.test.js",\n    "startLine": 5,\n    "endLine": 5,\n    "codeSnippet": "account_balance: 5000",\n    "confidence": "high",\n    "reason": "Test file should be filtered"\n  }\n]\n\`\`\`\nLet me know if you need more details.`;

    const parsed = parseMatcherJsonResponse(raw);
    assert.ok(parsed);
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].file, 'src/customers.js');
    assert.equal(parsed[0].startLine, 12);
  });

  it('extracts balanced JSON array even when trailing prose follows without fences', () => {
    const raw = `Result:\n[{"file":"src/webhooks.js","startLine":8,"endLine":8,"codeSnippet":"invoice.date","confidence":"high","reason":"Uses date"}]\nNote: brackets like [0] in prose should not break parsing.`;

    const parsed = parseMatcherJsonResponse(raw);
    assert.ok(parsed);
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].file, 'src/webhooks.js');
  });

  it('returns null on completely invalid JSON so caller can fall back', () => {
    assert.equal(parseMatcherJsonResponse('not json at all'), null);
    assert.equal(parseMatcherJsonResponse('[{"file": "src/a.js"'), null);
  });
});
