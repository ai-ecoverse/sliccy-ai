import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { argv, env, exit } from 'node:process';
import { setTimeout } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import {
  boot,
  checkVendor,
  digestOf,
  dryRun,
  fetchVendor,
  overridesOf,
  paths,
  probe,
  readDeploy,
  scope,
  serving,
  TARGETS,
} from './hub.mjs';

const bin =
  env.SLICCY_AI_WRANGLER ?? new URL('../node_modules/.bin/wrangler', import.meta.url).pathname;
const [liveCommand, ...liveArgs] = (env.SLICCY_AI_LIVE ?? 'npm run test:live').split(' ');
const token = env.SLICCY_AI_DEPLOY_TOKEN;
const label = `${env.GITHUB_REF_NAME ?? 'local'} ${env.GITHUB_SHA?.slice(0, 12) ?? ''}`.trim();

function summary(line) {
  console.log(line);
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${line}\n`);
}

function wrangler(args) {
  const dir = mkdtempSync(join(tmpdir(), 'wrangler-'));
  const file = join(dir, 'output.ndjson');
  const run = spawnSync(bin, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
    env: { ...env, CLOUDFLARE_API_TOKEN: token, WRANGLER_OUTPUT_FILE_PATH: file },
  });
  process.stderr.write(run.stderr ?? '');
  if (run.status !== 0)
    throw Object.assign(new Error(`Command failed: ${bin} ${args.join(' ')}`), {
      stderr: run.stderr ?? '',
    });
  let entries = [];
  try {
    entries = readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  } catch {
    entries = [];
  }
  return { stdout: run.stdout, entries };
}

function output(entries, type, key) {
  const value = entries.find((entry) => entry.type === type)?.[key];
  if (!value) throw new Error(`wrangler wrote no ${type} ${key}`);
  return value;
}

const deployments = () => JSON.parse(wrangler(['deployments', 'list', '--json']).stdout);
const stableOf = (deployment) =>
  deployment.versions.reduce((a, b) => (b.percentage > a.percentage ? b : a)).version_id;
const message = (deployment) => deployment.annotations?.['workers/message'] ?? '';
const tests = 'post-deploy tests for ';
const MIGRATION = /pending Durable Object migration/;
const prefix = `${tests}${env.GITHUB_REF_NAME ?? 'local'} `;
const branchWrite = (deployment) => message(deployment).startsWith(tests);
const authority = (list) => list.findLast((deployment) => !branchWrite(deployment));

function split(versions, note) {
  const { entries } = wrangler(['versions', 'deploy', ...versions, '-y', '--message', note]);
  return output(entries, 'version-deploy', 'deployment_id');
}

const remote = () => env.SLICCY_AI_GIT_REMOTE ?? 'origin';

function sorted(text, pattern) {
  const tags = [...text.matchAll(pattern)].map((m) => ({
    tag: m[1],
    parts: m.slice(2, 5).map(Number),
  }));
  tags.sort(
    (x, y) => x.parts[0] - y.parts[0] || x.parts[1] - y.parts[1] || x.parts[2] - y.parts[2]
  );
  return tags.map(({ tag }) => tag);
}

function newestTag() {
  const refs = execFileSync('git', ['ls-remote', '--tags', remote(), 'v*'], { encoding: 'utf8' });
  return sorted(refs, /refs\/tags\/(v(\d+)\.(\d+)\.(\d+))$/gm).at(-1);
}

const tags = new Map();

function tagOf(version) {
  if (!tags.has(version)) {
    const view = JSON.parse(wrangler(['versions', 'view', version, '--json']).stdout || '{}');
    tags.set(version, view?.annotations?.['workers/tag']);
  }
  return tags.get(version);
}

const unblock = (current) =>
  `To unblock pull request deploys, deploy the version that should be live by hand with a message that doesn't start with "${tests}", for example wrangler versions deploy ${current}@100% -y --message "hold ${current}", or roll back again`;

function tagged(tag, list) {
  const versions = JSON.parse(wrangler(['versions', 'list', '--json']).stdout);
  const listed = versions.findLast((v) => v.annotations?.['workers/tag'] === tag)?.id;
  if (listed) return listed;
  const live = [...new Set(list.flatMap((d) => d.versions.map((v) => v.version_id)))];
  const found = live.find((version) => tagOf(version) === tag);
  if (found) return found;
  throw new Error(
    `no deployable version has the tag ${tag}; no traffic changed. ${unblock(stableOf(list.at(-1)))}`
  );
}

function decide(list) {
  const seen = new Set(list.map((deployment) => deployment.id));
  const source = authority(list);
  if (source) return { id: stableOf(source), from: source.id, seen };
  const current = stableOf(list.at(-1));
  const tag = newestTag();
  if (!tag) return { id: current, from: `${list.at(-1).id}, live before any write`, seen };
  const id = tagged(tag, list);
  if (id !== current) {
    throw new Error(
      `${current} (${tagOf(current) ?? 'no tag'}) is at 100%, not the newest tag ${tag}, and none of the last 10 deployments is a release or a rollback by hand that accounts for it; no traffic changed. ${unblock(current)}`
    );
  }
  return { id, tag, from: `the git tag ${tag}`, seen };
}

function target(plan, list) {
  const newer = list.findLast((d) => !branchWrite(d) && !plan.seen.has(d.id));
  if (newer) {
    for (const deployment of list) plan.seen.add(deployment.id);
    Object.assign(plan, { id: stableOf(newer), from: newer.id, tag: undefined });
  }
  return plan;
}

function settle(plan) {
  for (let round = 0; round < 5; round += 1) {
    const list = deployments();
    const latest = list.at(-1);
    const stable = target(plan, list);
    if (!branchWrite(latest)) return;
    const current = stableOf(latest);
    if (current === stable.id) return;
    const extra = latest.versions.filter(
      (v) => v.version_id !== current && v.version_id !== stable.id
    );
    const name = stable.tag ? `${stable.id} (${stable.tag})` : stable.id;
    console.log(
      `::warning title=Deploy::${latest.id} put ${current} at 100% instead of ${name} from ${stable.from}; putting ${name} back`
    );
    split(
      [`${stable.id}@100%`, ...extra.map((v) => `${v.version_id}@0%`)],
      `${tests}put-back by ${label}: ${name} from ${stable.from}`
    );
  }
  throw new Error(`the deployment kept changing while ${label} put the stable version back`);
}

const wait = { until: Date.now() + Number(env.SLICCY_AI_WAIT_MS ?? 600000), warned: false };

async function quiet() {
  while (Date.now() < wait.until) {
    const latest = deployments().at(-1);
    if (latest.versions.length === 1 || message(latest).startsWith(prefix)) return;
    console.log(`another version is under test in ${latest.id}, waiting`);
    await setTimeout(Math.min(15000, Math.max(0, wait.until - Date.now())));
  }
  const latest = deployments().at(-1);
  if (wait.warned || latest.versions.length === 1) return;
  wait.warned = true;
  const others = latest.versions.filter((v) => v.percentage === 0).map((v) => v.version_id);
  console.log(
    `::warning title=Deploy::${others.join(', ')} still at 0% in ${latest.id} (${message(latest)}) after 10 minutes; replacing it`
  );
}

const edgeHosts = [
  'https://seven.sliccy.ai/',
  'https://vault.sliccy.ai/',
  'https://ntfy.sliccy.ai/v1/health',
  'https://mcpcat.sliccy.ai/oauth/client.json',
  'https://get.sliccy.ai/',
];

async function answer(url, version, until) {
  try {
    const response = await fetch(url, {
      headers: { 'cloudflare-workers-version-overrides': `sliccy-ai="${version}"` },
      redirect: 'manual',
      signal: AbortSignal.timeout(Math.max(1, Math.min(10000, until - Date.now()))),
    });
    await response.body?.cancel();
    return response.headers.get('x-sliccy-ai-version');
  } catch {
    return undefined;
  }
}

async function edge(version) {
  const start = Date.now();
  const until = start + Number(env.SLICCY_AI_EDGE_MS ?? 90000);
  const streaks = new Map(edgeHosts.map((url) => [url, 0]));
  while (Date.now() < until) {
    const pending = [...streaks].filter(([, streak]) => streak < 3).map(([url]) => url);
    const answers = await Promise.all(pending.map((url) => answer(url, version, until)));
    pending.forEach((url, i) => {
      streaks.set(url, answers[i] === version ? streaks.get(url) + 1 : 0);
    });
    const seconds = ((Date.now() - start) / 1000).toFixed(1);
    if ([...streaks.values()].every((streak) => streak >= 3)) {
      summary(`The edge served ${version} on ${edgeHosts.length} hosts after ${seconds} s`);
      return true;
    }
    const missed = answers.some((value) => value !== version);
    await setTimeout(Math.max(0, Math.min(missed ? 2000 : 250, until - Date.now())));
  }
  const behind = [...streaks].filter(([, streak]) => streak < 3).map(([url]) => url);
  const seconds = ((Date.now() - start) / 1000).toFixed(1);
  summary(
    `::warning title=Deploy::the edge still did not serve ${version} on ${behind.join(', ')} after ${seconds} s; running the live tests anyway`
  );
  return false;
}

function live(vars) {
  const clean = { ...env, ...vars };
  delete clean.SLICCY_AI_DEPLOY_TOKEN;
  delete clean.CLOUDFLARE_API_TOKEN;
  summary(`Testing sliccy-ai version ${vars.SLICCY_AI_VERSION}`);
  return spawnSync(liveCommand, liveArgs, { stdio: 'inherit', env: clean }).status ?? 1;
}

function takeOut(version, plan) {
  const list = deployments();
  if (list.at(-1).versions.some((v) => v.version_id === version)) {
    const stable = target(plan, list);
    if (stable.id === version) throw new Error(`${version} is the stable version; left as it is`);
    split([`${stable.id}@100%`], `${prefix}${label.split(' ').at(-1)} done`);
    summary(`Took ${version} back out of the deployment`);
  }
  settle(plan);
}

async function branch() {
  const status = await ownBranch();
  return Math.max(status, await hub('staging'));
}

async function ownBranch() {
  await quiet();
  const plan = decide(deployments());
  let entries;
  try {
    ({ entries } = wrangler([
      'versions',
      'upload',
      '--tag',
      label.split(' ').at(-1),
      '--message',
      label,
    ]));
  } catch (error) {
    if (!MIGRATION.test(error.stderr)) throw error;
    summary(
      '::notice title=Deploy::this pull request adds a Durable Object migration, which `wrangler versions upload` cannot apply; no branch version and no post-deploy tests until the release deploys it'
    );
    return 0;
  }
  const version = output(entries, 'version-upload', 'version_id');
  await quiet();
  let status = 1;
  try {
    const stable = target(plan, deployments());
    split([`${stable.id}@100%`, `${version}@0%`], `${prefix}${label.split(' ').at(-1)}`);
    settle(plan);
    await edge(version);
    status = live({ SLICCY_AI_VERSION: version, SLICCY_AI_STABLE: stable.id });
  } finally {
    takeOut(version, plan);
  }
  return status;
}

async function production() {
  const release = env.RELEASE_VERSION ? `v${env.RELEASE_VERSION}` : label;
  const versions = JSON.parse(wrangler(['versions', 'list', '--json']).stdout);
  const again = versions.findLast((v) => v.annotations?.['workers/tag'] === release)?.id;
  if (again) split([`${again}@100%`], `release ${release}`);
  const version =
    again ??
    output(
      wrangler(['deploy', '--tag', release, '--message', `release ${release}`]).entries,
      'deploy',
      'version_id'
    );
  summary(`Deployed ${release} as sliccy-ai version ${version}`);
  const list = deployments();
  const own = list.findLastIndex(
    (deployment) => message(deployment) === `release ${release}` && stableOf(deployment) === version
  );
  const seen = new Set(list.slice(0, own < 0 ? list.length : own + 1).map(({ id }) => id));
  let status = 1;
  try {
    await edge(version);
    status = live({ SLICCY_AI_VERSION: version });
  } finally {
    settle({ id: version, from: `release ${release}`, seen });
  }
  const blocked = status === 0 ? undefined : "sliccy-ai's post-deploy tests failed";
  return Math.max(status, await hub('production', blocked));
}

const hubTag = (digest) => `hub-${digest.slice(0, 12)}`;

function hubWrangler(target, args) {
  return wrangler([...args, '--config', paths().config, '--env', TARGETS[target].env]);
}

function hubLive(target) {
  const latest = JSON.parse(hubWrangler(target, ['deployments', 'list', '--json']).stdout).at(-1);
  if (!latest) return {};
  const id = stableOf(latest);
  const view = JSON.parse(hubWrangler(target, ['versions', 'view', id, '--json']).stdout || '{}');
  return { id, tag: view?.annotations?.['workers/tag'] };
}

const gitOut = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();

function shown(ref) {
  const commit = spawnSync('git', ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  if (commit.status !== 0) throw new Error(`${ref} is not a commit in this checkout`);
  if (gitOut('ls-tree', '--name-only', ref, '--', 'hub/deploy.json') === '') return null;
  return JSON.parse(gitOut('show', `${ref}:hub/deploy.json`));
}

function released() {
  if (gitOut('rev-parse', '--is-shallow-repository') === 'true')
    throw new Error(
      "this checkout is shallow, so the release before this one can't be found; the release job needs fetch-depth: 0"
    );
  const current = `v${env.RELEASE_VERSION}`;
  const tags = sorted(
    gitOut('tag', '--merged', 'HEAD', '--list', 'v*'),
    /^(v(\d+)\.(\d+)\.(\d+))$/gm
  );
  if (!tags.includes(current))
    throw new Error(`this checkout has no tag ${current} on HEAD; the release job must fetch tags`);
  const previous = tags.filter((tag) => tag !== current).at(-1);
  if (!previous)
    throw new Error(
      `this checkout has no release tag before ${current}; the release job must fetch every tag`
    );
  return shown(previous);
}

function before(target) {
  if (target === 'production') return released();
  const base = env.GITHUB_BASE_REF;
  if (!base) return undefined;
  execFileSync('git', ['fetch', '--quiet', remote(), base], { stdio: 'ignore' });
  return shown('FETCH_HEAD');
}

function hubFailed(line) {
  summary(`::error title=slicc-tray-hub::${line}`);
  return 1;
}

function hubGate(target, blocked) {
  const p = paths();
  const approval = existsSync(p.deploy) ? (readDeploy(p)[target] ?? null) : null;
  const what = target === 'production' ? 'release' : 'pull request';
  if (!approval) return { skip: `the ${target} deploy is off in hub/deploy.json` };
  let earlier;
  try {
    earlier = before(target);
  } catch (error) {
    return {
      fail: `can't tell whether this ${what} changes the ${target} approval: ${error.message}`,
    };
  }
  if (earlier === undefined) return { skip: `the ${target} deploy runs only for a pull request` };
  if (isDeepStrictEqual(earlier?.[target] ?? null, approval))
    return { skip: `this ${what} doesn't change the ${target} approval in hub/deploy.json` };
  const lock = JSON.parse(readFileSync(p.lock, 'utf8'));
  const digest = digestOf(p);
  if (approval.release !== lock.release || approval.digest !== digest)
    return {
      fail: `the ${target} approval names ${approval.release} ${String(approval.digest).slice(0, 12)}, but hub/ holds ${lock.release} ${digest.slice(0, 12)}`,
    };
  if (blocked) return { fail: blocked };
  return { approval, lock, digest, tag: hubTag(digest) };
}

function hubTraffic(target, { tag, lock }) {
  const staging = hubLive('staging');
  if (target === 'staging')
    return staging.tag === tag ? { skip: `${TARGETS.staging.name} already runs ${tag}` } : {};
  if (staging.tag !== tag)
    return {
      fail: `${TARGETS.staging.name} runs ${staging.tag ?? 'an untagged version'}, not ${tag}; production deploys only what staging runs`,
    };
  const versions = JSON.parse(hubWrangler(target, ['versions', 'list', '--json']).stdout);
  if (versions.some((v) => v.annotations?.['workers/tag'] === tag))
    return { skip: `${TARGETS.production.name} already has a version tagged ${tag}` };
  const { versionId } = lock.asset;
  const live = hubLive(target).id;
  if (versionId && live !== versionId)
    return {
      fail: `${TARGETS.production.name} runs ${live}, not ${versionId}, the version ${lock.release} deployed, so the rollback target isn't the release's`,
    };
  return {};
}

async function hubReady(target, approval) {
  await fetchVendor();
  const { release, config } = checkVendor();
  const overrides = overridesOf(config, release, target);
  if (!isDeepStrictEqual(overrides, approval.overrides))
    return `${target}'s flags differ from the release's by ${overrides.join(' ') || 'nothing'}, but the approval records ${approval.overrides?.join(' ') || 'nothing'}`;
  dryRun(target);
  await boot(target);
  return config;
}

async function hub(target, blocked) {
  const { name, origin } = TARGETS[target];
  const gate = hubGate(target, blocked);
  if (gate.skip) return summary(`${name}: ${gate.skip}, so nothing is deployed`) ?? 0;
  if (gate.fail) return hubFailed(`${gate.fail}; nothing deployed`);
  const traffic = hubTraffic(target, gate);
  if (traffic.skip) return summary(`${name}: ${traffic.skip}, so nothing is deployed`) ?? 0;
  if (traffic.fail) return hubFailed(`${traffic.fail}; nothing deployed`);
  const config = await hubReady(target, gate.approval);
  if (typeof config === 'string') return hubFailed(`${config}; nothing deployed`);
  const previous = hubLive(target).id ?? 'the version live before';
  const back = `wrangler rollback ${previous} --name ${name} --message "roll back ${gate.tag}"`;
  summary(`${name}: ${previous} is live before this deploy; to roll back, ${back}`);
  const note = `hub ${gate.lock.release} ${gate.digest.slice(0, 12)} by sliccy-ai ${label}`;
  const { entries } = hubWrangler(target, ['deploy', '--tag', gate.tag, '--message', note]);
  const version = output(entries, 'deploy', 'version_id');
  summary(`Deployed ${gate.lock.release} to ${name} as version ${version} (${gate.tag})`);
  try {
    await serving(origin, version);
    const part = scope(config, target);
    await probe(fetch, origin, {
      flags: part.vars?.FEATURE_FLAGS,
      version,
      ui: join(paths().hub, part.assets.directory),
    });
  } catch (error) {
    return hubFailed(
      `${name} ${version} failed its checks: ${error.message}; to roll back, ${back}`
    );
  }
  summary(`${name} ${version} passed its checks on ${origin}`);
  return 0;
}

function fork() {
  if (!env.GITHUB_EVENT_PATH) return false;
  const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
  const head = event.pull_request?.head?.repo?.full_name;
  return Boolean(head) && head !== env.GITHUB_REPOSITORY;
}

if (!token && argv[2] === 'branch' && fork()) {
  summary(
    '::notice title=Deploy::a pull request from a fork gets no deploy token; no post-deploy tests'
  );
  exit(0);
}
if (!token) {
  console.error('deploy: SLICCY_AI_DEPLOY_TOKEN is not set in this job');
  exit(1);
}
process.on('SIGINT', () => exit(130));
process.on('SIGTERM', () => exit(143));
const modes = { branch, production };
const mode = modes[argv[2]];
if (!mode) {
  console.error('usage: node scripts/deploy.mjs branch|production');
  exit(2);
}
try {
  exit(await mode());
} catch (error) {
  summary(`::error title=Deploy::${error.message}`);
  exit(1);
}
