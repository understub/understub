import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ConfigError, parseConfig } from '../src/config.ts';
import { generate } from '../src/generate.ts';
import { inferTemplate, matchTemplate } from '../src/paths.ts';
import { createScrubber } from '../src/scrub.ts';
import { emptyShape, findLinks, observe, toSchema } from '../src/shape.ts';
import type { Json } from '../src/util.ts';

const learn = (...samples: Json[]) => {
  const s = emptyShape();
  for (const x of samples) observe(s, x);
  return toSchema(s);
};

test('path templates', () => {
  assert.equal(inferTemplate('/orders/42/items/7').template, '/orders/{orderId}/items/{itemId}');
  assert.equal(inferTemplate('/categories/ORD-9').template, '/categories/{categoryId}');
  assert.equal(inferTemplate('/v1/orders/recent').template, '/v1/orders/recent');
  assert.equal(inferTemplate('/users/ada', ['/users/{username}']).params.username, 'ada');
  assert.equal(matchTemplate('/a/me', ['/a/{id}', '/a/me'])?.template, '/a/me');
});

test('links path parameters to body fields', () => {
  assert.deepEqual(findLinks({ data: { id: 42, qty: 42 } }, '42'), ['data.id']);
  assert.deepEqual(findLinks([{ orderId: 'a' }, { orderId: 'a' }], 'a'), ['*.orderId']);
  assert.deepEqual(findLinks([{ id: 'a' }, { id: 'b' }], 'a'), []);
});

test('learned data keeps types, ID style, optional fields and unique IDs', () => {
  const schema = learn(
    [{ id: 'ORD-1042', n: 5, note: 'x' }, { id: 'ORD-1043', n: 9 }],
    [{ id: 'ORD-1044', n: 7, note: null }, { id: 'ORD-1045', n: 6 }, { id: 'ORD-1046', n: 6 }],
  );
  const notes = new Set<string>();
  for (let seed = 0; seed < 100; seed++) {
    const items = generate(schema, { seed }) as any[];
    assert.ok(items.length >= 2 && items.length <= 3);
    assert.equal(new Set(items.map((x) => x.id)).size, items.length);
    for (const x of items) {
      assert.match(x.id, /^ORD-\d{4}$/);
      assert.ok(Number.isInteger(x.n) && x.n >= 5 && x.n <= 9);
      notes.add('note' in x ? String(x.note) : 'absent');
    }
  }
  assert.deepEqual([...notes].sort(), ['absent', 'null', 'x']);
});

test('objects keyed by ID are learned as dictionaries', () => {
  const schema = learn({ '101': { a: 1 }, '102': { a: 2 } });
  assert.deepEqual(Object.keys(schema.properties), []);
  assert.deepEqual(Object.keys(generate(schema, { seed: 1 }) as object), ['101', '102']);
});

test('awkward field names are safe', () => {
  const v = JSON.parse('{"constructor":1,"toString":"a","__proto__":{"polluted":true}}');
  const out = generate(learn(v), { seed: 1 }) as any;
  assert.deepEqual([out.constructor, out.toString], [1, 'a']);
  assert.equal(({} as any).polluted, undefined);
});

test('pagination always ends', () => {
  const schema = { type: 'object', properties: { hasMore: { type: 'boolean' }, nextCursor: { type: ['string', 'null'] } } };
  assert.deepEqual(generate(schema, { seed: 3 }), { hasMore: false, nextCursor: null });
});

test('recursive and combined schemas', () => {
  const doc = {
    defs: {
      Node: { type: 'object', required: ['id'], properties: { id: { type: 'integer' }, children: { type: 'array', items: { $ref: '#/defs/Node' } }, next: { $ref: '#/defs/Node' } } },
      Loop: { $ref: '#/defs/Loop' },
    },
  };
  assert.ok(JSON.stringify(generate({ $ref: '#/defs/Node' }, { seed: 1, doc })).length < 20_000);
  assert.equal(generate({ $ref: '#/defs/Loop' }, { seed: 1, doc }), null);
  const both = generate({ allOf: [{ type: 'object', properties: { a: { type: 'integer' } } }, { properties: { b: { const: 'x' } } }] }, { seed: 1 }) as any;
  assert.ok(Number.isInteger(both.a));
  assert.equal(both.b, 'x');
  for (let seed = 0; seed < 20; seed++) {
    assert.ok(['a', 'b'].includes(generate({ oneOf: [{ const: 'a' }, { const: 'b' }, { type: 'null' }] }, { seed }) as string));
    const n = generate({ type: 'number', minimum: 0, exclusiveMinimum: true, maximum: 1 }, { seed }) as number;
    assert.ok(n > 0 && n <= 1);
    assert.match(generate({ type: 'string', pattern: '^[A-Z]{3}-\\d{2}$' }, { seed }) as string, /^[A-Z]{3}-\d{2}$/);
  }
});

test('scrubbing', () => {
  const s = createScrubber(['iban']);
  assert.deepEqual(
    s.json({ access_token: 'a', nested: { clientSecret: 'b', IBAN: 'c' }, nextPageToken: 'd', hasPassword: true, tokenCount: 3, url: 'https://x.io/f?a=1&token=zzz' }),
    { access_token: '[redacted]', nested: { clientSecret: '[redacted]', IBAN: '[redacted]' }, nextPageToken: 'd', hasPassword: true, tokenCount: 3, url: 'https://x.io/f?a=1&token=[redacted]' },
  );
});

test('config mistakes are explained', () => {
  const bad = (services: unknown, re: RegExp) =>
    assert.throws(() => parseConfig({ services }, '/'), (e) => e instanceof ConfigError && re.test(e.message));
  bad({ a: { mode: 'auto' } }, /"target" is required/);
  bad({ a: { target: 'http://x', timeout: 'soon' } }, /expected a duration/);
  bad({ a: { target: 'http://x', tiemout: '3s' } }, /unknown setting "tiemout"/);
  bad({ '../a': { mode: 'mock' } }, /letters, digits/);
});

test('synthetic contact details can never reach a real person', () => {
  const properties = { email: { type: 'string', format: 'email' }, contactEmail: { type: 'string' }, phone: { type: 'string' }, host: { type: 'string', format: 'hostname' } };
  for (let seed = 0; seed < 50; seed++) {
    const v = generate({ type: 'object', properties }, { seed }) as any;
    assert.match(v.email, /@example\.(com|net|org)$/);
    assert.match(v.contactEmail, /@example\.(com|net|org)$/);
    assert.match(v.phone, /^\+155555501\d\d$/);
    assert.match(v.host, /\.example\.com$/);
  }
});

test('the deployment files use the version that is being released', () => {
  const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
  for (const file of ['compose.yaml', 'deploy/kubernetes.yaml']) {
    assert.ok(readFileSync(file, 'utf8').includes(`ghcr.io/understub/understub:${version}\n`), `${file} should use ${version}`);
  }
});
