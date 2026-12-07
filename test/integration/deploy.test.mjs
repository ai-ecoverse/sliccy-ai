import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { env } from 'node:process';
import { after, test } from 'node:test';
import { commit, initFixtureRepo } from '@ai-ecoverse/slicc-shared-web/testing';
import { asset, head, project, source } from './hub.mjs';

const script = new URL('../../scripts/deploy.mjs', import.meta.url).pathname;
const root = mkdtempSync(join(tmpdir(), 'sliccy-deploy-'));
after(() => rmSync(root, { recursive: true, force: true }));

const fake = `#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
const file = process.env.FAKE_STATE;
const state = JSON.parse(readFileSync(file, 'utf8'));
const args = process.argv.slice(2);
const out = (entry) => appendFileSync(process.env.WRANGLER_OUTPUT_FILE_PATH, JSON.stringify(entry) + '\\n');
const flag = (name) => args[args.indexOf(name) + 1];
const [command, sub] = args;
state.calls = [...(state.calls ?? []), args];
const target = args.includes('--config') ? flag('--env') || 'production' : null;
const store = target ? state.hub[target] : state;
if (command === 'deployments') {
  process.stdout.write(JSON.stringify(store.deployments.slice(-10)));
} else if (command === 'versions' && sub === 'view') {
  process.stdout.write(JSON.stringify(store.versions.find((v) => v.id === args[2]) ?? {}));
} else if (command === 'versions' && sub === 'list') {
  process.stdout.write(JSON.stringify(store.versions.slice(-10)));
} else if (command === 'deploy') {
  const id = (target ? target + '-' : 'deployed-') + store.versions.length;
  store.versions.push({ id, annotations: { 'workers/tag': flag('--tag') } });
  store.deployments.push({ id: 'deployment-' + store.deployments.length, versions: [{ version_id: id, percentage: 100 }], annotations: { 'workers/message': flag('--message') } });
  out({ type: 'deploy', version_id: id });
  const late = target ? undefined : state.inject?.shift();
  if (late) state.deployments.push(late);
} else if (command === 'versions' && sub === 'upload') {
  if (state.migration) {
    process.stderr.write(state.migration + '\\n');
    process.exit(1);
  }
  const id = 'branch-' + state.versions.length;
  state.versions.push({ id, annotations: { 'workers/tag': flag('--tag') } });
  out({ type: 'version-upload', version_id: id });
  if (state.uploadInject) state.deployments.push(state.uploadInject);
} else if (command === 'versions' && sub === 'deploy') {
  const traffic = [];
  for (let i = 2; i < args.length; i += 1) {
    if (args[i] === '--version-tag') {
      process.stderr.write('No deployable version found with tag ' + args[i + 1] + '\\n');
      process.exit(1);
    } else if (args[i] === '--message') {
      i += 1;
    } else if (args[i].includes('@')) {
      const [version_id, percentage] = args[i].split('@');
      traffic.push({ version_id, percentage: Number.parseInt(percentage, 10) });
    }
  }
  const id = 'deployment-' + state.deployments.length;
  state.deployments.push({ id, versions: traffic, annotations: { 'workers/message': flag('--message') } });
  out({ type: 'version-deploy', deployment_id: id });
  const late = state.inject?.shift();
  if (late) state.deployments.push(late);
}
writeFileSync(file, JSON.stringify(state));
`;

const liveWrites = `import { readFileSync, writeFileSync } from 'node:fs';
const file = process.env.FAKE_STATE;
const state = JSON.parse(readFileSync(file, 'utf8'));
state.deployments.push(...JSON.parse(process.env.FAKE_LIVE_WRITES ?? '[]'));
writeFileSync(file, JSON.stringify(state));
`;

const fakeFetch = `import { appendFileSync, readFileSync } from 'node:fs';
const lag = process.env.FAKE_EDGE_LAG ?? '0';
const seen = new Map();
const hosts = { 'slicc-tray-hub-staging.minivelos.workers.dev': 'staging', 'www.sliccy.ai': 'production' };
function hub(url, init, target) {
  const { pathname, origin } = new URL(url);
  const config = JSON.parse(readFileSync('hub/wrangler.json', 'utf8'));
  const part = target === 'production' ? config : config.env[target];
  if (pathname === '/status') {
    const state = JSON.parse(readFileSync(process.env.FAKE_STATE, 'utf8'));
    const version = process.env.FAKE_HUB_STALE ? 'stale' : state.hub[target].versions.at(-1).id;
    return Response.json({ service: 'slicc-tray-hub', version });
  }
  if (pathname === '/api/flags') return Response.json({ float: 'default', flags: part.vars.FEATURE_FLAGS.base });
  if (pathname === '/tray' && init.method === 'POST') return Response.json({ capabilities: { join: { url: origin + '/join/t' } } }, { status: 201 });
  return new Response(readFileSync('hub/vendor/ui' + pathname));
}
globalThis.fetch = async (url, init = {}) => {
  url = String(url);
  if (url.startsWith('https://github.com/ai-ecoverse/slicc/releases/download/')) return new Response(readFileSync(process.env.FAKE_HUB_ASSET));
  const target = hosts[new URL(url).host];
  if (target) return hub(url, init, target);
  const asked = /sliccy-ai="([^"]+)"/.exec(init.headers?.['cloudflare-workers-version-overrides'] ?? '')?.[1];
  const calls = (seen.get(url) ?? 0) + 1;
  seen.set(url, calls);
  if (process.env.FAKE_EDGE_LOG) appendFileSync(process.env.FAKE_EDGE_LOG, url + ' ' + asked + '\\n');
  const [from, count] = JSON.parse(process.env.FAKE_EDGE_STALE ?? '{}')[url] ?? [];
  const stale = calls >= from && (count === null || calls < from + count);
  const served = lag !== 'never' && calls > Number(lag) && !stale ? asked : 'stable';
  return new Response('ok', { headers: { 'x-sliccy-ai-version': served } });
};
`;
const fetchModule = join(root, 'fetch.mjs');
writeFileSync(fetchModule, fakeFetch);

