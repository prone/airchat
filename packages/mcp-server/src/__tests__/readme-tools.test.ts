import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ALL_TOOL_NAMES, connectorToolsForScope } from '../server-factory.js';

/** The README's tool lists went stale before; this keeps them to the code. */

const readme = readFileSync(resolve(__dirname, '../../../../README.md'), 'utf8');
const names = (text: string) => [...text.matchAll(/`([a-z_]+)`/g)].map((m) => m[1]).sort();

describe('README tool lists', () => {
  it('states the number of tools', () => {
    const counts = [...readme.matchAll(/(\d+) tools (?:are available over stdio|\(|,)|MCP server \((\d+) tools/g)].map((m) => Number(m[1] ?? m[2]));
    expect(counts.length).toBeGreaterThanOrEqual(2);
    expect(new Set(counts)).toEqual(new Set([ALL_TOOL_NAMES.length]));
  });

  it('has a row for every tool, and for nothing else', () => {
    const section = readme.slice(readme.indexOf('## MCP Tools'), readme.indexOf('### claude.ai Connector'));
    expect([...section.matchAll(/^\| `([a-z_]+)`/gm)].map((m) => m[1]).sort()).toEqual([...ALL_TOOL_NAMES].sort());
  });

  it('lists what each connector scope can call', () => {
    const read = readme.match(/^\| `read` \(default\) \| (.*) \|$/m)![1];
    const added = readme.match(/^\| `read-write` \| (.*) \|$/m)![1];
    expect(names(read)).toEqual([...connectorToolsForScope('read')].sort());
    expect([...names(read), ...names(added)].sort()).toEqual([...connectorToolsForScope('read-write')].sort());
  });
});
