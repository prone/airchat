#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { run } from './index.js';

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf-8')) as { version: string };

run(process.argv, { version }).catch((e) => {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(1);
});