let count = 0;

function setup({ tags, versions, inject = [], live = 'release-new' }) {
  count += 1;
  const dir = join(root, String(count));
  const repo = join(dir, 'repo');
  mkdirSync(repo, { recursive: true });
  initFixtureRepo(repo, { hooks: false });
  writeFileSync(join(repo, 'README'), 'fixture\n');
  execFileSync('git', ['add', 'README'], { cwd: repo });
  commit(repo, 'fixture');
  for (const tag of tags) execFileSync('git', ['tag', tag], { cwd: repo });
  const wrangler = join(dir, 'wrangler.mjs');
  writeFileSync(join(dir, 'live.mjs'), liveWrites);
  writeFileSync(wrangler, fake);
  chmodSync(wrangler, 0o755);
  const deployments = Array.from({ length: 10 }, (_, i) => ({
    id: `history-${i}`,
    versions: [{ version_id: live, percentage: 100 }],
    annotations: { 'workers/message': `post-deploy tests for ${90 + i}/merge abc${i} done` },
  }));
  const state = join(dir, 'state.json');
  writeFileSync(state, JSON.stringify({ deployments, versions, inject }));
  return { repo, wrangler, state, dir };
}

function run({ repo, wrangler, state, dir, cwd }, { mode = 'branch', ...extra } = {}) {
  const {
    GITHUB_STEP_SUMMARY: _summary,
    GITHUB_EVENT_PATH: _event,
    GITHUB_BASE_REF: _base,
    ...rest
  } = env;
  const result = spawnSync('node', [script, mode], {
    cwd: cwd ?? dir,
    encoding: 'utf8',
    env: {
      ...rest,
      FAKE_STATE: state,
      SLICCY_AI_DEPLOY_TOKEN: 'fake',
      SLICCY_AI_WRANGLER: wrangler,
      SLICCY_AI_LIVE: `node ${join(dir, 'live.mjs')}`,
      SLICCY_AI_GIT_REMOTE: repo,
      GITHUB_REF_NAME: '76/merge',
      GITHUB_REPOSITORY: 'ai-ecoverse/sliccy-ai',
      GITHUB_SHA: 'feedfacecafebeef',
      NODE_OPTIONS: `--import=${fetchModule}`,
      ...extra,
    },
  });
  const { deployments, versions, calls, hub } = JSON.parse(readFileSync(state, 'utf8'));
  return { result, latest: deployments.at(-1), deployments, versions, calls, hub };
}

const released = [
  { id: 'release-old', annotations: { 'workers/tag': 'v1.9.0' } },
  { id: 'release-new', annotations: { 'workers/tag': 'v1.10.0' } },
];

test('with the release gone from the deployment history, the newest v* tag is what ends at 100%', () => {
  const { result, latest } = run(setup({ tags: ['v1.9.0', 'v1.10.0'], versions: released }));
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(latest.versions, [{ version_id: 'release-new', percentage: 100 }]);
});

test('the branch version runs next to the newest tag, never next to an older release', () => {
  const { deployments } = run(setup({ tags: ['v1.9.0', 'v1.10.0'], versions: released }));
  const split = deployments.find((deployment) => deployment.versions.length === 2);
  assert.equal(split.versions[0].version_id, 'release-new');
  assert.equal(split.versions[1].percentage, 0);
});

test('a newest tag with no deployable version fails, and no older release is put back', () => {
  const { result, deployments } = run(
    setup({ tags: ['v1.9.0', 'v1.10.0'], versions: released.slice(0, 1), live: 'release-old' })
  );
  assert.notEqual(result.status, 0);
  assert.equal(deployments.length, 10);
  assert.match(
    result.stdout,
    /no deployable version has the tag v1\.10\.0.*wrangler versions deploy release-old@100%/
  );
});

