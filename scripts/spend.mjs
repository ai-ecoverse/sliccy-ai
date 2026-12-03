import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { argv, env, exit } from 'node:process';
import { pathToFileURL } from 'node:url';

const GRAPHQL = 'https://api.cloudflare.com/client/v4/graphql';
const LABEL = 'cloudflare-spend';
const DO_MEMORY_GB = 128 / 1024;

const QUERY = `query AccountSpend($account: String!, $start: Time!, $end: Time!) {
  viewer {
    accounts(filter: { accountTag: $account }) {
      durableObjectsDuration: durableObjectsPeriodicGroups(
        limit: 1000
        filter: { datetime_geq: $start, datetime_lt: $end }
        orderBy: [date_ASC]
      ) { dimensions { date } sum { activeTime } }
      durableObjectsRequests: durableObjectsInvocationsAdaptiveGroups(
        limit: 1000
        filter: { datetime_geq: $start, datetime_lt: $end }
        orderBy: [date_ASC]
      ) { dimensions { date } sum { requests } }
      workersRequests: workersInvocationsAdaptive(
        limit: 1000
        filter: { datetime_geq: $start, datetime_lt: $end }
        orderBy: [date_ASC]
      ) { dimensions { date } sum { requests } }
    }
  }
}`;

export const METERS = {
  durableObjectsDuration: {
    label: 'Durable Objects duration',
    unit: 'GB-s',
    usdPerMillion: 12.5,
    freeUnitsPerMonth: 400_000,
  },
  durableObjectsRequests: {
    label: 'Durable Objects requests',
    unit: 'requests',
    usdPerMillion: 0.15,
    freeUnitsPerMonth: 1_000_000,
  },
  workersRequests: {
    label: 'Workers requests',
    unit: 'requests',
    usdPerMillion: 0.3,
    freeUnitsPerMonth: 10_000_000,
  },
};

export const DEFAULT_THRESHOLD_USD = 3;
export const ISSUE_MARKER = '<!-- cloudflare-spend-monitor -->';

export const gbSeconds = (activeTimeMicros) =>
  ((Number(activeTimeMicros) || 0) / 1_000_000) * DO_MEMORY_GB;

export function daysInUtcMonth(day) {
  const [year, month] = String(day).split('-').map(Number);
  if (!Number.isInteger(year) || !Number.isInteger(month)) return 30;
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export function previousUtcDay(now = new Date()) {
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const start = new Date(end.getTime() - 24 * 60 * 60 * 1000);
  return {
    startISO: start.toISOString(),
    endISO: end.toISOString(),
    day: start.toISOString().slice(0, 10),
  };
}

export function sumForDay(groups, day, field) {
  if (!Array.isArray(groups)) return 0;
  return groups
    .filter((group) => group?.dimensions?.date === day)
    .reduce((total, group) => total + (Number(group?.sum?.[field]) || 0), 0);
}

export function meterCost(units, meter, daysInMonth) {
  const used = Math.max(0, Number(units) || 0);
  const days = Number(daysInMonth) > 0 ? Number(daysInMonth) : 30;
  const freeUnitsPerDay = meter.freeUnitsPerMonth / days;
  const billableUnits = Math.max(0, used - freeUnitsPerDay);
  const usd = (billableUnits / 1_000_000) * meter.usdPerMillion;
  return { label: meter.label, unit: meter.unit, units: used, freeUnitsPerDay, billableUnits, usd };
}

export function estimate(usage = {}, { daysInMonth = 30 } = {}) {
  const breakdown = [
    meterCost(usage.durationGbSeconds, METERS.durableObjectsDuration, daysInMonth),
    meterCost(usage.doRequests, METERS.durableObjectsRequests, daysInMonth),
    meterCost(usage.workersRequests, METERS.workersRequests, daysInMonth),
  ];
  return { totalUsd: breakdown.reduce((total, meter) => total + meter.usd, 0), breakdown };
}

export const isOver = (totalUsd, thresholdUsd) =>
  (Number(totalUsd) || 0) > (Number(thresholdUsd) || 0);

const usd = (value) => `$${(Number(value) || 0).toFixed(2)}`;
const count = (value) => Math.round(Number(value) || 0).toLocaleString('en-US');

export function report({ day, thresholdUsd, estimate: spend, accountId }) {
  const rows = spend.breakdown.map(
    (meter) =>
      `| ${meter.label} | ${count(meter.units)} ${meter.unit} | ${count(meter.billableUnits)} ${meter.unit} | ${usd(meter.usd)} |`
  );
  const account = accountId ? `\n- **Account:** \`${accountId}\`` : '';
  return [
    ISSUE_MARKER,
    `## Cloudflare daily spend over ${usd(thresholdUsd)}`,
    '',
    `Estimated usage-based spend for **${day} (UTC)** was **${usd(spend.totalUsd)}**, above the ${usd(thresholdUsd)}/day alert threshold.${account}`,
    '',
    '| Meter | Used | Billable (after prorated free tier) | Est. cost |',
    '| ----- | ---- | ----------------------------------- | --------- |',
    ...rows,
    `| **Total** | | | **${usd(spend.totalUsd)}** |`,
    '',
    '<sub>Estimated from the Cloudflare GraphQL Analytics API across the usage meters that drive cost on this account (Durable Objects duration & requests, Workers requests); monthly free allocations are prorated per day. This is an estimate, not the billed amount. Durable Objects duration is the meter behind past overspend — check for non-hibernating WebSockets or alarm loops first.</sub>',
  ].join('\n');
}

export async function usage({ token, accountId, startISO, endISO }) {
  const res = await fetch(GRAPHQL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'User-Agent': 'sliccy-ai-cloudflare-spend-monitor',
    },
    body: JSON.stringify({
      query: QUERY,
      variables: { account: accountId, start: startISO, end: endISO },
    }),
  });
  const text = await res.text();
  if (!res.ok) {
    const hint =
      res.status === 403 || res.status === 401
        ? ' (the token likely needs the "Account Analytics: Read" permission)'
        : '';
    throw new Error(
      `Cloudflare GraphQL → ${res.status} ${res.statusText}${hint}: ${text.slice(0, 300)}`
    );
  }
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new Error(`Cloudflare GraphQL returned non-JSON: ${text.slice(0, 300)}`);
  }
  if (payload.errors?.length) {
    throw new Error(`Cloudflare GraphQL errors: ${JSON.stringify(payload.errors).slice(0, 300)}`);
  }
  const account = payload.data?.viewer?.accounts?.[0];
  if (!account) {
    throw new Error(
      'Cloudflare GraphQL returned no account data (check the account id and token).'
    );
  }
  return account;
}

