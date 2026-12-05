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

async function send(url, { headers, ...init } = {}) {
  const response = await fetch(url, { ...init, headers: { ...override, ...headers } });
  await response.clone().arrayBuffer();
  return response;
}

const stray = (response) => {
  const answered = response.headers.get('x-sliccy-ai-version');
  return version && answered && answered !== version ? answered : undefined;
};

export async function get(url, init = {}) {
  const attempts = Number(env.SLICCY_AI_ATTEMPTS ?? 8);
  const pause = Number(env.SLICCY_AI_RETRY_MS ?? 1000);
  const request = `${init.method ?? 'GET'} ${url}`;
  const others = [];
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const response = await send(url, init);
    const answered = stray(response);
    if (!answered) return response;
    others.push(answered);
    if (attempt === attempts) break;
    report(
      `::warning title=Live tests::${request} was answered by version ${answered}, not ${version}; retry ${attempt} of ${attempts - 1}`
    );
    await setTimeout(Math.min(pause * 2 ** (attempt - 1), pause * 10));
  }
  throw new Error(
    `${request} was answered by ${[...new Set(others)].join(', ')}, never by ${version}, in ${attempts} attempts`
  );
}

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
