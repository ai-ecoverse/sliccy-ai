import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { after, test } from 'node:test';
import { pathToFileURL } from 'node:url';

const script = new URL('../../scripts/spend.mjs', import.meta.url).pathname;
const workflow = new URL('../../.github/workflows/spend.yml', import.meta.url).pathname;
const root = mkdtempSync(join(tmpdir(), 'sliccy-spend-'));
after(() => rmSync(root, { recursive: true, force: true }));

const stub = join(root, 'stub.mjs');
writeFileSync(
  stub,
  `import { appendFileSync } from 'node:fs';
globalThis.fetch = async (url, init) => {
  const body = JSON.parse(init.body);
  appendFileSync(process.env.SPEND_REQUESTS, JSON.stringify({ url: String(url), method: init.method, headers: init.headers, body }) + '\\n');
  const answer = JSON.parse(process.env.SPEND_ANSWER);
  const day = body.variables.start.slice(0, 10);
  const text = typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body).replaceAll('"DAY"', JSON.stringify(day));
  return new Response(text, { status: answer.status ?? 200, statusText: answer.statusText ?? '' });
};
`
);

const bin = join(root, 'bin');
mkdirSync(bin);
writeFileSync(
  join(bin, 'gh'),
  `#!/usr/bin/env node
const { appendFileSync, readFileSync } = require('node:fs');
const args = process.argv.slice(2);
const entry = { args };
const file = args.indexOf('--body-file');
if (file >= 0) entry.body = readFileSync(args[file + 1], 'utf8');
appendFileSync(process.env.GH_LOG, JSON.stringify(entry) + '\\n');
if (process.env.GH_FAIL && args.join(' ').startsWith(process.env.GH_FAIL)) process.exit(1);
if (args[0] === 'issue' && args[1] === 'list') process.stdout.write((process.env.GH_OPEN ?? '') + '\\n');
`
);
chmodSync(join(bin, 'gh'), 0o755);

let runs = 0;
const lines = (file) => {
  try {
    return readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
  } catch {
    return [];
  }
};

const rows = (day, value, field) => [
  { dimensions: { date: day }, sum: { [field]: value } },
  { dimensions: { date: '1999-01-01' }, sum: { [field]: 1e15 } },
];

const account = ({ activeTime = 0, doRequests = 0, workersRequests = 0 } = {}) => ({
  data: {
    viewer: {
      accounts: [
        {
          durableObjectsDuration: rows('DAY', activeTime, 'activeTime'),
          durableObjectsRequests: rows('DAY', doRequests, 'requests'),
          workersRequests: rows('DAY', workersRequests, 'requests'),
        },
      ],
    },
  },
});

function spend({ answer = { body: account() }, open = '', env: extra = {} } = {}) {
  const dir = join(root, `run-${++runs}`);
  mkdirSync(dir);
  const env = { ...process.env };
  for (const name of [
    'DRY_RUN',
    'SPEND_THRESHOLD_USD',
    'GH_FAIL',
    'GITHUB_STEP_SUMMARY',
    'CLOUDFLARE_API_TOKEN',
    'CLOUDFLARE_ACCOUNT_ID',
  ])
    delete env[name];
  Object.assign(env, {
    PATH: `${bin}${delimiter}${process.env.PATH}`,
    CLOUDFLARE_API_TOKEN: 'test-token',
    CLOUDFLARE_ACCOUNT_ID: 'test-account',
    SPEND_ANSWER: JSON.stringify(answer),
    SPEND_REQUESTS: join(dir, 'requests'),
    GH_LOG: join(dir, 'gh'),
    GH_OPEN: open,
    GITHUB_STEP_SUMMARY: join(dir, 'summary'),
    ...extra,
  });
  for (const [name, value] of Object.entries(extra)) if (value === undefined) delete env[name];
  const run = spawnSync(process.execPath, ['--import', pathToFileURL(stub).href, script], {
    cwd: dir,
    env,
    encoding: 'utf8',
  });
  let summary = '';
  try {
    summary = readFileSync(join(dir, 'summary'), 'utf8');
  } catch {}
  return {
    status: run.status,
    stdout: run.stdout,
    stderr: run.stderr,
    requests: lines(join(dir, 'requests')),
    gh: lines(join(dir, 'gh')),
    summary,
  };
}

function yesterday() {
  const now = new Date();
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const start = new Date(end.getTime() - 86_400_000);
  const day = start.toISOString().slice(0, 10);
  const days = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 0)).getUTCDate();
  return { start: start.toISOString(), end: end.toISOString(), day, days };
}

const cost = (units, perMillion, freePerMonth, days) =>
  (Math.max(0, units - freePerMonth / days) / 1e6) * perMillion;

