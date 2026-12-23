import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, test } from 'node:test';
import { Miniflare } from 'miniflare';
import { manifest } from './worker.mjs';

const root = new URL('../../', import.meta.url);
const config = JSON.parse(readFileSync(new URL('wrangler.json', root)));
const [{ binding }] = config.r2_buckets;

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
            handler: (request) =>
              request.url.endsWith('.otf')
                ? new Response('OTTO', { headers: { 'content-type': 'font/otf' } })
                : new Response('six', { headers: { 'content-type': 'text/html' } }),
          },
        },
      },
    },
  ],
});
after(() => worker.dispose());

const bucket = await worker.getR2Bucket(binding);
await bucket.put('seven/index.html', '<!doctype html><title>seven</title>');
await bucket.put('seven/bios.js', 'export {};');
await bucket.put('branches/feat-shell/index.html', '<!doctype html><title>branch</title>');
await bucket.put('branches/feat-shell.json', '{"branch":"feat/shell","files":[]}');
await bucket.put('vault/main/index.html', '<!doctype html><title>vault</title>');

async function frames(url, init) {
  const response = await worker.dispatchFetch(url, { redirect: 'manual', ...init });
  await response.arrayBuffer();
  return {
    status: response.status,
    csp: response.headers.get('content-security-policy'),
    xfo: response.headers.get('x-frame-options'),
  };
}

const self = (status) => ({ status, csp: "frame-ancestors 'self'", xfo: 'SAMEORIGIN' });
const none = (status) => ({ status, csp: "frame-ancestors 'none'", xfo: 'DENY' });

test('seven and its previews send frame headers on every answer they make', async () => {
  assert.deepEqual(await frames('https://seven.sliccy.ai/'), self(200));
  assert.deepEqual(await frames('https://seven.sliccy.ai/does-not-exist'), self(404));
  assert.deepEqual(await frames('https://feat-shell.sliccy.ai/does-not-exist'), self(404));
  assert.deepEqual(await frames('https://nobody.sliccy.ai/'), self(404));
  assert.deepEqual(
    await frames('https://seven.sliccy.ai/', { method: 'POST', body: 'x' }),
    self(405)
  );
  assert.deepEqual(await frames('https://seven.sliccy.ai/bios.js'), self(200));
  const { headers } = await worker.dispatchFetch('https://seven.sliccy.ai/bios.js');
  const etag = headers.get('etag');
  assert.deepEqual(
    await frames('https://seven.sliccy.ai/bios.js', { headers: { 'if-none-match': etag } }),
    self(304)
  );
  assert.deepEqual(
    await frames('https://seven.sliccy.ai/bios.js', { headers: { 'if-match': '"none"' } }),
    self(412)
  );
  assert.deepEqual(await frames('https://seven.sliccy.ai/api/publish/manifest'), self(401));
  assert.deepEqual(await frames('https://seven.sliccy.ai/fonts/not-a-font.css'), self(404));
  assert.deepEqual(await frames('https://feat-shell.sliccy.ai/fonts/not-a-font.css'), self(404));
});

test('seven on www.sliccy.ai sends frame headers on every answer it makes, and six’s answers pass through untouched', async () => {
  assert.deepEqual(await frames('https://www.sliccy.ai/7/does-not-exist'), self(404));
  assert.deepEqual(await frames('https://www.sliccy.ai/7/bios.js'), self(200));
  assert.deepEqual(await frames('https://www.sliccy.ai/7'), self(301));
  assert.deepEqual(await frames('https://www.sliccy.ai/'), self(302));
  assert.deepEqual(await frames('https://www.sliccy.ai/os/'), self(404));
  assert.deepEqual(
    await frames('https://www.sliccy.ai/os/', { headers: { 'sec-fetch-dest': 'document' } }),
    self(302)
  );
  assert.deepEqual(
    await frames('https://www.sliccy.ai/7/', { method: 'POST', body: 'x' }),
    self(405)
  );
  const unframed = { status: 200, csp: null, xfo: null };
  assert.deepEqual(await frames('https://www.sliccy.ai/status'), unframed);
});

async function ancestors(url, init) {
  const response = await worker.dispatchFetch(url, { redirect: 'manual', ...init });
  await response.arrayBuffer();
  const csp = response.headers.get('content-security-policy') ?? '';
  return [response.status, csp.split('; ').filter((part) => part.startsWith('frame-ancestors '))];
}

