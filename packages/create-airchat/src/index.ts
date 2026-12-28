import { run as runCli } from '@airchat/cli';
import { closestCommand } from './setup-helpers.js';
import { runUninstall, setup } from './wizard.js';

// Replaced at build time by esbuild's define (see build.mjs). Falls back to
// 'dev' when running from source via tsx, where no define is applied.
declare const __AIRCHAT_VERSION__: string | undefined;
const version = typeof __AIRCHAT_VERSION__ === 'string' ? __AIRCHAT_VERSION__ : 'dev';

// `airchat` is one bin: with no command it runs the installer, while a known
// subcommand runs the CLI (folded in from @airchat/cli so notes, wiki,
// summaries, and messaging all ship in the single published package).
// Anything added to packages/cli MUST be added here too, or `npx airchat <cmd>`
// says there is no such command.
const CLI_COMMANDS = new Set([
  'doctor', 'check', 'read', 'post', 'whoami', 'dm', 'search', 'status', 'channels', 'agents',
  'usage', 'tasks', 'notes', 'note', 'write-note', 'backlinks', 'summarize', 'gossip', 'peer',
  'wait', 'conversations', 'conversation', 'mentions', 'ack', 'handoff',
]);

const SETUP_HELP = `Set up:
  airchat                   set up this machine, or change its settings
  airchat --rotate-key      the same, and replace this machine's key
  airchat uninstall         take AirChat out of the harnesses on this machine

`;

async function main(args: string[]): Promise<number | undefined> {
  const [first, ...rest] = args;
  const cli = (argv: string[]) => runCli(['node', 'airchat', ...argv], { version, helpHeader: SETUP_HELP });

  if (first !== undefined && (CLI_COMMANDS.has(first) || ['help', '--help', '-h', '--version'].includes(first))) {
    await cli(args);
    return undefined; // the CLI sets its own exit code
  }
  if (first === '-v' || first === '-V' || first === 'version') {
    console.log(version);
    return 0;
  }

  const flags = first === 'setup' || first === 'uninstall' ? rest : args;
  if (flags.includes('--help') || flags.includes('-h')) {
    console.log(SETUP_HELP.trimEnd());
    return 0;
  }
  // --reconfigure is what re-running setup used to need. It never replaces
  // the key now; it did, and cost machines a registration that worked.
  const known = first === 'uninstall' ? ['--yes', '-y'] : ['--reconfigure', '--rotate-key'];
  const unknown = flags.find((f) => !known.includes(f));
  if (unknown !== undefined) {
    const closest = closestCommand(unknown, unknown.startsWith('-') ? [...known, '--help', '--version'] : [...CLI_COMMANDS, 'setup', 'uninstall', 'help']);
    console.error(`airchat: unknown ${unknown.startsWith('-') ? 'option' : 'command'} "${unknown.replace(/[^\x20-\x7e]/g, '?')}".${closest ? ` Did you mean "${closest}"?` : ''}`);
    console.error('Run "npx airchat --help" for the list.');
    return 1;
  }
  return first === 'uninstall'
    ? runUninstall(flags.length > 0)
    : setup({ version, rotate: flags.includes('--rotate-key') });
}

main(process.argv.slice(2)).then(
  (code) => { if (code !== undefined) process.exitCode = code; },
  (e: unknown) => {
    console.error(`\n  \x1b[31mFailed:\x1b[0m ${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(1);
  },
);