test('a rollback by hand that left the history fails the deploy and changes no traffic', () => {
  const fixture = setup({ tags: ['v1.9.0', 'v1.10.0'], versions: released, live: 'release-old' });
  const before = JSON.parse(readFileSync(fixture.state, 'utf8'));
  const { result, deployments, versions } = run(fixture);
  assert.equal(result.status, 1);
  assert.deepEqual(deployments, before.deployments);
  assert.deepEqual(versions, before.versions);
  assert.match(
    result.stdout,
    /::error title=Deploy::release-old \(v1\.9\.0\) is at 100%, not the newest tag v1\.10\.0/
  );
  assert.match(
    result.stdout,
    /wrangler versions deploy release-old@100% -y --message "hold release-old"/
  );
});

test('a rollback by hand during the upload is the version the branch runs next to and leaves live', () => {
  const fixture = setup({ tags: ['v1.9.0', 'v1.10.0'], versions: released });
  const state = JSON.parse(readFileSync(fixture.state, 'utf8'));
  state.uploadInject = {
    id: 'rollback',
    versions: [{ version_id: 'release-old', percentage: 100 }],
    annotations: { 'workers/message': 'rollback by hand' },
  };
  writeFileSync(fixture.state, JSON.stringify(state));
  const { result, deployments } = run(fixture);
  assert.equal(result.status, 0, result.stderr);
  const split = deployments.find((deployment) => deployment.versions.length === 2);
  assert.equal(split.versions[0].version_id, 'release-old');
  assert.deepEqual(deployments.at(-1).versions, [{ version_id: 'release-old', percentage: 100 }]);
});

test('a rollback by hand that this run evicts from the history stays live', () => {
  const fixture = setup({ tags: ['v1.9.0', 'v1.10.0'], versions: released, live: 'release-old' });
  const state = JSON.parse(readFileSync(fixture.state, 'utf8'));
  state.deployments[0].annotations['workers/message'] = 'manual rollback';
  writeFileSync(fixture.state, JSON.stringify(state));
  const { result, deployments } = run(fixture);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(!deployments.slice(-10).some((deployment) => deployment.id === 'history-0'));
  assert.ok(
    deployments.slice(10).every((deployment) => deployment.versions[0].version_id === 'release-old')
  );
  assert.deepEqual(deployments.at(-1).versions, [{ version_id: 'release-old', percentage: 100 }]);
});

const staleWrites = (version) =>
  JSON.stringify(
    Array.from({ length: 10 }, (_, i) => ({
      id: `stale-${i}`,
      versions: [{ version_id: version, percentage: 100 }],
      annotations: { 'workers/message': `post-deploy tests for 77/merge abc${i} done` },
    }))
  );

test('a release that lands after the split stays live once branch writes push it out of the history', () => {
  const release = {
    id: 'release-mid-run',
    versions: [{ version_id: 'release-newer', percentage: 100 }],
    annotations: { 'workers/message': 'release v1.11.0' },
  };
  const fixture = setup({ tags: ['v1.9.0', 'v1.10.0'], versions: released, inject: [release] });
  const { result, deployments } = run(fixture, { FAKE_LIVE_WRITES: staleWrites('release-new') });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(!deployments.slice(-10).some((deployment) => deployment.id === 'release-mid-run'));
  assert.deepEqual(deployments.at(-1).versions, [{ version_id: 'release-newer', percentage: 100 }]);
});

test('a rollback by hand during the upload stays live once branch writes push it out of the history', () => {
  const fixture = setup({ tags: ['v1.9.0', 'v1.10.0'], versions: released });
  const state = JSON.parse(readFileSync(fixture.state, 'utf8'));
  state.uploadInject = {
    id: 'rollback',
    versions: [{ version_id: 'release-old', percentage: 100 }],
    annotations: { 'workers/message': 'rollback by hand' },
  };
  writeFileSync(fixture.state, JSON.stringify(state));
  const { result, deployments } = run(fixture, { FAKE_LIVE_WRITES: staleWrites('release-new') });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(!deployments.slice(-10).some((deployment) => deployment.id === 'rollback'));
  assert.deepEqual(deployments.at(-1).versions, [{ version_id: 'release-old', percentage: 100 }]);
});

test('the newest tag is deployed by its version id, found through the live deployment once the versions list has moved past it', () => {
  const uploads = Array.from({ length: 12 }, (_, i) => ({
    id: `branch-old-${i}`,
    annotations: { 'workers/tag': `abc${i}` },
  }));
  const { result, deployments } = run(
    setup({ tags: ['v1.9.0', 'v1.10.0'], versions: [...released, ...uploads] })
  );
  assert.equal(result.status, 0, result.stderr);
  const split = deployments.find((deployment) => deployment.versions.length === 2);
  assert.equal(split.versions[0].version_id, 'release-new');
  assert.deepEqual(deployments.at(-1).versions, [{ version_id: 'release-new', percentage: 100 }]);
});

test('a stale branch write that lands after ours is put back to the newest tag, keeping its 0% version', () => {
  const late = {
    id: 'late',
    versions: [
      { version_id: 'release-old', percentage: 100 },
      { version_id: 'other-pr', percentage: 0 },
    ],
    annotations: { 'workers/message': 'post-deploy tests for 77/merge 0123456789ab' },
  };
  const { result, deployments } = run(
    setup({ tags: ['v1.9.0', 'v1.10.0'], versions: released, inject: [late] })
  );
  assert.equal(result.status, 0, result.stderr);
  const after = deployments.slice(
    deployments.findIndex((deployment) => deployment.id === 'late') + 1
  );
  assert.deepEqual(after[0].versions, [
    { version_id: 'release-new', percentage: 100 },
    { version_id: 'other-pr', percentage: 0 },
  ]);
  assert.equal(deployments.at(-1).versions[0].version_id, 'release-new');
  assert.match(
    result.stdout,
    /::warning title=Deploy::late put release-old at 100% instead of release-new \(v1\.10\.0\)/
  );
});