test('the vault hosts name exactly their embedders in frame-ancestors on every answer they make', async () => {
  const main = ['frame-ancestors https://seven.sliccy.ai https://www.sliccy.ai'];
  const { headers } = await worker.dispatchFetch('https://vault.sliccy.ai/');
  assert.deepEqual(await ancestors('https://vault.sliccy.ai/'), [200, main]);
  assert.deepEqual(await ancestors('https://vault.sliccy.ai/', { method: 'HEAD' }), [200, main]);
  assert.deepEqual(await ancestors('https://vault.sliccy.ai/missing'), [404, main]);
  assert.deepEqual(await ancestors('https://vault.sliccy.ai/', { method: 'POST', body: 'x' }), [
    405,
    main,
  ]);
  assert.deepEqual(
    await ancestors('https://vault.sliccy.ai/', {
      headers: { 'if-none-match': headers.get('etag') },
    }),
    [304, main]
  );
  assert.deepEqual(await ancestors('https://vault.sliccy.ai/embedders.json'), [200, main]);
  const preview = [
    'frame-ancestors https://feat-shell.sliccy.ai http://localhost:* http://127.0.0.1:*',
  ];
  for (const host of ['vault-preview', 'vault-some-branch']) {
    assert.deepEqual(await ancestors(`https://${host}.sliccy.ai/missing`), [404, preview]);
    assert.deepEqual(await ancestors(`https://${host}.sliccy.ai/embedders.json`), [200, preview]);
  }
});

test('get.sliccy.ai and mcpcat.sliccy.ai refuse to be framed on every answer', async () => {
  assert.deepEqual(await frames('https://get.sliccy.ai/'), none(200));
  assert.deepEqual(await frames('https://get.sliccy.ai/slicc'), none(302));
  assert.deepEqual(await frames('https://get.sliccy.ai/slicc.ps1'), none(200));
  assert.deepEqual(await frames('https://get.sliccy.ai/nothing.ps1'), none(404));
  assert.deepEqual(await frames('https://get.sliccy.ai/nothing'), none(404));
  assert.deepEqual(
    await frames('https://get.sliccy.ai/', { method: 'POST', body: 'x' }),
    none(405)
  );
  assert.deepEqual(await frames('https://mcpcat.sliccy.ai/oauth/client.json'), none(200));
  assert.deepEqual(await frames('https://mcpcat.sliccy.ai/'), none(404));
});

test('ntfy.sliccy.ai refuses to be framed on every answer', async () => {
  assert.deepEqual(await frames('https://ntfy.sliccy.ai/'), none(200));
  assert.deepEqual(await frames('https://ntfy.sliccy.ai/v1/health'), none(200));
  assert.deepEqual(await frames('https://ntfy.sliccy.ai/v1/config'), none(200));
  assert.deepEqual(await frames('https://ntfy.sliccy.ai/topic/json'), none(401));
  assert.deepEqual(await frames('https://ntfy.sliccy.ai/', { method: 'OPTIONS' }), none(204));
});

test('echo.sliccy.ai refuses to be framed, and its WebSocket upgrade gets no headers', async () => {
  assert.deepEqual(await frames('https://echo.sliccy.ai/'), none(426));
  assert.deepEqual(await frames('https://echo.sliccy.ai/nothing'), none(404));
  const upgrade = await worker.dispatchFetch('https://echo.sliccy.ai/', {
    headers: { upgrade: 'websocket' },
  });
  assert.equal(upgrade.status, 101);
  upgrade.webSocket.accept();
  upgrade.webSocket.close();
  assert.deepEqual(
    [...upgrade.headers.keys()].filter((name) => /frame|security|version/.test(name)),
    []
  );
});

test('fonts on seven and its previews refuse to be framed; a miss stays seven’s 404', async () => {
  const font = '/fonts/AdobeClean-Regular.otf';
  assert.deepEqual(await frames(`https://seven.sliccy.ai${font}`), none(200));
  assert.deepEqual(await frames(`https://seven.sliccy.ai${font}`, { method: 'HEAD' }), none(200));
  assert.deepEqual(await frames(`https://feat-shell.sliccy.ai${font}`), none(200));
  assert.deepEqual(await frames('https://seven.sliccy.ai/fonts/not-a-font.css'), self(404));
  assert.deepEqual(await frames('https://feat-shell.sliccy.ai/fonts/not-a-font.css'), self(404));
});

test('the other answers keep the policies they had', async () => {
  assert.deepEqual(await frames('https://www.sliccy.ai/status'), {
    status: 200,
    csp: null,
    xfo: null,
  });
  assert.deepEqual(await frames('https://seven.sliccy.ai/'), self(200));
  assert.deepEqual(await frames('https://feat-shell.sliccy.ai/'), self(200));
  assert.deepEqual(await frames('https://seven.sliccy.ai/tray', { method: 'POST' }), self(200));
  assert.deepEqual(await frames('https://www.sliccy.ai/7/tray', { method: 'POST' }), self(200));
  const production = 'frame-ancestors https://seven.sliccy.ai https://www.sliccy.ai';
  const preview =
    'frame-ancestors https://feat-shell.sliccy.ai http://localhost:* http://127.0.0.1:*';
  for (const [url, status, ancestors] of [
    ['https://vault.sliccy.ai/', 200, production],
    ['https://vault.sliccy.ai/nothing', 404, production],
    ['https://vault-preview.sliccy.ai/', 200, preview],
  ]) {
    const { status: answered, csp, xfo } = await frames(url);
    assert.equal(answered, status);
    assert.equal(xfo, null);
    assert.ok(csp.endsWith(`; ${ancestors}`), csp);
    assert.equal(csp.match(/frame-ancestors/g).length, 1);
  }
});