const LABEL = [
  'label',
  'create',
  'cloudflare-spend',
  '--color',
  'B60205',
  '--description',
  'Cloudflare overspend tripwire',
  '--force',
];
const LIST = [
  'issue',
  'list',
  '--label',
  'cloudflare-spend',
  '--state',
  'open',
  '--json',
  'number',
  '--jq',
  '.[0].number // empty',
];
const OVER = { activeTime: 8e12, doRequests: 5e6, workersRequests: 2e7 };
const UNDER = { activeTime: 1e9, doRequests: 10, workersRequests: 1000 };

test("over the threshold with no open issue, it asks for yesterday's usage, labels, and opens the issue with the report", () => {
  const { start, end, day, days } = yesterday();
  const run = spend({ answer: { body: account(OVER) } });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.requests.length, 1);
  const [request] = run.requests;
  assert.equal(request.url, 'https://api.cloudflare.com/client/v4/graphql');
  assert.equal(request.method, 'POST');
  assert.equal(request.headers.Authorization, 'Bearer test-token');
  assert.deepEqual(request.body.variables, { account: 'test-account', start, end });
  for (const series of [
    'durableObjectsDuration: durableObjectsPeriodicGroups(',
    'durableObjectsRequests: durableObjectsInvocationsAdaptiveGroups(',
    'workersRequests: workersInvocationsAdaptive(',
  ])
    assert.ok(request.body.query.includes(series), series);
  const duration = cost(1e6, 12.5, 400_000, days);
  const doRequests = cost(5e6, 0.15, 1_000_000, days);
  const workers = cost(2e7, 0.3, 10_000_000, days);
  const total = (duration + doRequests + workers).toFixed(2);
  assert.equal(run.gh.length, 3);
  assert.deepEqual(run.gh[0].args, LABEL);
  assert.deepEqual(run.gh[1].args, LIST);
  const create = run.gh[2];
  assert.deepEqual(create.args.slice(0, 6), [
    'issue',
    'create',
    '--title',
    `Cloudflare daily spend over threshold ($${total} on ${day})`,
    '--label',
    'cloudflare-spend',
  ]);
  assert.equal(create.args[6], '--body-file');
  const body = create.body.split('\n');
  assert.equal(body[0], '<!-- cloudflare-spend-monitor -->');
  assert.equal(body[1], '## Cloudflare daily spend over $3.00');
  assert.equal(
    body[3],
    `Estimated usage-based spend for **${day} (UTC)** was **$${total}**, above the $3.00/day alert threshold.`
  );
  assert.equal(body[4], '- **Account:** `test-account`');
  assert.ok(
    body.includes(
      `| Durable Objects duration | 1,000,000 GB-s | ${Math.round(1e6 - 400_000 / days).toLocaleString('en-US')} GB-s | $${duration.toFixed(2)} |`
    ),
    create.body
  );
  assert.ok(body.includes(`| **Total** | | | **$${total}** |`), create.body);
  assert.match(body.at(-2), /^<sub>Estimated from the Cloudflare GraphQL Analytics API/);
  assert.match(
    run.summary,
    new RegExp(
      `^Cloudflare estimated spend for ${day} \\(UTC\\): \\$${total.replace('.', '\\.')} \\(threshold \\$3\\.00\\)$`,
      'm'
    )
  );
  assert.match(run.summary, /^Over threshold: raising the issue\.$/m);
  assert.match(run.stdout, /^Creating new overspend issue$/m);
});

