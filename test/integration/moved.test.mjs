import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, test } from 'node:test';
import { Miniflare } from 'miniflare';
import { manifest } from './worker.mjs';

const root = new URL('../../', import.meta.url);
const config = JSON.parse(readFileSync(new URL('wrangler.json', root)));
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
          [config.r2_buckets[0].binding]: { type: 'r2' },
          [config.version_metadata.binding]: { type: 'json', value: { id: 'local' } },
          [config.services[0].binding]: {
            type: 'fetcher',
            handler: async (request) => {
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

const MOVED = {
  '/download/slicc.dmg': 'https://www.sliccy.ai/download/sliccy.dmg',
  '/install-cli': 'https://get.sliccy.ai/slicc',
  '/install-cli.ps1': 'https://get.sliccy.ai/slicc.ps1',
};

test('routes the moved paths on www.sliccy.ai only, with a wildcard for their query strings', () => {
  const patterns = config.routes.map(({ pattern }) => pattern);
  assert.ok(patterns.includes('www.sliccy.ai/download/slicc.dmg*'));
  assert.ok(patterns.includes('www.sliccy.ai/install-cli*'));
  assert.ok(!patterns.some((pattern) => pattern.startsWith('sliccy.ai/')));
});

test('GET and HEAD of each moved path redirect to its new home, and six never sees them', async () => {
  upstream.length = 0;
  for (const [path, location] of Object.entries(MOVED)) {
    for (const method of ['GET', 'HEAD']) {
      const response = await worker.dispatchFetch(`https://www.sliccy.ai${path}?from=old`, {
        method,
        redirect: 'manual',
        headers: { cookie: 'session=1' },
      });
      assert.equal(response.status, 302, `${method} ${path}`);
      assert.equal(response.headers.get('location'), location);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
      assert.equal(response.headers.get('content-security-policy'), "frame-ancestors 'none'");
      assert.equal(response.headers.get('x-frame-options'), 'DENY');
      assert.equal(response.headers.get('x-sliccy-ai-version'), 'local');
      assert.equal(response.headers.get('set-cookie'), null);
      assert.equal(await response.text(), '');
    }
  }
  assert.deepEqual(upstream, []);
});

test('other methods on a moved path, and every lookalike, still go to six unchanged', async () => {
  upstream.length = 0;
  const cases = [
    ['POST', '/install-cli'],
    ['PUT', '/download/slicc.dmg'],
    ['DELETE', '/install-cli.ps1'],
    ['GET', '/download/slicc.dmg.extra'],
    ['GET', '/download/slicc.dmg/other'],
    ['GET', '/install-cli/'],
    ['GET', '/install-cli.sh'],
    ['GET', '/install-cli.ps1x'],
    ['GET', '/install-cli2'],
    ['GET', '/Install-cli'],
  ];
  for (const [method, path] of cases) {
    const response = await worker.dispatchFetch(`https://www.sliccy.ai${path}?keep=1`, {
      method,
      redirect: 'manual',
      headers: { cookie: 'session=1' },
      body: ['POST', 'PUT'].includes(method) ? 'x' : undefined,
    });
    assert.equal(response.status, 299, `${method} ${path}`);
    assert.equal(response.headers.get('x-six'), '1');
    assert.equal(await response.text(), 'six');
    assert.equal(upstream.at(-1), `${method} https://www.sliccy.ai${path}?keep=1 session=1`);
  }
});

test('the moved paths stay what they were on every other host', async () => {
  for (const path of Object.keys(MOVED)) {
    const response = await worker.dispatchFetch(`https://seven.sliccy.ai${path}`, {
      redirect: 'manual',
    });
    assert.equal(response.status, 404);
    await response.arrayBuffer();
  }
});