const gh = (args) => execFileSync('gh', args, { encoding: 'utf8' }).trim();

function summary(line) {
  console.log(line);
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${line}\n`);
}

function required(name) {
  const value = (env[name] ?? '').trim();
  if (value) return value;
  console.error(`Missing required env var ${name}.`);
  exit(2);
}

export function raise({ day, spend, thresholdUsd, over, body }) {
  const total = spend.totalUsd.toFixed(2);
  gh([
    'label',
    'create',
    LABEL,
    '--color',
    'B60205',
    '--description',
    'Cloudflare overspend tripwire',
    '--force',
  ]);
  const open = gh([
    'issue',
    'list',
    '--label',
    LABEL,
    '--state',
    'open',
    '--json',
    'number',
    '--jq',
    '.[0].number // empty',
  ]);
  if (over) {
    const dir = mkdtempSync(join(tmpdir(), 'cloudflare-spend-'));
    const file = join(dir, 'report.md');
    writeFileSync(file, `${body}\n`);
    try {
      if (open) {
        console.log(`Updating existing issue #${open}`);
        gh(['issue', 'comment', open, '--body-file', file]);
      } else {
        console.log('Creating new overspend issue');
        gh([
          'issue',
          'create',
          '--title',
          `Cloudflare daily spend over threshold ($${total} on ${day})`,
          '--label',
          LABEL,
          '--body-file',
          file,
        ]);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  } else if (open) {
    gh([
      'issue',
      'comment',
      open,
      '--body',
      `Estimated Cloudflare spend for **${day} (UTC)** was **$${total}**, back under the $${thresholdUsd.toFixed(2)}/day threshold. Auto-closing.`,
    ]);
    gh(['issue', 'close', open]);
  }
}

export async function main() {
  const token = required('CLOUDFLARE_API_TOKEN');
  const accountId = required('CLOUDFLARE_ACCOUNT_ID');
  const thresholdUsd = Number(env.SPEND_THRESHOLD_USD) || DEFAULT_THRESHOLD_USD;
  const { startISO, endISO, day } = previousUtcDay();
  const account = await usage({ token, accountId, startISO, endISO });
  const spend = estimate(
    {
      durationGbSeconds: gbSeconds(sumForDay(account.durableObjectsDuration, day, 'activeTime')),
      doRequests: sumForDay(account.durableObjectsRequests, day, 'requests'),
      workersRequests: sumForDay(account.workersRequests, day, 'requests'),
    },
    { daysInMonth: daysInUtcMonth(day) }
  );
  const over = isOver(spend.totalUsd, thresholdUsd);
  summary(
    `Cloudflare estimated spend for ${day} (UTC): $${spend.totalUsd.toFixed(2)} (threshold $${thresholdUsd.toFixed(2)})`
  );
  for (const meter of spend.breakdown) {
    summary(`- ${meter.label}: $${meter.usd.toFixed(2)} (${count(meter.units)} ${meter.unit})`);
  }
  summary(over ? 'Over threshold: raising the issue.' : 'Under threshold.');
  if (env.DRY_RUN === 'true') {
    summary('Dry run: no issue opened, updated or closed.');
    return;
  }
  const body = report({ day, thresholdUsd, estimate: spend, accountId });
  raise({ day, spend, thresholdUsd, over, body });
}

if (import.meta.url === pathToFileURL(argv[1] ?? '').href) {
  main().catch((error) => {
    console.error(
      `Cloudflare spend monitor failed: ${String(error?.message ?? error).split('\n')[0]}`
    );
    exit(1);
  });
}
