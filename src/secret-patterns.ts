// Patterns extracted from security.ts so both files stay under the 150-line
// project convention. Order matters only for which reason is reported first;
// scanForSecrets returns on first match.
export const SECRET_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  // --- Generic shapes ---
  { pattern: /sk-ant-[a-zA-Z0-9_-]{10,}/, reason: "Possible Anthropic API key detected (sk-ant- prefix)" },
  { pattern: /sk-[a-zA-Z0-9]{10,}/, reason: "Possible API key detected (sk- prefix)" },
  { pattern: /AIza[a-zA-Z0-9_-]{10,}/, reason: "Possible Google API key detected (AIza prefix)" },
  { pattern: /ghp_[a-zA-Z0-9]{10,}/, reason: "Possible GitHub token detected (ghp_ prefix)" },
  { pattern: /gho_[a-zA-Z0-9]{10,}/, reason: "Possible GitHub OAuth token detected (gho_ prefix)" },
  { pattern: /github_pat_[a-zA-Z0-9_]{10,}/, reason: "Possible GitHub fine-grained PAT detected (github_pat_ prefix)" },
  { pattern: /glpat-[a-zA-Z0-9_-]{20,}/, reason: "Possible GitLab personal access token detected (glpat- prefix)" },
  { pattern: /xoxb-[a-zA-Z0-9-]+/, reason: "Possible Slack bot token detected (xoxb- prefix)" },
  { pattern: /xoxp-[a-zA-Z0-9-]+/, reason: "Possible Slack user token detected (xoxp- prefix)" },

  // --- Cloud providers ---
  { pattern: /AKIA[0-9A-Z]{16}/, reason: "Possible AWS access key detected (AKIA prefix)" },
  { pattern: /ASIA[0-9A-Z]{16}/, reason: "Possible AWS session key detected (ASIA prefix)" },
  { pattern: /aws_secret_access_key/i, reason: "AWS secret key reference detected" },
  { pattern: /"type"\s*:\s*"service_account"/, reason: "Google service account JSON fragment detected" },

  // --- Payment providers ---
  { pattern: /sk_live_[a-zA-Z0-9]{10,}/, reason: "Possible Stripe live secret key detected (sk_live_ prefix)" },
  { pattern: /sk_test_[a-zA-Z0-9]{10,}/, reason: "Possible Stripe test secret key detected (sk_test_ prefix)" },
  { pattern: /rk_(?:live|test)_[a-zA-Z0-9]{20,}/, reason: "Possible Stripe restricted key detected (rk_ prefix)" },

  // --- Generic credentials ---
  { pattern: /eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/, reason: "Possible JWT detected" },
  { pattern: /Bearer\s+[A-Za-z0-9._~+/=-]{20,}/, reason: "Possible Bearer token detected" },
  {
    pattern: /-----BEGIN\s+(?:RSA|EC|DSA|OPENSSH|PGP|ENCRYPTED|PRIVATE)\s+(?:PRIVATE\s+)?KEY-----/,
    reason: "PEM private key block detected",
  },
  {
    pattern: /(?:postgres|postgresql|mysql|mongodb(?:\+srv)?|redis|rediss):\/\/[^\s:@/]+:[^\s@/]+@/,
    reason: "Database connection string with embedded credentials detected",
  },

  // --- Env / sensitive paths ---
  { pattern: /\$[A-Z_]{2,}/, reason: "Environment variable reference detected ($VAR)" },
  { pattern: /\$\{[A-Z_]+\}/, reason: "Environment variable reference detected (${VAR})" },
  { pattern: /process\.env\./, reason: "process.env reference detected" },
  { pattern: /\.ssh\//, reason: "Sensitive path detected (.ssh/)" },
  { pattern: /\.env\b/, reason: "Sensitive file reference detected (.env)" },
  { pattern: /credentials\b/i, reason: "Sensitive file reference detected (credentials)" },
  { pattern: /\/etc\/shadow/, reason: "Sensitive system file reference detected (/etc/shadow)" },

  // Aggressive base64 catch-all. Kept last so labelled credentials get more
  // specific reasons; left untouched per the design spec.
  { pattern: /[A-Za-z0-9+/=]{101,}/, reason: "Possible embedded base64 data detected (>100 chars)" },
];
