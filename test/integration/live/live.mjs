import { appendFileSync } from 'node:fs';
import { env } from 'node:process';
import { setTimeout } from 'node:timers/promises';

export const version = env.SLICCY_AI_VERSION;
export const override = version
  ? { 'cloudflare-workers-version-overrides': `sliccy-ai="${version}"` }
  : {};

function report(line) {
  console.log(line);
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${line}\n`);
}

const redact = (text) => text.replace(/(?=[\w-]*\d)[\w-]{20,}/g, '…');

async function send(url, { headers, ...init } = {}) {
  const response = await fetch(url, { ...init, headers: { ...override, ...headers } });
  await response.clone().arrayBuffer();
  return response;
}

const stray = (response) => {
  const answered = response.headers.get('x-sliccy-ai-version');
  return version && answered && answered !== version ? answered : undefined;
};

export async function get(url, init = {}, again = () => init) {
  const attempts = Number(env.SLICCY_AI_ATTEMPTS ?? 8);
  const pause = Number(env.SLICCY_AI_RETRY_MS ?? 1000);
  const request = `${init.method ?? 'GET'} ${redact(String(url))}`;
  let next = init;
  const others = [];
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const response = await send(url, next);
    const answered = stray(response);
    if (!answered) return response;
    others.push(answered);
    if (attempt === attempts) break;
    report(
      `::warning title=Live tests::${request} was answered by version ${answered}, not ${version}; retry ${attempt} of ${attempts - 1}`
    );
    await setTimeout(Math.min(pause * 2 ** (attempt - 1), pause * 10));
    next = await again(response);
  }
  throw new Error(
    `${request} was answered by ${[...new Set(others)].join(', ')}, never by ${version}, in ${attempts} attempts`
  );
}

export function attach(url, body = {}) {
  const init = (leaderKey) => ({
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...body, leaderKey }),
  });
  return get(url, init(), async (response) => init((await response.json()).leaderKey));
}

async function refusal(response) {
  const headers = ['cf-ray', 'server', 'x-sliccy-ai-version', 'content-type']
    .map((name) => `${name}: ${response.headers[name] ?? 'none'}`)
    .join(', ');
  let body = '';
  response.setEncoding('utf8');
  response.setTimeout(5000, () => response.destroy());
  try {
    for await (const chunk of response) {
      body += chunk;
      if (body.length >= 1000) break;
    }
  } catch (error) {
    body += ` (body cut short: ${error.message})`;
  }
  return new Error(
    `the WebSocket was refused with ${response.statusCode} (${headers}): ${redact(body).slice(0, 300)}`
  );
}

export const opened = (socket) =>
  new Promise((resolve, reject) => {
    socket.once('open', resolve);
    socket.once('error', reject);
    socket.once('unexpected-response', async (_, response) => reject(await refusal(response)));
  });

export async function deployed(url) {
  let streak = 0;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const response = await send(url);
    if (!version) return response;
    streak = response.headers.get('x-sliccy-ai-version') === version ? streak + 1 : 0;
    if (streak === 3) return response;
    await setTimeout(streak ? 250 : 2000);
  }
  throw new Error(`${url} never answered from version ${version} three times in a row`);
}
