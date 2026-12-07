import { argv, env, exit } from 'node:process';
import { pathToFileURL } from 'node:url';

export const TARGETS = {
  staging: 'https://slicc-tray-hub-staging.minivelos.workers.dev',
  production: 'https://www.sliccy.ai',
};
export const RUNTIME = 'slicc-turn-probe/1';
const TURN = /^turns?:/;

const say = (line) => console.log(`turn-probe: ${line}`);
const wait = () => Number(env.SLICCY_AI_PROBE_MS ?? 15000);

export function originOf(target) {
  if (TARGETS[target]) return TARGETS[target];
  let url;
  try {
    url = new URL(target);
  } catch {
    return null;
  }
  return ['https:', 'http:'].includes(url.protocol) && url.pathname === '/' ? url.origin : null;
}

async function call(url, init = {}) {
  const response = await fetch(url, {
    redirect: 'manual',
    signal: AbortSignal.timeout(wait()),
    ...init,
  });
  const text = await response.text();
  try {
    return { status: response.status, body: JSON.parse(text) };
  } catch {
    throw new Error(
      `${init.method ?? 'GET'} ${new URL(url).pathname} answered ${response.status} without JSON`
    );
  }
}

const post = (url, body) =>
  call(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

function on(origin, url, what) {
  const parsed = new URL(url);
  const own = new URL(origin);
  const scheme = what === 'websocket' ? own.protocol.replace('http', 'ws') : own.protocol;
  if (parsed.host !== own.host || parsed.protocol !== scheme)
    throw new Error(`the ${what} URL is on ${parsed.origin}, not ${origin}`);
  return parsed;
}

function connect(url) {
  const socket = new WebSocket(url);
  const first = new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`the leader socket got no leader.connected within ${wait()} ms`)),
      wait()
    );
    socket.addEventListener('message', (event) => {
      clearTimeout(timer);
      try {
        resolve(JSON.parse(event.data));
      } catch {
        reject(new Error('the leader socket sent a message that is not JSON'));
      }
    });
    socket.addEventListener('error', () => {
      clearTimeout(timer);
      reject(new Error('the leader socket failed'));
    });
    socket.addEventListener('close', (event) => {
      clearTimeout(timer);
      reject(new Error(`the leader socket closed with ${event.code} before leader.connected`));
    });
  });
  return { socket, first };
}

function closed(socket) {
  if (socket.readyState === WebSocket.CLOSED) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, 5000);
    socket.addEventListener('close', () => {
      clearTimeout(timer);
      resolve();
    });
    socket.close(1000, 'turn probe done');
  });
}

export function turnServers(iceServers) {
  if (!Array.isArray(iceServers) || iceServers.length === 0)
    throw new Error(
      "the follower's attach has no ICE servers, so the hub got no TURN credentials (CLOUDFLARE_TURN_KEY_ID or CLOUDFLARE_TURN_API_TOKEN missing, or Cloudflare refused them)"
    );
  const urls = iceServers.flatMap((server) =>
    Array.isArray(server.urls) ? server.urls : [server.urls]
  );
  const turn = iceServers.filter(
    (server) =>
      (Array.isArray(server.urls) ? server.urls : [server.urls]).some((url) => TURN.test(url)) &&
      typeof server.username === 'string' &&
      server.username !== '' &&
      typeof server.credential === 'string' &&
      server.credential !== ''
  );
  if (turn.length === 0)
    throw new Error(
      `the ICE servers have no turn: or turns: server with credentials, only ${urls.join(' ')}`
    );
  return urls;
}

export async function probe(origin) {
  const status = await call(`${origin}/status`);
  if (status.status !== 200 || status.body.service !== 'slicc-tray-hub')
    throw new Error(`${origin}/status answered ${status.status}, not slicc-tray-hub's 200`);
  say(`${origin} runs slicc-tray-hub version ${status.body.version}`);
  const created = await post(`${origin}/tray`, {});
  if (created.status !== 201) throw new Error(`POST /tray answered ${created.status}`);
  const { trayId, capabilities } = created.body;
  const join = on(origin, capabilities?.join?.url ?? '', 'join');
  const controller = on(origin, capabilities?.controller?.url ?? '', 'controller');
  say(`created tray ${trayId}`);
  const leader = await post(controller, {});
  if (leader.status !== 200 || leader.body.role !== 'leader')
    throw new Error(
      `the controller attach answered ${leader.status} as ${leader.body.role ?? 'nobody'}, not the leader`
    );
  const { socket, first } = connect(on(origin, leader.body.websocket?.url ?? '', 'websocket'));
  try {
    const hello = await first;
    if (hello.type !== 'leader.connected')
      throw new Error(`the leader socket's first message is ${hello.type}, not leader.connected`);
    say('the leader socket is connected');
    const follower = await post(join, { runtime: RUNTIME });
    if (follower.status !== 200 || follower.body.role !== 'follower')
      throw new Error(
        `the follower attach answered ${follower.status} as ${follower.body.role ?? 'nobody'}`
      );
    if (follower.body.result?.action !== 'signal')
      throw new Error(
        `the follower attach says ${follower.body.result?.code ?? 'nothing'}, not a live leader to signal`
      );
    const urls = turnServers(follower.body.iceServers);
    say(`the follower got ICE servers ${urls.join(' ')}`);
    return { version: status.body.version, trayId, urls };
  } finally {
    await closed(socket);
    say(`closed the leader socket; tray ${trayId} expires once its leader's reclaim window passes`);
  }
}

async function main(target) {
  const origin = originOf(target ?? '');
  if (!origin) {
    console.error('usage: npm run probe:turn -- staging|production|<origin>');
    return 2;
  }
  try {
    await probe(origin);
    say(`PASS ${origin}`);
    return 0;
  } catch (error) {
    console.error(`turn-probe: FAIL ${origin}: ${error.message}`);
    return 1;
  }
}

if (import.meta.url === pathToFileURL(argv[1] ?? '').href) exit(await main(argv[2]));
