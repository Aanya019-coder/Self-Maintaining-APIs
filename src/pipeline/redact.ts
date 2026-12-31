const SECRET_RULES: { label: string; pattern: RegExp }[] = [
  {
    label: 'PRIVATE_KEY',
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  },
  {
    label: 'STRIPE_KEY',
    pattern: /\b(?:sk|rk|pk)_(?:live|test)_[0-9A-Za-z]{16,}\b/g,
  },
  {
    label: 'STRIPE_WEBHOOK_SECRET',
    pattern: /\bwhsec_[0-9A-Za-z]{16,}\b/g,
  },
  {
    label: 'GITHUB_TOKEN',
    pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[0-9A-Za-z]{20,}\b|\bgithub_pat_[0-9A-Za-z_]{20,}\b/g,
  },
  {
    label: 'AWS_ACCESS_KEY',
    pattern: /\bAKIA[0-9A-Z]{16}\b/g,
  },
  {
    label: 'GOOGLE_API_KEY',
    pattern: /\bAIza[0-9A-Za-z\-_]{35}\b/g,
  },
  {
    label: 'BEARER_TOKEN',
    pattern: /\bBearer\s+[A-Za-z0-9\-._~+/]+=*/g,
  },
  {
    label: 'API_KEY',
    pattern: /\bsk-[A-Za-z0-9_-]{20,}\b/g,
  },
  {
    label: 'ASSIGNED_SECRET',
    pattern: /((?:api[_-]?key|secret|password|passwd|token|auth[_-]?token|private[_-]?key)\s*[:=]\s*['"])([^'"\n]{8,})(['"])/gi,
  },
];

/**
 * Redacts secrets found inside source code before sending snippets or files to an external AI model.
 */
export function redactSecrets(input: string): string {
  let output = input;
  for (const rule of SECRET_RULES) {
    if (rule.label === 'ASSIGNED_SECRET') {
      output = output.replace(rule.pattern, `$1[REDACTED:${rule.label}]$3`);
    } else {
      output = output.replace(rule.pattern, `[REDACTED:${rule.label}]`);
    }
  }
  return output;
}
