import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { asset as build, head, MIGRATIONS, project, script, sixConfig, source } from './hub.mjs';

const root = mkdtempSync(join(tmpdir(), 'sliccy-hub-test-'));
after(() => rmSync(root, { recursive: true, force: true }));
const six = source(['v6.999.0', 'v6.999.1', 'v6.999.2']);
after(() => rmSync(six, { recursive: true, force: true }));
const asset = (dir, options = {}) => build(dir, { commit: head(six), ...options });

let count = 0;
function fresh() {
  count += 1;
  return {
    dir: project(mkdtempSync(join(root, `project-${count}-`))),
    out: mkdtempSync(join(root, `asset-${count}-`)),
  };
}

const environment = (extra) => ({ ...process.env, SLICCY_AI_HUB_SOURCE: six, ...extra });

function hub(dir, args, extra = {}) {
  const run = spawnSync('node', [script, ...args], {
    cwd: dir,
    encoding: 'utf8',
    env: environment(extra),
  });
  return { status: run.status, output: `${run.stdout}${run.stderr}` };
}

function hubAsync(dir, args, extra = {}) {
  return new Promise((resolve) => {
    const child = spawn('node', [script, ...args], { cwd: dir, env: environment(extra) });
    let output = '';
    child.stdout.on('data', (chunk) => {
      output += chunk;
    });
    child.stderr.on('data', (chunk) => {
      output += chunk;
    });
    child.on('close', (status) => resolve({ status, output }));
  });
}

const json = (file) => JSON.parse(readFileSync(file, 'utf8'));
const ok = (run) => assert.equal(run.status, 0, run.output);
const failed = (run, pattern) => {
  assert.equal(run.status, 1, run.output);
  assert.match(run.output, pattern);
};
const flags = (dir, target) => {
  const config = json(join(dir, 'hub', 'wrangler.json'));
  return (target === 'production' ? config : config.env[target]).vars.FEATURE_FLAGS.base;
};

test('vendor finds the bundle, the UI and the config in the release asset, pins them, and the check passes', () => {
  const { dir, out } = fresh();
  const vendored = hub(dir, ['vendor', 'v6.999.0', '--file', asset(out)]);
  ok(vendored);
  assert.match(
    vendored.output,
    /it deployed slicc-tray-hub as six-prod(, built with wrangler [\d.]+, not [\d.]+)?; digest [0-9a-f]{64}/
  );
  const lock = json(join(dir, 'hub', 'vendor.json'));
  assert.equal(lock.release, 'v6.999.0');
  assert.match(lock.commit, /^[0-9a-f]{40}$/);
  assert.match(lock.asset.sha256, /^[0-9a-f]{64}$/);
  assert.match(lock.asset.sums, /^[0-9a-f]{64}$/);
  assert.deepEqual(
    { ...lock.asset, sha256: 'x', sums: 'x' },
    {
      name: 'slicc-tray-hub-6.999.0.tgz',
      sha256: 'x',
      sums: 'x',
      config: 'wrangler.jsonc',
      main: 'hub/index.js',
      assets: 'ui',
      gate: 'deploy',
      deployed: true,
      versionId: 'six-prod',
      wrangler: '4.168.0',
    }
  );
  const config = json(join(dir, 'hub', 'wrangler.json'));
  assert.equal(config.$schema, '../node_modules/wrangler/config-schema.json');
  assert.equal(config.main, 'vendor/hub/index.js');
  assert.equal(config.no_bundle, true);
  assert.equal(config.find_additional_modules, false);
  assert.equal(config.account_id, '155ec15a52a18a14801e04b019da5e5a');
  assert.equal(config.assets.directory, 'vendor/ui');
  assert.equal(config.env.staging.assets.directory, 'vendor/ui');
  assert.equal(config.compatibility_date, '2026-03-11');
  assert.deepEqual(config.migrations, MIGRATIONS);
  assert.match(readFileSync(join(dir, 'hub', 'vendor', 'ui', 'index.html'), 'utf8'), /app/);
  assert.deepEqual(json(join(dir, 'hub', 'deploy.json')), { staging: null, production: null });
  const checked = hub(dir, ['check']);
  ok(checked);
  assert.match(checked.output, /check: PASS v6\.999\.0/);
});

