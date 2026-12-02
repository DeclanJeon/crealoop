const REDACTION_RULES: Array<[RegExp, string]> = [
  // Authorization: Bearer <token> headers (case-insensitive header prefix, >=8-char token)
  [/\b(Authorization:\s*Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [REDACTED]'],
  // Standalone Bearer <token> (case-sensitive Bearer, >=8 chars, non-plain-word token markers)
  [
    /\bBearer\s+(?=[A-Za-z0-9._~+/=-]*(?:[0-9._~+/=-]|[a-z][A-Za-z0-9._~+/=-]*[A-Z]))[A-Za-z0-9._~+/=-]{8,}/g,
    'Bearer [REDACTED]'
  ],
  // Anthropic, OpenAI, Google, OAuth, and GitHub API keys/tokens
  [/\bsk-ant-[A-Za-z0-9_-]{8,}/g, '[REDACTED_KEY]'],
  [/\bsk-(?:proj-|live-|test-|svcacct-)?[A-Za-z0-9_-]{8,}/g, '[REDACTED_KEY]'],
  [/\bAIza[A-Za-z0-9_-]{10,}/g, '[REDACTED_KEY]'],
  [/\bya29\.[A-Za-z0-9_.-]{10,}/g, '[REDACTED_KEY]'],
  [/\bgh[pousr]_[A-Za-z0-9]{10,}/g, '[REDACTED_KEY]'],
  // POSIX and Windows user home paths
  [/(\/home\/)([^/\s'":;,)]+)/g, '$1[REDACTED_USER]'],
  [/(\/Users\/)([^/\s'":;,)]+)/g, '$1[REDACTED_USER]'],
  [/([A-Za-z]:\\Users\\)([^\\\s'":;,)]+)/gi, '$1[REDACTED_USER]'],
  [/([A-Za-z]:\/Users\/)([^/\s'":;,)]+)/gi, '$1[REDACTED_USER]'],
  // Email addresses
  [/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[REDACTED_EMAIL]'],
  // Phone numbers (requires 4-digit final group to avoid false positives on YYYY-MM-DD dates)
  [/(?:\+\d{1,3}[-.\s]?)?(?:\(?\d{2,4}\)?[-.\s])\d{3,4}[-.\s]\d{4}\b/g, '[REDACTED_PHONE]']
];

/**
 * Scrub API keys, Bearer tokens, email addresses, phone numbers, and POSIX/Windows
 * user home paths before sending prompts to LLMs or exporting prompts.
 */
export function redactText(input: string): string {
  let output = input;
  for (const [pattern, replacement] of REDACTION_RULES) {
    output = output.replace(pattern, replacement);
  }
  return output;
}