test('over the threshold with an open issue, it comments the report on that issue', () => {
  const run = spend({ answer: { body: account(OVER) }, open: '42' });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(
    run.gh.map((call) => call.args.slice(0, 3)),
    [LABEL.slice(0, 3), LIST.slice(0, 3), ['issue', 'comment', '42']]
  );
  assert.equal(run.gh[2].args[3], '--body-file');
  assert.match(
    run.gh[2].body,
    /^<!-- cloudflare-spend-monitor -->\n## Cloudflare daily spend over/
  );
  assert.match(run.stdout, /^Updating existing issue #42$/m);
});

test('back under the threshold, it comments on the open issue and closes it', () => {
  const { day } = yesterday();
  const run = spend({ answer: { body: account(UNDER) }, open: '42' });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(
    run.gh.map((call) => call.args),
    [
      LABEL,
      LIST,
      [
        'issue',
        'comment',
        '42',
        '--body',
        `Estimated Cloudflare spend for **${day} (UTC)** was **$0.00**, back under the $3.00/day threshold. Auto-closing.`,
      ],
      ['issue', 'close', '42'],
    ]
  );
  assert.match(run.summary, /^Under threshold\.$/m);
});

test('under the threshold with no open issue, it only ensures the label', () => {
  const run = spend({ answer: { body: account(UNDER) } });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(
    run.gh.map((call) => call.args),
    [LABEL, LIST]
  );
});

test('a dry run estimates and reports, but never calls gh', () => {
  const run = spend({ answer: { body: account(OVER) }, open: '42', env: { DRY_RUN: 'true' } });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(run.gh, []);
  assert.match(run.summary, /^Over threshold: raising the issue\.$/m);
  assert.match(run.summary, /^Dry run: no issue opened, updated or closed\.$/m);
  const scheduled = spend({ answer: { body: account(UNDER) }, env: { DRY_RUN: '' } });
  assert.deepEqual(
    scheduled.gh.map((call) => call.args),
    [LABEL, LIST]
  );
});

test('SPEND_THRESHOLD_USD moves the threshold, and a value that is not a number keeps $3', () => {
  const high = spend({ answer: { body: account(OVER) }, env: { SPEND_THRESHOLD_USD: '100' } });
  assert.equal(high.status, 0, high.stderr);
  assert.match(high.summary, /\(threshold \$100\.00\)$/m);
  assert.match(high.summary, /^Under threshold\.$/m);
  assert.equal(high.gh.length, 2);
  const bad = spend({ answer: { body: account(OVER) }, env: { SPEND_THRESHOLD_USD: 'lots' } });
  assert.match(bad.summary, /\(threshold \$3\.00\)$/m);
  assert.equal(bad.gh[2].args[1], 'create');
});

test('missing data counts as no usage', () => {
  const run = spend({
    answer: { body: { data: { viewer: { accounts: [{ durableObjectsDuration: null }] } } } },
  });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.summary, /: \$0\.00 \(threshold \$3\.00\)$/m);
});

test('without the token or the account id it exits 2 before asking Cloudflare', () => {
  for (const name of ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID']) {
    const run = spend({ env: { [name]: ' ' } });
    assert.equal(run.status, 2);
    assert.equal(run.stderr, `Missing required env var ${name}.\n`);
    assert.deepEqual(run.requests, []);
    assert.deepEqual(run.gh, []);
  }
});

test('a refused, failed or unreadable answer from Cloudflare fails the run without touching issues', () => {
  for (const [answer, message] of [
    [
      { status: 403, statusText: 'Forbidden', body: 'no' },
      'Cloudflare GraphQL → 403 Forbidden (the token likely needs the "Account Analytics: Read" permission): no',
    ],
    [
      { status: 401, statusText: 'Unauthorized', body: 'no' },
      'Cloudflare GraphQL → 401 Unauthorized (the token likely needs the "Account Analytics: Read" permission): no',
    ],
    [{ status: 500, statusText: 'Oops', body: 'down' }, 'Cloudflare GraphQL → 500 Oops: down'],
    [{ body: '<html>' }, 'Cloudflare GraphQL returned non-JSON: <html>'],
    [{ body: { errors: [{ message: 'bad' }] } }, 'Cloudflare GraphQL errors: [{"message":"bad"}]'],
    [
      { body: { data: { viewer: { accounts: [] } } } },
      'Cloudflare GraphQL returned no account data (check the account id and token).',
    ],
  ]) {
    const run = spend({ answer });
    assert.equal(run.status, 1, JSON.stringify(answer));
    assert.equal(run.stderr, `Cloudflare spend monitor failed: ${message}\n`);
    assert.deepEqual(run.gh, []);
  }
});

test('a gh failure fails the run', () => {
  const run = spend({ answer: { body: account(OVER) }, env: { GH_FAIL: 'issue create' } });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /^Cloudflare spend monitor failed: Command failed: gh issue create/);
});

test('the workflow runs the script daily at 06:30 UTC with the org token, the account variable and the issue scope', () => {
  const yml = readFileSync(workflow, 'utf8');
  assert.match(yml, /^ {4}- cron: '30 6 \* \* \*'$/m);
  assert.match(yml, /^ {2}workflow_dispatch:$/m);
  assert.match(yml, /^ {2}issues: write$/m);
  assert.match(yml, /^ {2}contents: read$/m);
  assert.match(yml, /CLOUDFLARE_API_TOKEN: \$\{\{ secrets\.CLOUDFLARE_API_TOKEN \}\}/);
  assert.match(yml, /CLOUDFLARE_ACCOUNT_ID: \$\{\{ vars\.CLOUDFLARE_ACCOUNT_ID \}\}/);
  assert.match(
    yml,
    /SPEND_THRESHOLD_USD: \$\{\{ inputs\.threshold_usd \|\| vars\.CLOUDFLARE_SPEND_THRESHOLD_USD \|\| '3' \}\}/
  );
  assert.match(yml, /DRY_RUN: \$\{\{ inputs\.dry_run \}\}/);
  assert.match(yml, /GH_TOKEN: \$\{\{ github\.token \}\}/);
  assert.match(yml, /^ {8}run: node scripts\/spend\.mjs$/m);
});
