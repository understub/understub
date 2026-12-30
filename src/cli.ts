#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { ConfigError, loadConfig, type Config } from './config.ts';
import { direct, fetchEndpoints, findUncovered, patternsNeeded, scenariosFrom, throughUnderstub, writeScenarios } from './failstage.ts';
import { purge } from './purge.ts';
import { createUnderstub } from './proxy.ts';
import { createScrubber } from './scrub.ts';
import { openStores } from './shared.ts';
import { importHar, pull, type Tally } from './share.ts';

const HELP = `understub: a stand-in for flaky or unfinished APIs

  understub init                 create understub.yaml
  understub start                run the proxy; its status page is at /__understub
  understub import <file.har>    learn from a browser session saved as a HAR file
  understub pull <url>           copy recordings from another Understub
  understub purge <service>      preview stored data, add --apply to delete (stop all instances first)
  understub changes              list how live APIs changed (--fail: exit with 1 if any did)

  understub failstage scenarios  turn real outages into scenarios in failstage.json
  understub failstage coverage   list endpoints that pages use but nothing can stand in for

  -c, --config <file>   config file (default: understub.yaml)
  -p, --port <port>     override the port
      --host <host>     override the host (use 0.0.0.0 in a container)
      --token <token>   for pull (default: UNDERSTUB_TOKEN, or the config's token)
      --url <origin>    for failstage: where pages reach Understub (default: http://localhost:<port>)
      --direct          for failstage: pages call the services themselves
      --out <file>      for failstage scenarios (default: failstage.json)

Failstage coverage reads FAILSTAGE_URL and FAILSTAGE_TOKEN.
`;

const SAMPLE = `# Point your app at http://localhost:4010/<service name> instead of the real service.
# Status page: http://localhost:4010/__understub
port: 4010

services:
  orders:
    target: https://orders.staging.example.com   # \${ENV_VARS} work here
    mode: auto            # auto: live, mocked during outages | live | mock
    timeout: 3s
    # failures: 3         # failures in a row before the service counts as down
    # retryEvery: 10s     # how often to test whether it is back
    # writes: remember    # remember, fake or reject mocked writes
    # passthrough: [/auth, /session]  # live only, never recorded
    # maxAge: 7d          # stop replaying older recordings
    # strictVary: true    # require every vary value, disable learning from live data
    # vary: [x-tenant-id] # headers that change the response; see the README for users and countries
    # paths: ["/users/{username}"] # IDs that do not look like IDs

  # invoices:             # not built yet
  #   mode: mock
  #   openapi: ./specs/invoices.yaml

# token: \${UNDERSTUB_TOKEN}  # needed to switch modes or share recordings from other machines
# cors: [https://app.staging.example.com]  # browser origins besides localhost
# redact: [iban]          # extra fields to remove from recordings
# optionalHints: true     # tell Failstage which fields are really optional
`;

const isRunning = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
};

/** Two processes writing the same recordings would undo each other's work. */
function lock(config: Config): void {
  const file = join(config.dataDir, '.lock');
  mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  if (existsSync(file)) {
    const [pid, host] = readFileSync(file, 'utf8').split(' ');
    if (host === hostname() && Number(pid) !== process.pid && isRunning(Number(pid))) {
      throw new ConfigError(`another understub (process ${pid}) is using ${config.dataDir}; stop it first`);
    }
  }
  writeFileSync(file, `${process.pid} ${hostname()}`);
  process.once('exit', () => rmSync(file, { force: true }));
}

