import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, test } from 'node:test';
import { Miniflare } from 'miniflare';
import { manifest } from './worker.mjs';

const root = new URL('../../', import.meta.url);
const config = JSON.parse(readFileSync(new URL('wrangler.json', root)));
const [{ binding }] = config.r2_buckets;
const upstream = [];
const worker = new Miniflare({
  enableDevRegistry: false,
  workers: [
    {
      config: {
        name: config.name,
        compatibilityDate: config.compatibility_date,
        manifest: manifest(config.main),
        env: {
          [binding]: { type: 'r2' },
          [config.version_metadata.binding]: { type: 'json', value: { id: 'local' } },
          [config.services[0].binding]: {
            type: 'fetcher',
            handler: (request) => {
              upstream.push(`${request.method} ${request.url} ${request.headers.get('cookie')}`);
              return new Response('six', { status: 299, headers: { 'x-six': '1' } });
            },
          },
        },
      },
    },
  ],
});
after(() => worker.dispose());

const bucket = await worker.getR2Bucket(binding);
await bucket.put('seven/index.html', '<!doctype html><title>seven</title>');

const get = (url, init) => worker.dispatchFetch(url, { redirect: 'manual', ...init });

test('routes the root of www.sliccy.ai alone to the worker, without a wildcard', () => {
  const patterns = config.routes.map(({ pattern }) => pattern);
  assert.ok(patterns.includes('www.sliccy.ai/'));
  assert.ok(!patterns.includes('www.sliccy.ai/*'));
  assert.ok(!patterns.some((pattern) => pattern.startsWith('sliccy.ai/')));
});

test('GET and HEAD of www.sliccy.ai/ go to the BIOS at /7/, and six never sees them', async () => {
  upstream.length = 0;
  for (const method of ['GET', 'HEAD']) {
    const response = await get('https://www.sliccy.ai/', {
      method,
      headers: { cookie: 'session=1', 'sec-fetch-mode': 'navigate' },
    });
    assert.equal(response.status, 302, method);
    assert.equal(response.headers.get('location'), '/7/');
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('content-security-policy'), "frame-ancestors 'self'");
    assert.equal(response.headers.get('x-frame-options'), 'SAMEORIGIN');
    assert.equal(response.headers.get('x-sliccy-ai-version'), 'local');
    assert.equal(response.headers.get('set-cookie'), null);
    assert.equal(await response.text(), '');
  }
  const bios = await get(
    new URL((await get('https://www.sliccy.ai/')).headers.get('location'), 'https://www.sliccy.ai/')
  );
  assert.equal(bios.status, 200);
  assert.match(await bios.text(), /<title>seven<\/title>/);
  assert.deepEqual(upstream, []);
});

test('the root with a query, other methods on it, and its lookalikes stay six’s', async () => {
  upstream.length = 0;
  const cases = [
    ['GET', '/?from=six'],
    ['POST', '/'],
    ['PUT', '/'],
    ['DELETE', '/'],
    ['GET', '/index.html'],
    ['GET', '//'],
  ];
  for (const [method, path] of cases) {
    const response = await get(`https://www.sliccy.ai${path}`, {
      method,
      headers: { cookie: 'session=1' },
      body: ['POST', 'PUT'].includes(method) ? 'x' : undefined,
    });
    assert.equal(response.status, 299, `${method} ${path}`);
    assert.equal(response.headers.get('x-six'), '1');
    assert.equal(await response.text(), 'six');
    assert.equal(upstream.at(-1), `${method} https://www.sliccy.ai${path} session=1`);
  }
});

test('the root stays what it was on every other host', async () => {
  const seven = await get('https://seven.sliccy.ai/');
  assert.equal(seven.status, 200);
  assert.match(await seven.text(), /<title>seven<\/title>/);
  const nobody = await get('https://nobody.sliccy.ai/');
  assert.equal(nobody.status, 404);
  await nobody.arrayBuffer();
});