async function serve(files) {
  const server = createServer((request, response) => {
    const body = files[request.url];
    response.writeHead(body ? 200 : 404);
    response.end(body ?? '');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  after(() => server.close());
  return { SLICCY_AI_HUB_RELEASES: `http://127.0.0.1:${server.address().port}` };
}

const listing = (bytes, fileName = 'slicc-tray-hub-6.999.0.tgz') =>
  JSON.stringify({
    version: '6.999.0',
    hubBundle: { fileName, sha256: createHash('sha256').update(bytes).digest('hex') },
  });

test('vendor downloads the asset only if the release lists it in release-artifacts.json', async () => {
  const { dir, out } = fresh();
  const bytes = readFileSync(asset(out));
  const files = {
    '/v6.999.0/slicc-tray-hub-6.999.0.tgz': bytes,
    '/v6.999.0/release-artifacts.json': listing(bytes),
  };
  const releases = await serve(files);
  ok(await hubAsync(dir, ['vendor', 'v6.999.0'], releases));
  ok(hub(dir, ['check']));
  files['/v6.999.0/release-artifacts.json'] = listing(Buffer.from('other'));
  failed(await hubAsync(dir, ['vendor', 'v6.999.0'], releases), /release-artifacts\.json lists/);
});

test('fetch rebuilds hub/vendor from the pinned release URL and refuses any other bytes', async () => {
  const { dir, out } = fresh();
  const tgz = asset(out);
  ok(hub(dir, ['vendor', 'v6.999.0', '--file', tgz]));
  rmSync(join(dir, 'hub', 'vendor'), { recursive: true });
  const files = { '/v6.999.0/slicc-tray-hub-6.999.0.tgz': readFileSync(tgz) };
  const releases = await serve(files);
  ok(await hubAsync(dir, ['fetch'], releases));
  ok(hub(dir, ['check']));
  files['/v6.999.0/slicc-tray-hub-6.999.0.tgz'] = readFileSync(
    asset(mkdtempSync(join(root, 'other-')), { ui: 'other' })
  );
  failed(await hubAsync(dir, ['fetch'], releases), /has SHA-256 [0-9a-f]{64}, not [0-9a-f]{64}/);
});

test('vendor refuses an asset whose manifest is for another release, commit or Worker', () => {
  const cases = [
    [{ tag: 'v6.999.1' }, /it is for v6\.999\.1, not v6\.999\.0/],
    [{ commit: '0'.repeat(40) }, /its commit 0{40} isn't v6\.999\.0's/],
    [{ name: 'slicc-preview' }, /it names slicc-preview/],
    [{ schema: 2 }, /its schema is 2, not 1/],
    [{ deployed: false }, /deployed contradicts its gate/],
  ];
  for (const [manifest, pattern] of cases) {
    const { dir, out } = fresh();
    failed(hub(dir, ['vendor', 'v6.999.0', '--file', asset(out, { manifest })]), pattern);
  }
  const { dir, out } = fresh();
  const quiet = hub(dir, ['vendor', 'v6.999.0', '--file', asset(out, { gate: 'off' })]);
  ok(quiet);
  assert.match(quiet.output, /it deployed nothing \(gate off\)/);
  assert.equal(json(join(dir, 'hub', 'vendor.json')).asset.versionId, null);
});

test('vendor refuses an asset whose files do not match its SHA256SUMS', () => {
  const cases = [
    [
      (dir) => writeFileSync(join(dir, 'ui', 'index.html'), 'changed'),
      /ui\/index\.html doesn't match/,
    ],
    [
      (dir) => writeFileSync(join(dir, 'ui', 'extra.js'), 'x'),
      /ui\/extra\.js is not in SHA256SUMS/,
    ],
    [
      (dir) => rmSync(join(dir, 'ui', '.vite', 'manifest.json')),
      /manifest\.json is in SHA256SUMS but missing/,
    ],
  ];
  for (const [tamper, pattern] of cases) {
    const { dir, out } = fresh();
    failed(hub(dir, ['vendor', 'v6.999.0', '--file', asset(out, { tamper })]), pattern);
  }
});

test('vendor refuses a release that changes the Durable Object migrations', () => {
  const { dir, out } = fresh();
  const migrations = [...MIGRATIONS, { tag: 'v4', deleted_classes: ['WebhookHomeDurableObject'] }];
  const tgz = asset(out, { config: sixConfig({ migrations }) });
  failed(hub(dir, ['vendor', 'v6.999.0', '--file', tgz]), /step 1 deploys no migration/);
});

test('the check refuses a hub/wrangler.json that drifted from the release, and a stale hub/vendor', () => {
  const { dir, out } = fresh();
  ok(hub(dir, ['vendor', 'v6.999.0', '--file', asset(out)]));
  const file = join(dir, 'hub', 'wrangler.json');
  const config = json(file);
  writeFileSync(file, JSON.stringify({ ...config, compatibility_date: '2026-07-30' }));
  failed(hub(dir, ['check']), /beyond the planned changes, at compatibility_date/);
  ok(hub(dir, ['vendor', 'v6.999.0', '--file', asset(out)]));
  const lock = join(dir, 'hub', 'vendor.json');
  writeFileSync(lock, JSON.stringify({ ...json(lock), release: 'v6.999.1' }));
  failed(hub(dir, ['check']), /hub\/vendor was not fetched for hub\/vendor\.json/);
});

test("a re-vendor takes each environment's flags from the release and prints every change", () => {
  const { dir, out } = fresh();
  const candidate = sixConfig({
    production: { 'seven-default': 'off' },
    staging: { 'seven-default': 'on' },
  });
  ok(hub(dir, ['vendor', 'v6.999.0', '--file', asset(out, { config: candidate })]));
  assert.equal(flags(dir, 'production')['seven-default'], 'off');
  assert.equal(flags(dir, 'staging')['seven-default'], 'on');
  const final = sixConfig({
    production: { 'seven-default': 'on' },
    staging: { 'seven-default': 'on' },
  });
  const run = hub(dir, [
    'vendor',
    'v6.999.1',
    '--file',
    asset(out, { version: '6.999.1', config: final }),
  ]);
  ok(run);
  assert.match(run.output, /production flag base\/seven-default: off -> on/);
  assert.doesNotMatch(run.output, /staging flag base\/seven-default/);
  assert.equal(flags(dir, 'production')['seven-default'], 'on');
  assert.equal(flags(dir, 'staging')['seven-default'], 'on');
});

test('an override is a recorded choice: the vendor keeps and prints it, and approving needs it named', () => {
  const { dir, out } = fresh();
  const final = sixConfig({ production: { 'seven-default': 'on' } });
  ok(hub(dir, ['vendor', 'v6.999.0', '--file', asset(out, { config: final })]));
  const set = hub(dir, ['flag', 'production', 'base/seven-default', 'off']);
  ok(set);
  assert.match(
    set.output,
    /production flag base\/seven-default=off is an override; the release has on/
  );
  assert.equal(flags(dir, 'production')['seven-default'], 'off');
  ok(hub(dir, ['approve', 'staging']));
  failed(
    hub(dir, ['approve', 'production']),
    /overrides production's flags with base\/seven-default=off/
  );
  failed(
    hub(dir, ['approve', 'production', '--override', 'base/seven-default=on']),
    /approve it by naming/
  );
  ok(hub(dir, ['approve', 'production', '--override', 'base/seven-default=off']));
  assert.deepEqual(json(join(dir, 'hub', 'deploy.json')).production.overrides, [
    'base/seven-default=off',
  ]);
  const again = hub(dir, [
    'vendor',
    'v6.999.1',
    '--file',
    asset(out, { version: '6.999.1', config: final }),
  ]);
  ok(again);
  assert.match(
    again.output,
    /production flag base\/seven-default=off is an override; the release has on/
  );
  assert.equal(flags(dir, 'production')['seven-default'], 'off');
  const off = sixConfig({ production: { 'seven-default': 'off' } });
  const dropped = hub(dir, [
    'vendor',
    'v6.999.2',
    '--file',
    asset(out, { version: '6.999.2', config: off }),
  ]);
  ok(dropped);
  assert.match(dropped.output, /override base\/seven-default=off now matches the release; dropped/);
  assert.deepEqual(json(join(dir, 'hub', 'vendor.json')).flags.production, {});
  ok(hub(dir, ['flag', 'staging', 'base/memory-v2', 'on']));
  ok(hub(dir, ['flag', 'staging', 'base/memory-v2', 'default']));
  assert.deepEqual(json(join(dir, 'hub', 'vendor.json')).flags.staging, {});
});

test('approving needs a release asset, production needs staging approved for the same digest, and a re-vendor resets approvals', () => {
  const { dir, out } = fresh();
  const config = join(out, 'wrangler.jsonc');
  writeFileSync(config, sixConfig());
  ok(hub(dir, ['vendor', 'v6.999.0', '--from-config', config]));
  assert.equal(json(join(dir, 'hub', 'vendor.json')).asset, null);
  failed(hub(dir, ['approve', 'staging']), /has no slicc-tray-hub release asset/);
  failed(hub(dir, ['fetch']), /without a slicc-tray-hub release asset/);
  ok(hub(dir, ['vendor', 'v6.999.0', '--file', asset(out)]));
  failed(hub(dir, ['approve', 'production']), /approve staging for the same digest first/);
  ok(hub(dir, ['stage', 'v6.999.0', '--file', asset(out)]));
  ok(hub(dir, ['approve', 'production']));
  const approved = json(join(dir, 'hub', 'deploy.json'));
  assert.equal(approved.production.digest, approved.staging.digest);
  assert.equal(approved.production.release, 'v6.999.0');
  const next = hub(dir, ['vendor', 'v6.999.1', '--file', asset(out, { version: '6.999.1' })]);
  ok(next);
  assert.match(next.output, /the staging approval was for [0-9a-f]{12}; it is reset to null/);
  assert.deepEqual(json(join(dir, 'hub', 'deploy.json')), { staging: null, production: null });
  failed(hub(dir, ['vendor', 'v6.999.9', '--file', asset(out)]), /has no tag v6\.999\.9/);
});

test('the committed hub/ deploys six as a pre-built bundle with its name, migrations, compatibility, routes and bindings', () => {
  const committed = new URL('../../hub/', import.meta.url);
  const config = json(new URL('wrangler.json', committed));
  const staging = config.env.staging;
  assert.equal(config.name, 'slicc-tray-hub');
  assert.equal(staging.name, 'slicc-tray-hub-staging');
  assert.deepEqual(config.migrations, MIGRATIONS);
  assert.equal(config.compatibility_date, '2026-03-11');
  assert.deepEqual(config.compatibility_flags, ['nodejs_compat']);
  assert.equal(config.main, 'vendor/hub/index.js');
  assert.equal(config.no_bundle, true);
  assert.equal(config.find_additional_modules, false);
  assert.equal(config.workers_dev, true);
  assert.deepEqual(config.routes, [
    { pattern: 'www.sliccy.ai/*', zone_name: 'sliccy.ai' },
    { pattern: 'sliccy.ai/*', zone_name: 'sliccy.ai' },
  ]);
  assert.deepEqual(staging.routes, []);
  for (const part of [config, staging]) {
    assert.deepEqual(
      part.durable_objects.bindings.map((binding) => [binding.name, binding.class_name]),
      [
        ['TRAY_HUB', 'SessionTrayDurableObject'],
        ['CLOUD_SESSIONS', 'CloudSessionsDurableObject'],
        ['WEBHOOK_HOMES', 'WebhookHomeDurableObject'],
      ]
    );
    assert.equal(part.assets.directory, 'vendor/ui');
    assert.equal(part.assets.run_worker_first, true);
    assert.equal(part.assets.not_found_handling, 'single-page-application');
    assert.equal(part.version_metadata.binding, 'CF_VERSION_METADATA');
    assert.equal(part.vars.IMS_RELAY_URL, 'https://www.sliccy.ai/auth/callback');
    assert.ok(part.vars.FEATURE_FLAGS.base);
  }
  assert.deepEqual(
    config.r2_buckets.map((bucket) => bucket.bucket_name),
    ['slicc-asset-archive', 'sliccy-now-basic-storage']
  );
  assert.deepEqual(
    staging.r2_buckets.map((bucket) => bucket.bucket_name),
    ['slicc-asset-archive-staging', 'sliccy-now-basic-storage']
  );
  const own = json(new URL('../../wrangler.json', import.meta.url));
  assert.equal(config.account_id, own.account_id);
  const deploy = json(new URL('deploy.json', committed));
  assert.deepEqual(Object.keys(deploy).sort(), ['production', 'staging']);
  for (const approval of Object.values(deploy))
    assert.ok(
      approval === null ||
        (/^v\d+\.\d+\.\d+$/.test(approval.release) &&
          /^[0-9a-f]{64}$/.test(approval.digest) &&
          Array.isArray(approval.overrides))
    );
});
