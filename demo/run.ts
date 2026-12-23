// Starts an unreliable fake service and Understub in front of it, for trying things by hand.
import http from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseConfig } from '../src/config.ts';
import { createUnderstub } from '../src/proxy.ts';

let down = false;
const orders = [1042, 1043, 1044].map((n, i) => ({
  id: `ORD-${n}`, status: ['pending', 'shipped', 'delivered'][i], total: 19.9 * (i + 1), createdAt: `2026-12-0${i + 1}T10:00:00Z`,
}));
http.createServer((req, res) => {
  if (req.url === '/toggle') {
    down = !down;
    return void res.end(`orders service is now ${down ? 'DOWN' : 'UP'}\n`);
  }
  const send = (status: number, body: unknown) =>
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  if (down) return void send(503, { error: 'unavailable' });
  if (req.url === '/orders') return void send(200, orders);
  const order = orders.find((o) => req.url === `/orders/${o.id}`);
  return void (order ? send(200, order) : send(404, { error: 'not found' }));
}).listen(4011, '127.0.0.1');

const app = createUnderstub(parseConfig({
  port: 4010,
  dataDir: mkdtempSync(join(tmpdir(), 'understub-demo-')),
  services: {
    shop: { target: 'http://127.0.0.1:4011', retryEvery: '3s' },
    billing: { mode: 'mock', openapi: 'invoices.yaml' },
  },
}, import.meta.dirname));
app.server.listen(4010, '127.0.0.1', () => console.log(`Try these in another terminal:
  curl -i localhost:4010/shop/orders            live, and recorded
  curl -i localhost:4010/shop/orders/ORD-1042   live, and its shape is learned
  curl localhost:4011/toggle                    take the service down (or back up)
  curl -i localhost:4010/shop/orders            recorded response
  curl -i localhost:4010/shop/orders/ORD-7777   synthetic order
  curl -i localhost:4010/billing/invoices       from an OpenAPI spec, no backend at all
  curl localhost:4010/__understub/status
`));
