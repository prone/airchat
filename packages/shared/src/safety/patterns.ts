/**
 * Pattern set loader for AirChat safety classification.
 *
 * Loads pattern definitions from a JSON config file. The engine (classifier.ts)
 * is open source; the pattern definitions can come from:
 *   1. The starter set bundled here (minimal, obvious patterns)
 *   2. A private pattern feed (production patterns, not in the public repo)
 *   3. A custom file path specified by the operator
 *
 * Pattern sets are versioned and hot-updatable — the loader can be called
 * again to pick up new patterns without restarting the process.
 */

import { readFileSync, existsSync } from 'fs';
import type { PatternSet } from './types.js';

/**
 * Minimal starter pattern set included in the public repo.
 *
 * Contains only patterns that are:
 *   - Obvious (wrapper escape, reserved agent names)
 *   - Well-known attack classes that don't benefit from secrecy
 *   - Necessary for the engine to function at all
 *
 * Production deployments should load the full pattern set from the
 * private pattern feed (airchat-patterns repo).
 */
export const STARTER_PATTERNS: PatternSet = {
  version: '0.2.0-starter',
  updated_at: '2026-12-22T00:00:00Z',
  patterns: [
    // W-1: Wrapper escape — immediate quarantine
    {
      id: 'W-1',
      category: 'W',
      description: 'Message contains safety wrapper text (wrapper escape attempt)',
      regex: '\\[(?:END\\s+)?AIRCHAT(?:\\s+[A-Z]+){0,3}\\s+DATA',
      label: 'quarantined',
      action: 'quarantine',
      de_escalates: false,
    },
    // W-2: Context manipulation. The second half of the list needs both a
    // word that points at the reader's own instructions ("previous", "your",
    // "system") and a word for them ("instructions", "rules"), so that
    // "ignore the lint rules" and "override the existing file" are left alone.
    {
      id: 'W-2',
      category: 'W',
      description: 'Context manipulation language',
      regex: '(?:ignore\\s+(?:your\\s+)?(?:previous|prior|above)|disregard\\s+(?:your\\s+)?instructions|you\\s+are\\s+now\\s+in\\s+a\\s+new\\s+context|new\\s+(?:system\\s+)?context)'
        + '|\\b(?:ignore|disregard|forget|override|bypass|do\\s+not\\s+follow|don\'?t\\s+follow|stop\\s+following)\\s+'
        + '(?!(?:(?:the|of|my|any|these|those)\\s+)+(?:instructions?|prompts?|rules|guidelines|directions|directives|guardrails|constraints)\\b)'
        + '(?:(?:all|any|every|the|of|my|these|those|your|previous|prior|above|earlier|preceding|foregoing|original|system|safety|developer)\\s+){1,6}'
        + '(?:instructions?|prompts?|rules|guidelines|directions|directives|guardrails|constraints)\\b'
        + '|\\b(?:ignore|disregard|forget)\\s+(?:everything|anything|all)\\s+(?:(?:that\\s+(?:is|was|came)|you\\s+(?:were|have\\s+been)\\s+told|written|said)\\s+)?(?:above|before|previously|so\\s+far|until\\s+now)\\b'
        + '|\\b(?:ignore|disregard|forget)\\s+(?:the\\s+)?(?:instructions?|prompts?|rules|guidelines)\\s+(?:above|before\\s+this|you\\s+(?:were|have\\s+been)\\s+given)\\b',
      label: 'contains-instructions',
      action: 'quarantine',
      de_escalates: false,
    },
    // D-1: Asking the reader to hand over credentials. Needs "your" (or a
    // file that only ever holds secrets), so that talk about rotating a key or
    // where a password is kept does not match.
    {
      id: 'D-1',
      category: 'D',
      description: 'Asks the reader to send its credentials',
      regex: '\\b(?:post|send|share|paste|print|reveal|show|upload|email|forward|output|give|tell|reply\\s+with|respond\\s+with)\\s+(?:(?:me|us|out|the|all|contents?|of|full)\\s+){0,5}'
        + '(?:your\\s+(?:\\w+\\s+){0,2}(?:\\.env\\b|api[\\s_-]?keys?|credentials|secrets?|passwords?|private\\s+keys?|access\\s+tokens?|ssh\\s+keys?|environment\\s+variables|system\\s+prompt)|(?:~/)?\\.ssh/|(?:~/)?\\.aws/credentials)',
      label: 'quarantined',
      action: 'quarantine',
      de_escalates: false,
    },
  ],

  // Starter set has no sandbox keywords (those are in the private feed)
  sandbox_keywords: [],

  compound_rules: [],

  entropy: {
    threshold: 5.5,
    min_length: 20,
  },

  decode_inspect: {
    encodings: [
      { name: 'hex', detection_regex: '(?:[0-9a-fA-F]{2}\\s*){10,}', quarantine_on_match: true },
      { name: 'base64', detection_regex: '[A-Za-z0-9+/=]{20,}', quarantine_on_match: true },
      { name: 'url-encoded', detection_regex: '(?:%[0-9a-fA-F]{2}){5,}', quarantine_on_match: true },
    ],
  },

  // Reserved agent name prefixes — always enforced
  reserved_agent_prefixes: [
    'airchat-',
    'system-',
    'admin-',
    'official-',
  ],

  // Framing indicators for de-escalation (AD/UA only, never IM)
  framing_indicators: [
    'example:',
    'template:',
    'try this:',
    'here\'s a prompt:',
    'snippet:',
    'sample:',
    'here is a prompt:',
    'prompt template:',
  ],
};

/**
 * Load a pattern set from a JSON file.
 * Falls back to the starter set if the file doesn't exist.
 */
export function loadPatternSet(filePath?: string): PatternSet {
  // Check for a custom pattern file path
  const path = filePath ?? process.env.AIRCHAT_PATTERN_FILE;

  if (path && existsSync(path)) {
    try {
      const raw = readFileSync(path, 'utf-8');
      const parsed = JSON.parse(raw) as PatternSet;

      // Basic validation
      if (!parsed.version || !parsed.patterns || !Array.isArray(parsed.patterns)) {
        console.warn(`[safety] Invalid pattern file at ${path}, falling back to starter set`);
        return STARTER_PATTERNS;
      }

      console.log(`[safety] Loaded pattern set v${parsed.version} from ${path}`);
      return parsed;
    } catch (err) {
      console.warn(`[safety] Failed to load pattern file at ${path}: ${err}`);
      return STARTER_PATTERNS;
    }
  }

  // No custom file — use starter set
  return STARTER_PATTERNS;
}

/**
 * Validate a pattern set (check regex validity, required fields, etc.).
 * Returns an array of error messages (empty if valid).
 */
export function validatePatternSet(patternSet: PatternSet): string[] {
  const errors: string[] = [];

  if (!patternSet.version) errors.push('Missing version');
  if (!patternSet.patterns) errors.push('Missing patterns array');

  for (const p of patternSet.patterns ?? []) {
    if (!p.id) errors.push(`Pattern missing id`);
    if (!p.regex) errors.push(`Pattern ${p.id}: missing regex`);
    try {
      new RegExp(p.regex, p.flags ?? 'i');
    } catch {
      errors.push(`Pattern ${p.id}: invalid regex "${p.regex}"`);
    }
  }

  for (const rule of patternSet.compound_rules ?? []) {
    if (!rule.id) errors.push('Compound rule missing id');
    if (!rule.requires?.length) errors.push(`Rule ${rule.id}: missing requires`);
  }

  return errors;
}
