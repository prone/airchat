import { describe, it, expect } from 'vitest';
import { deriveAgentName } from '../agent-name.js';
// @ts-expect-error plain .mjs, no types
import { hookAgentName } from '../../../../scripts/check-work-plan.mjs';

/** agents_name_format in supabase/migrations/00003_security_hardening.sql */
const SERVER_ACCEPTS = /^[a-z0-9][a-z0-9-]{1,99}$/;

describe('deriveAgentName', () => {
  it.each([
    ['/u/My_Project', undefined, 'box-my-project'],
    ['/u/My Project.v2/', undefined, 'box-my-project-v2'],
    ['C:\\Users\\me\\proj', undefined, 'box-proj'],
    ['/', undefined, 'box-unknown'],
    ['/u/x', 'Chosen Name', 'box-chosen-name'],
    ['/u/' + 'a'.repeat(200), undefined, 'box-' + 'a'.repeat(96)],
  ])('%s gives a name the server accepts, the same one the hooks use', (cwd, project, expected) => {
    expect(deriveAgentName('box', cwd, project)).toBe(expected);
    expect(hookAgentName('box', cwd, project)).toBe(expected);
    expect(expected).toMatch(SERVER_ACCEPTS);
  });
});
