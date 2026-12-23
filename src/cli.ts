#!/usr/bin/env node
import { existsSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { ConfigError, loadConfig } from './config.ts';
import { createUnderstub } from './proxy.ts';

const HELP = `understub: a stand-in for flaky or unfinished APIs

  understub init                 create understub.yaml
  understub start [options]      run the proxy

  -c, --config <file>   config file (default: understub.yaml)
  -p, --port <port>     override the port
      --host <host>     override the host (use 0.0.0.0 in a container)
`;

const SAMPLE = `# Point your app at http://localhost:4010/<service name> instead of the real service.
port: 4010

services:
  orders:
    target: https://orders.staging.example.com   # \${ENV_VARS} work here
    mode: auto            # auto: live, mocked during outages | live | mock
    timeout: 3s
    # failures: 3         # failures in a row before the service counts as down
    # retryEvery: 10s     # how often to test whether it is back
    # vary: [x-tenant-id] # headers that change the response
    # paths: ["/users/{username}"] # IDs that do not look like IDs

  # invoices:             # not built yet
  #   mode: mock
  #   openapi: ./specs/invoices.yaml

# cors: [https://app.staging.example.com]  # browser origins besides localhost
# redact: [iban]          # extra fields to remove from recordings
`;

function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      config: { type: 'string', short: 'c', default: 'understub.yaml' },
      port: { type: 'string', short: 'p' },
      host: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  const command = positionals[0];
  if (values.help || !command) return void console.log(HELP);

  if (command === 'init') {
    if (existsSync(values.config)) throw new ConfigError(`${values.config} already exists`);
    writeFileSync(values.config, SAMPLE);
    return void console.log(`Created ${values.config}. Edit it, then run "understub start".`);
  }
  if (command !== 'start') throw new ConfigError(`unknown command "${command}"\n\n${HELP}`);

  const config = loadConfig(values.config);
  if (values.host) config.host = values.host;
  if (values.port) {
    config.port = Number(values.port);
    if (!Number.isInteger(config.port) || config.port < 0 || config.port > 65535) throw new ConfigError(`invalid port "${values.port}"`);
  }
  const app = createUnderstub(config);
  app.server.on('error', (e) => {
    console.error(`understub: ${e.message}`);
    process.exit(1);
  });
  app.server.listen(config.port, config.host, () => {
    const a = app.server.address() as { port: number };
    console.log(`understub listening on http://${config.host}:${a.port}`);
    for (const s of config.services) console.log(`  ${s.prefix || '/'} -> ${s.target?.href ?? '(no target)'} [${s.mode}]`);
  });
  for (const sig of ['SIGINT', 'SIGTERM'] as const) process.once(sig, () => void app.close().then(() => process.exit(0)));
}

try {
  main();
} catch (e) {
  const known = e instanceof ConfigError || String((e as any)?.code).startsWith('ERR_PARSE_ARGS');
  console.error(known ? `understub: ${(e as Error).message}` : e);
  process.exit(1);
}