const report = (t: Tally, verb: string) => {
  console.log(`${verb} ${t.recordings} response(s); ${t.endpoints} new or better known endpoint(s).`);
  for (const [why, n] of Object.entries(t.skipped)) console.log(`  skipped ${n}: ${why}`);
};

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      config: { type: 'string', short: 'c', default: 'understub.yaml' },
      port: { type: 'string', short: 'p' },
      host: { type: 'string' },
      token: { type: 'string' },
      url: { type: 'string' },
      direct: { type: 'boolean', default: false },
      out: { type: 'string', default: 'failstage.json' },
      apply: { type: 'boolean', default: false },
      fail: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h' },
    },
  });
  const [command, argument] = positionals;
  if (values.help || !command) return void console.log(HELP);

  if (command === 'init') {
    if (existsSync(values.config)) throw new ConfigError(`${values.config} already exists`);
    writeFileSync(values.config, SAMPLE);
    return void console.log(`Created ${values.config}. Edit it, then run "understub start".`);
  }
  if (!['start', 'import', 'pull', 'purge', 'changes', 'failstage'].includes(command)) throw new ConfigError(`unknown command "${command}"\n\n${HELP}`);

  const config = loadConfig(values.config);
  if (values.host) config.host = values.host;
  if (values.port) {
    config.port = Number(values.port);
    if (!Number.isInteger(config.port) || config.port < 0 || config.port > 65535) throw new ConfigError(`invalid port "${values.port}"`);
  }

  if (command === 'purge') {
    if (!argument || positionals.length !== 2) throw new ConfigError('usage: understub purge <service> [--apply]');
    if (!config.database) lock(config);
    const counts = await purge(config, argument, values.apply);
    console.log(`${argument} (${config.database ? 'Postgres' : config.dataDir}) ${values.apply ? 'deleted' : 'preview'}`);
    for (const [kind, n] of Object.entries(counts)) console.log(`  ${kind}: ${n}`);
    if (!values.apply) console.log('No data deleted. Stop all instances and repeat with --apply to delete.');
    return;
  }

  /** For commands that run once: these need the database, where a running Understub does without for a while. */
  const open = async () => {
    if (!config.database && (command === 'import' || command === 'pull')) lock(config);
    const stores = openStores(config, () => {});
    const { shared } = stores;
    const done = async () => {
      const problem = await shared?.close();
      if (problem) throw new Error(`database: ${problem}`);
    };
    await shared?.sync();
    if (shared && !shared.status.connected) await done();
    return { ...stores, done };
  };

  if (command === 'import' || command === 'pull') {
    if (!argument) throw new ConfigError(command === 'import' ? 'give the HAR file to import' : 'give the address of the other Understub');
    const { services, done } = await open();
    const scrub = createScrubber(config.redact);
    if (command === 'import') report(importHar(readFileSync(argument, 'utf8'), config, services, scrub), 'Imported');
    else {
      if (!URL.canParse(argument)) throw new ConfigError(`"${argument}" is not a web address`);
      const token = values.token ?? process.env.UNDERSTUB_TOKEN ?? config.token;
      const { protocol, hostname: host } = new URL(argument);
      if (token && protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(host)) {
        throw new ConfigError('use HTTPS when sending a token to a remote Understub');
      }
      report(await pull(argument, token, services, scrub), 'Copied');
    }
    for (const s of services) s.store.flush();
    return done();
  }

  if (command === 'changes') {
    const { changes: { entries }, done } = await open();
    for (const c of entries) console.log(`${c.lastSeen.slice(0, 16).replace('T', ' ')}  ${c.service}  ${c.endpoint}\n  ${c.message}`);
    if (!entries.length) console.log('No changes seen.');
    if (values.fail && entries.some((c) => c.kind !== 'new')) process.exitCode = 1;
    return done();
  }

  if (command === 'failstage') {
    if (argument !== 'scenarios' && argument !== 'coverage') throw new ConfigError('use "failstage scenarios" or "failstage coverage"');
    const { services, outages, done } = await open();
    const origin = new URL(values.url ?? `http://localhost:${config.port}`).origin;
    if (argument === 'scenarios') {
      const address = values.direct ? direct : throughUnderstub(origin);
      const scenarios = scenariosFrom(outages.entries, services, address);
      if (!scenarios.length) {
        console.log('No outages recorded yet, so there is nothing to turn into a scenario.');
        return done();
      }
      await done();
      const { added, updated } = writeScenarios(values.out, scenarios);
      console.log(`${values.out}: added ${added} scenario(s), extended ${updated}.`);
      for (const s of scenarios) console.log(`  ${s.name} (${s.targets.length} endpoint(s))`);
      const patterns = patternsNeeded(services, address);
      if (patterns.length) console.log(`\nFailstage does not recognise some of your IDs. Add this to its script tag:\n  data-routes="${patterns.join(',')}"`);
      return;
    }
    {
      const { FAILSTAGE_URL: server, FAILSTAGE_TOKEN: token } = process.env;
      if (!server || !token) throw new ConfigError('set FAILSTAGE_URL and FAILSTAGE_TOKEN');
      const { covered, uncovered } = findUncovered(await fetchEndpoints(server, token), services, origin);
      console.log(`Understub can stand in for ${covered} of the ${covered + uncovered.length} endpoints that pages use.`);
      for (const u of uncovered) {
        console.log(`\n  ${u.endpoint}\n    affects up to ${u.score} of 100 page visits; used by ${u.pages.slice(0, 5).join(', ')}`);
        console.log(`    ${u.service ? `not recorded yet for "${u.service}"` : 'not one of the configured services'}`);
      }
      if (values.fail && uncovered.length) process.exitCode = 1;
      return done();
    }
  }

  if (!config.database) lock(config);
  const app = createUnderstub(config);
  await app.ready();
  app.server.on('error', (e) => {
    console.error(`understub: ${e.message}`);
    process.exit(1);
  });
  app.server.listen(config.port, config.host, () => {
    const a = app.server.address() as { port: number };
    console.log(`understub listening on http://${config.host}:${a.port}`);
    for (const s of config.services) console.log(`  ${s.prefix || '/'} -> ${s.target?.origin ?? '(no target)'}${s.targets.size > 1 ? ` (and ${[...s.targets.keys()].slice(1).map((t) => `.${t}`).join(', ')})` : ''} [${s.mode}]`);
    console.log(`  status page: http://${config.host === '0.0.0.0' ? 'localhost' : config.host}:${a.port}/__understub`);
    if (!config.token && !/^(localhost|127\.|::1)/.test(config.host)) {
      console.log('  no "token" in the config, so modes cannot be switched and recordings cannot be shared');
    }
  });
  for (const sig of ['SIGINT', 'SIGTERM'] as const) process.once(sig, () => void app.close(8000).then(() => process.exit(0)));
}

main().catch((e: unknown) => {
  const known = e instanceof ConfigError || String((e as any)?.code).startsWith('ERR_PARSE_ARGS');
  const err = e as Error & { cause?: Error };
  console.error(`understub: ${known || !process.env.DEBUG ? err.message + (err.cause?.message ? ` (${err.cause.message})` : '') : err.stack}`);
  process.exit(1);
});