test('a version stuck at 0% by another pull request is waited on once, then replaced', () => {
  const fixture = setup({ tags: ['v1.9.0', 'v1.10.0'], versions: released });
  const state = JSON.parse(readFileSync(fixture.state, 'utf8'));
  state.deployments.push({
    id: 'stuck',
    versions: [
      { version_id: 'release-new', percentage: 100 },
      { version_id: 'other-pr', percentage: 0 },
    ],
    annotations: { 'workers/message': 'post-deploy tests for 77/merge 0123456789ab' },
  });
  writeFileSync(fixture.state, JSON.stringify(state));
  const { result, latest } = run(fixture, { SLICCY_AI_WAIT_MS: '0' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.match(/replacing it/g)?.length, 1);
  assert.deepEqual(latest.versions, [{ version_id: 'release-new', percentage: 100 }]);
});

test('a pull request from a fork skips the deploy, and one from this repository without the token fails', () => {
  const fixture = setup({ tags: ['v1.10.0'], versions: released });
  const event = join(root, `event-${count}.json`);
  const from = (name) => {
    writeFileSync(event, JSON.stringify({ pull_request: { head: { repo: { full_name: name } } } }));
    return run(fixture, { SLICCY_AI_DEPLOY_TOKEN: '', GITHUB_EVENT_PATH: event });
  };
  const forked = from('someone/sliccy-ai');
  assert.equal(forked.result.status, 0, forked.result.stderr);
  assert.match(forked.result.stdout, /fork gets no deploy token/);
  assert.equal(forked.deployments.length, 10);
  assert.equal(from('ai-ecoverse/sliccy-ai').result.status, 1);
});

test('a pull request that adds a Durable Object migration skips the deploy with a notice', () => {
  const fixture = setup({ tags: ['v1.9.0', 'v1.10.0'], versions: released });
  const state = JSON.parse(readFileSync(fixture.state, 'utf8'));
  state.migration =
    'This Worker has a pending Durable Object migration, which cannot be applied by `wrangler versions upload`.';
  writeFileSync(fixture.state, JSON.stringify(state));
  const { result, deployments } = run(fixture);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(deployments, state.deployments);
  assert.match(
    result.stdout,
    /::notice title=Deploy::this pull request adds a Durable Object migration/
  );
  assert.match(result.stderr, /pending Durable Object migration/);
  state.migration = 'Authentication error';
  writeFileSync(fixture.state, JSON.stringify(state));
  const failed = run(fixture);
  assert.equal(failed.result.status, 1);
  assert.match(failed.result.stdout, /::error title=Deploy::Command failed: .* versions upload/);
});

test('a re-run release deploys the version it already uploaded, so its tag stays unique', () => {
  const { result, latest, versions } = run(setup({ tags: ['v1.10.0'], versions: released }), {
    mode: 'production',
    RELEASE_VERSION: '1.10.0',
    GITHUB_REF_NAME: 'main',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(versions.filter((v) => v.annotations['workers/tag'] === 'v1.10.0').length, 1);
  assert.deepEqual(latest.versions, [{ version_id: 'release-new', percentage: 100 }]);
  assert.equal(latest.annotations['workers/message'], 'release v1.10.0');
});

test('a first release deploys a new version tagged with it', () => {
  const { result, latest, versions } = run(setup({ tags: ['v1.10.0'], versions: released }), {
    mode: 'production',
    RELEASE_VERSION: '1.11.0',
    GITHUB_REF_NAME: 'main',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(versions.at(-1).annotations['workers/tag'], 'v1.11.0');
  assert.equal(latest.versions[0].version_id, versions.at(-1).id);
});

test('a rollback by hand right after the release deploy stays live through a stale branch write', () => {
  const rollback = {
    id: 'rollback',
    versions: [{ version_id: 'release-new', percentage: 100 }],
    annotations: { 'workers/message': 'rollback by hand' },
  };
  const fixture = setup({ tags: ['v1.10.0'], versions: released, inject: [rollback] });
  const { result, deployments, versions } = run(fixture, {
    mode: 'production',
    RELEASE_VERSION: '1.11.0',
    GITHUB_REF_NAME: 'main',
    FAKE_LIVE_WRITES: JSON.stringify([
      {
        id: 'stale',
        versions: [{ version_id: 'deployed-2', percentage: 100 }],
        annotations: { 'workers/message': 'post-deploy tests for 77/merge 0123456789ab done' },
      },
    ]),
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(versions.at(-1).annotations['workers/tag'], 'v1.11.0');
  assert.deepEqual(deployments.at(-1).versions, [{ version_id: 'release-new', percentage: 100 }]);
});

test('the live tests wait until every edge host serves the branch version three times in a row', () => {
  const fixture = setup({ tags: ['v1.10.0'], versions: released });
  const log = join(fixture.dir, 'edge.log');
  const { result } = run(fixture, { FAKE_EDGE_LAG: '1', FAKE_EDGE_LOG: log });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /The edge served branch-2 on 5 hosts after \d+\.\d s\n/);
  assert.ok(
    result.stdout.indexOf('The edge served') < result.stdout.indexOf('Testing sliccy-ai version')
  );
  const calls = readFileSync(log, 'utf8').trim().split('\n');
  assert.equal(calls.length, 20);
  assert.ok(calls.every((line) => line.endsWith(' branch-2')));
  assert.ok(calls.some((line) => line.startsWith('https://ntfy.sliccy.ai/v1/health ')));
});

test('an edge that never serves the new version is given up on in bounded time, and the live tests still run', () => {
  const { result, latest } = run(setup({ tags: ['v1.10.0'], versions: released }), {
    FAKE_EDGE_LAG: 'never',
    SLICCY_AI_EDGE_MS: '1500',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(
    result.stdout,
    /::warning title=Deploy::the edge still did not serve branch-2 on https:\/\/seven\.sliccy\.ai\/, .* after [12]\.\d s; running the live tests anyway/
  );
  assert.match(result.stdout, /Testing sliccy-ai version branch-2/);
  assert.deepEqual(latest.versions, [{ version_id: 'release-new', percentage: 100 }]);
});

test('a release waits for the edge to serve it before its live tests', () => {
  const { result } = run(setup({ tags: ['v1.10.0'], versions: released }), {
    mode: 'production',
    RELEASE_VERSION: '1.11.0',
    GITHUB_REF_NAME: 'main',
    FAKE_EDGE_LAG: '1',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /The edge served deployed-2 on 5 hosts after/);
});

const liveHelper = new URL('live/live.mjs', import.meta.url).pathname;
const client = 'https://seven.sliccy.ai/oauth/client.json';

function checking(fixture) {
  const check = join(fixture.dir, 'check.mjs');
  writeFileSync(
    check,
    `import assert from 'node:assert/strict';
import { get, version } from ${JSON.stringify(liveHelper)};
const response = await get(${JSON.stringify(client)});
assert.equal(response.headers.get('x-sliccy-ai-version'), version);
`
  );
  return { SLICCY_AI_LIVE: `node ${check}`, SLICCY_AI_RETRY_MS: '1' };
}

test('a live request the stable version answers after the edge was ready is retried, reported, and then asserted against the branch version', () => {
  const fixture = setup({ tags: ['v1.10.0'], versions: released });
  const log = join(fixture.dir, 'edge.log');
  const { result, latest } = run(fixture, {
    ...checking(fixture),
    FAKE_EDGE_STALE: JSON.stringify({ [client]: [1, 2] }),
    FAKE_EDGE_LOG: log,
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /The edge served branch-2 on 5 hosts/);
  for (const retry of [1, 2])
    assert.match(
      result.stdout,
      new RegExp(
        `::warning title=Live tests::GET ${client} was answered by version stable, not branch-2; retry ${retry} of 7\n`
      )
    );
  assert.doesNotMatch(result.stdout, /retry 3 of/);
  const asked = readFileSync(log, 'utf8')
    .trim()
    .split('\n')
    .filter((line) => line.startsWith(client));
  assert.deepEqual(asked, Array(3).fill(`${client} branch-2`));
  assert.deepEqual(latest.versions, [{ version_id: 'release-new', percentage: 100 }]);
});

test('a live request the stable version keeps answering fails the deploy after bounded retries, and the branch version is still taken out', () => {
  const fixture = setup({ tags: ['v1.10.0'], versions: released });
  const { result, latest } = run(fixture, {
    ...checking(fixture),
    FAKE_EDGE_STALE: JSON.stringify({ [client]: [1, null] }),
  });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /retry 7 of 7\n/);
  assert.doesNotMatch(result.stdout, /retry 8 of/);
  assert.match(
    result.stderr,
    new RegExp(`GET ${client} was answered by stable, never by branch-2, in 8 attempts`)
  );
  assert.match(result.stdout, /Took branch-2 back out of the deployment/);
  assert.deepEqual(latest.versions, [{ version_id: 'release-new', percentage: 100 }]);
});

test('a release retries a live request the previous version answers, the same way', () => {
  const fixture = setup({ tags: ['v1.10.0'], versions: released });
  const { result } = run(fixture, {
    ...checking(fixture),
    mode: 'production',
    RELEASE_VERSION: '1.11.0',
    GITHUB_REF_NAME: 'main',
    FAKE_EDGE_STALE: JSON.stringify({ [client]: [1, 1] }),
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(
    result.stdout,
    new RegExp(`GET ${client} was answered by version stable, not deployed-2; retry 1 of 7\n`)
  );
});

const hubScript = new URL('../../scripts/hub.mjs', import.meta.url).pathname;
const six = source(['v6.999.0']);
after(() => rmSync(six, { recursive: true, force: true }));
const hubAsset = asset(mkdtempSync(join(root, 'asset-')), { commit: head(six) });

function hubCli(cwd, args) {
  const result = spawnSync('node', [hubScript, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...env, SLICCY_AI_HUB_SOURCE: six },
  });
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
}

const git = (repo, ...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
const off = { staging: null, production: null };

function setupHub({
  earlier = false,
  production = true,
  staged = true,
  edit,
  tagged = true,
  live = 'six-prod',
  absent = false,
} = {}) {
  const fixture = setup({ tags: [], versions: released });
  const { repo } = fixture;
  project(repo);
  hubCli(repo, ['vendor', 'v6.999.0', '--file', hubAsset]);
  const deploy = join(repo, 'hub', 'deploy.json');
  const approve = () => {
    hubCli(repo, ['approve', 'staging']);
    if (production) hubCli(repo, ['approve', 'production']);
  };
  if (earlier) approve();
  else if (!absent) writeFileSync(deploy, JSON.stringify(off));
  const tracked = ['wrangler.json', '.gitignore', 'hub/vendor.json', 'hub/wrangler.json'];
  git(repo, 'add', ...tracked, ...(absent ? [] : [deploy]));
  commit(repo, 'hub');
  git(repo, 'tag', 'v1.9.0');
  git(repo, 'tag', 'v1.10.0');
  git(repo, 'checkout', '-q', '-b', 'pr');
  approve();
  edit?.(repo, deploy);
  git(repo, 'add', deploy);
  commit(repo, 'approve the hub');
  git(repo, 'branch', '-f', 'main', 'v1.10.0');
  if (tagged) git(repo, 'tag', 'v1.11.0');
  rmSync(join(repo, 'hub', 'vendor'), { recursive: true, force: true });
  const digest = JSON.parse(readFileSync(deploy, 'utf8')).staging?.digest ?? '';
  const tag = `hub-${digest.slice(0, 12)}`;
  const state = JSON.parse(readFileSync(fixture.state, 'utf8'));
  state.hub = {
    staging: {
      deployments: [{ id: 's0', versions: [{ version_id: 'six-staging', percentage: 100 }] }],
      versions: [{ id: 'six-staging', annotations: staged ? { 'workers/tag': tag } : {} }],
    },
    production: {
      deployments: [{ id: 'p0', versions: [{ version_id: live, percentage: 100 }] }],
      versions: [{ id: live, annotations: {} }],
    },
  };
  writeFileSync(fixture.state, JSON.stringify(state));
  return { ...fixture, cwd: repo, tag };
}

const release = {
  mode: 'production',
  RELEASE_VERSION: '1.11.0',
  GITHUB_REF_NAME: 'main',
  FAKE_HUB_ASSET: hubAsset,
};
const pullRequest = { GITHUB_BASE_REF: 'main', FAKE_HUB_ASSET: hubAsset };
const hubCalls = (calls) => calls.filter((args) => args.includes('--config'));
const hubDeploys = (calls, target) =>
  hubCalls(calls).filter(
    (args) => args[0] === 'deploy' && args[args.indexOf('--env') + 1] === target
  );

test('a release with the hub deploys off in hub/deploy.json never calls wrangler for slicc-tray-hub', () => {
  const fixture = setupHub({ edit: (_repo, deploy) => writeFileSync(deploy, JSON.stringify(off)) });
  const { result, calls } = run(fixture, release);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(hubCalls(calls), []);
  assert.match(result.stdout, /slicc-tray-hub: the production deploy is off in hub\/deploy\.json/);
});

test('a release that does not change the production approval deploys nothing to slicc-tray-hub', () => {
  const { result, calls } = run(setupHub({ earlier: true }), release);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(hubCalls(calls), []);
  assert.match(result.stdout, /this release doesn't change the production approval/);
});

test('the release that approves production deploys slicc-tray-hub once, and only what staging runs', () => {
  const fixture = setupHub();
  const { result, calls, hub } = run(fixture, release);
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
  const [deploy, ...more] = hubDeploys(calls, '');
  assert.deepEqual(more, []);
  assert.deepEqual(hubDeploys(calls, 'staging'), []);
  assert.equal(deploy[deploy.indexOf('--tag') + 1], fixture.tag);
  assert.match(deploy[deploy.indexOf('--config') + 1], /hub\/wrangler\.json$/);
  assert.equal(hub.production.deployments.at(-1).versions[0].version_id, 'production-1');
  assert.match(
    result.stdout,
    /slicc-tray-hub: six-prod is live before this deploy; to roll back, wrangler rollback six-prod --name slicc-tray-hub/
  );
  assert.match(
    result.stdout,
    /slicc-tray-hub production-1 passed its checks on https:\/\/www\.sliccy\.ai/
  );
  const again = run(fixture, release);
  assert.equal(again.result.status, 0, again.result.stderr);
  assert.equal(hubDeploys(again.calls, '').length, 1);
  assert.match(again.result.stdout, /already has a version tagged hub-/);
});

test("production refuses a digest staging doesn't run or a live version the release didn't deploy, and waits for sliccy-ai's own tests", () => {
  const unstaged = run(setupHub({ staged: false }), release);
  assert.equal(unstaged.result.status, 1);
  assert.deepEqual(hubDeploys(unstaged.calls, ''), []);
  assert.match(
    unstaged.result.stdout,
    /production deploys only what staging runs; nothing deployed/
  );
  const moved = run(setupHub({ live: 'six-later' }), release);
  assert.equal(moved.result.status, 1);
  assert.deepEqual(hubDeploys(moved.calls, ''), []);
  assert.match(
    moved.result.stdout,
    /slicc-tray-hub runs six-later, not six-prod, the version v6\.999\.0 deployed/
  );
  const failing = run(setupHub(), { ...release, SLICCY_AI_LIVE: 'node -e process.exit(1)' });
  assert.equal(failing.result.status, 1);
  assert.deepEqual(hubCalls(failing.calls), []);
  assert.match(failing.result.stdout, /sliccy-ai's post-deploy tests failed; nothing deployed/);
});

test('a pull request that changes the staging approval deploys slicc-tray-hub-staging and never production', () => {
  const { result, calls, hub } = run(setupHub({ staged: false, tagged: false }), pullRequest);
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
  assert.equal(hubDeploys(calls, 'staging').length, 1);
  assert.deepEqual(hubDeploys(calls, ''), []);
  assert.ok(!hubCalls(calls).some((args) => args[args.indexOf('--env') + 1] === ''));
  assert.equal(hub.staging.deployments.at(-1).versions[0].version_id, 'staging-1');
  assert.match(result.stdout, /wrangler rollback six-staging --name slicc-tray-hub-staging/);
});

test('a pull request that leaves the staging approval alone, or one staging already runs, deploys nothing', () => {
  const same = run(setupHub({ earlier: true, staged: false, tagged: false }), pullRequest);
  assert.equal(same.result.status, 0, same.result.stderr);
  assert.deepEqual(hubCalls(same.calls), []);
  const running = run(setupHub({ tagged: false }), pullRequest);
  assert.equal(running.result.status, 0, running.result.stderr);
  assert.deepEqual(hubDeploys(running.calls, 'staging'), []);
  assert.match(running.result.stdout, /slicc-tray-hub-staging already runs hub-/);
});

test('an approval for another digest, or one that omits a flag override, fails before deploying', () => {
  const stale = setupHub({
    edit: (_repo, deploy) => {
      const approvals = JSON.parse(readFileSync(deploy, 'utf8'));
      approvals.production.digest = '0'.repeat(64);
      writeFileSync(deploy, JSON.stringify(approvals));
    },
  });
  const wrong = run(stale, release);
  assert.equal(wrong.result.status, 1);
  assert.deepEqual(hubCalls(wrong.calls), []);
  assert.match(wrong.result.stdout, /the production approval names v6\.999\.0 000000000000/);
  const silent = setupHub({
    edit: (repo, deploy) => {
      hubCli(repo, ['flag', 'production', 'base/seven-default', 'off']);
      hubCli(repo, ['approve', 'staging']);
      hubCli(repo, ['approve', 'production', '--override', 'base/seven-default=off']);
      const approvals = JSON.parse(readFileSync(deploy, 'utf8'));
      approvals.production.overrides = [];
      writeFileSync(deploy, JSON.stringify(approvals));
      git(repo, 'add', 'hub/vendor.json', 'hub/wrangler.json');
    },
  });
  const quiet = run(silent, release);
  assert.equal(quiet.result.status, 1);
  assert.deepEqual(hubDeploys(quiet.calls, ''), []);
  assert.match(
    quiet.result.stdout,
    /production's flags differ from the release's by base\/seven-default=off, but the approval records nothing/
  );
});

test('a hub version that fails its checks fails the job and names the rollback', () => {
  const { result, calls } = run(setupHub({ staged: false, tagged: false }), {
    ...pullRequest,
    FAKE_HUB_STALE: '1',
    SLICCY_AI_EDGE_MS: '1500',
  });
  assert.equal(result.status, 1);
  assert.equal(hubDeploys(calls, 'staging').length, 1);
  assert.match(
    result.stdout,
    /slicc-tray-hub-staging staging-1 failed its checks: .*still names stale.*; to roll back, wrangler rollback six-staging/
  );
});

test('a release after one without hub/deploy.json counts its approval as new', () => {
  const { result, calls } = run(setupHub({ absent: true }), release);
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
  assert.equal(hubDeploys(calls, '').length, 1);
});

test('a release checkout without the tags it needs fails loudly and deploys no hub', () => {
  const cases = [
    [
      ['v1.9.0', 'v1.10.0'],
      /no release tag before v1\.11\.0; the release job must fetch every tag/,
    ],
    [['v1.9.0', 'v1.10.0', 'v1.11.0'], /no tag v1\.11\.0 on HEAD; the release job must fetch tags/],
  ];
  for (const [tags, pattern] of cases) {
    const fixture = setupHub();
    git(fixture.repo, 'tag', '-d', ...tags);
    const { result, calls } = run(fixture, release);
    assert.equal(result.status, 1);
    assert.deepEqual(hubCalls(calls), []);
    assert.match(
      result.stdout,
      /::error title=slicc-tray-hub::can't tell whether this release changes/
    );
    assert.match(result.stdout, pattern);
  }
});

test('a shallow release checkout fails loudly and deploys no hub', () => {
  const fixture = setupHub();
  const shallow = join(fixture.dir, 'shallow');
  execFileSync('git', ['clone', '-q', '--depth', '1', `file://${fixture.repo}`, shallow]);
  const { result, calls } = run({ ...fixture, cwd: shallow }, release);
  assert.equal(result.status, 1);
  assert.deepEqual(hubCalls(calls), []);
  assert.match(result.stdout, /this checkout is shallow.*needs fetch-depth: 0; nothing deployed/);
});

test("the deploy script's tests never read this repository's own hub approvals", () => {
  const { result, calls } = run(setup({ tags: ['v1.9.0', 'v1.10.0'], versions: released }), {
    GITHUB_BASE_REF: 'main',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(hubCalls(calls), []);
  assert.match(
    result.stdout,
    /slicc-tray-hub-staging: the staging deploy is off in hub\/deploy\.json/
  );
});

test('a pull request stages the approved hub, its merge deploys production once, and later releases and pull requests leave both alone', () => {
  const fixture = setupHub({ staged: false, tagged: false });
  const { repo, tag } = fixture;
  const fresh = () => rmSync(join(repo, 'hub', 'vendor'), { recursive: true, force: true });

  const staged = run(fixture, pullRequest);
  assert.equal(staged.result.status, 0, `${staged.result.stdout}${staged.result.stderr}`);
  assert.equal(hubDeploys(staged.calls, 'staging').length, 1);
  assert.deepEqual(hubDeploys(staged.calls, ''), []);
  const onStaging = staged.hub.staging.versions.at(-1);
  assert.equal(onStaging.annotations['workers/tag'], tag);
  assert.deepEqual(staged.hub.production.versions, [{ id: 'six-prod', annotations: {} }]);

  git(repo, 'checkout', '-q', 'main');
  git(repo, 'merge', '-q', '--no-ff', 'pr', '-m', 'Merge pull request #1 from ai-ecoverse/pr');
  git(repo, 'tag', 'v1.11.0');
  fresh();
  let at = staged.calls.length;
  const shipped = run(fixture, release);
  assert.equal(shipped.result.status, 0, `${shipped.result.stdout}${shipped.result.stderr}`);
  const calls = shipped.calls.slice(at);
  const own = calls.findIndex((args) => args[0] === 'deploy' && !args.includes('--config'));
  const hub = calls.findIndex((args) => args[0] === 'deploy' && args.includes('--config'));
  assert.ok(own >= 0 && hub > own, 'sliccy-ai deploys and passes its tests before the hub');
  assert.deepEqual(hubDeploys(calls, 'staging'), []);
  const [deploy, ...more] = hubDeploys(calls, '');
  assert.deepEqual(more, []);
  assert.equal(deploy[deploy.indexOf('--tag') + 1], tag);
  assert.deepEqual(shipped.hub.production.deployments.at(-1).versions, [
    { version_id: 'production-1', percentage: 100 },
  ]);
  assert.deepEqual(shipped.hub.staging.versions.at(-1), onStaging);
  assert.match(
    shipped.result.stdout,
    /slicc-tray-hub: six-prod is live before this deploy; to roll back, wrangler rollback six-prod --name slicc-tray-hub/
  );
  assert.match(
    shipped.result.stdout,
    /Deployed v6\.999\.0 to slicc-tray-hub as version production-1/
  );
  assert.match(
    shipped.result.stdout,
    /slicc-tray-hub production-1 passed its checks on https:\/\/www\.sliccy\.ai/
  );

  fresh();
  at = shipped.calls.length;
  const again = run(fixture, release);
  assert.equal(again.result.status, 0, again.result.stderr);
  assert.deepEqual(hubDeploys(again.calls.slice(at), ''), []);
  assert.match(again.result.stdout, /slicc-tray-hub already has a version tagged hub-/);

  commit(repo, 'fix: something else');
  git(repo, 'tag', 'v1.12.0');
  fresh();
  at = again.calls.length;
  const next = run(fixture, { ...release, RELEASE_VERSION: '1.12.0' });
  assert.equal(next.result.status, 0, next.result.stderr);
  assert.deepEqual(hubCalls(next.calls.slice(at)), []);
  assert.match(next.result.stdout, /this release doesn't change the production approval/);

  git(repo, 'checkout', '-q', '-b', 'later');
  commit(repo, 'chore: later');
  at = next.calls.length;
  const later = run(fixture, pullRequest);
  assert.equal(later.result.status, 0, later.result.stderr);
  assert.deepEqual(hubCalls(later.calls.slice(at)), []);
  assert.match(later.result.stdout, /this pull request doesn't change the staging approval/);
  assert.equal(later.hub.production.versions.length, 2);
  assert.deepEqual(later.hub.staging.versions.at(-1), onStaging);
});
