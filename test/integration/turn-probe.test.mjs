import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { after, test } from 'node:test';
import { WebSocketServer } from 'ws';
import { originOf, RUNTIME, TARGETS, turnServers } from '../../scripts/turn-probe.mjs';

const script = new URL('../../scripts/turn-probe.mjs', import.meta.url).pathname;
const secret = 'credential-that-must-not-print';
const turn = {
  urls: [
    'turn:turn.cloudflare.com:3478?transport=udp',
    'turns:turn.cloudflare.com:443?transport=tcp',
  ],
  username: 'user-that-must-not-print',
  credential: secret,
};
const stun = { urls: ['stun:stun.cloudflare.com:3478'], username: '', credential: '' };

async function hub(options = {}) {
  const seen = { joins: [], closes: 0, opened: 0 };
  const server = createServer(async (request, response) => {
    const origin = options.origin ?? `http://${request.headers.host}`;
    const body = await new Promise((resolve) => {
      let text = '';
      request.on('data', (chunk) => {
        text += chunk;
      });
      request.on('end', () => resolve(text));
    });
    const reply = (status, value) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(value));
    };
    if (request.url === '/status')
      return reply(200, { service: 'slicc-tray-hub', version: 'stand-in' });
    if (request.url === '/tray' && request.method === 'POST')
      return reply(201, {
        trayId: 'tray-1',
        capabilities: {
          join: { url: `${origin}/join/j` },
          controller: { url: `${origin}/controller/c` },
        },
      });
    if (request.url === '/controller/c')
      return reply(200, {
        role: 'leader',
        websocket: { url: `ws://${request.headers.host}/controller/c` },
      });
    if (request.url === '/join/j') {
      seen.joins.push(JSON.parse(body));
      return reply(200, {
        role: 'follower',
        result: options.result ?? { action: 'signal', code: 'LEADER_CONNECTED' },
        ...(options.iceServers === null ? {} : { iceServers: options.iceServers ?? [stun, turn] }),
      });
    }
    reply(404, { error: 'not found' });
  });
  const sockets = new WebSocketServer({ server });
  sockets.on('connection', (socket) => {
    seen.opened += 1;
    socket.on('close', () => {
      seen.closes += 1;
    });
    if (!options.silent)
      socket.send(JSON.stringify({ type: 'leader.connected', trayId: 'tray-1' }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  after(() => {
    sockets.close();
    server.close();
  });
  return { origin: `http://127.0.0.1:${server.address().port}`, seen };
}

function probe(target, extra = {}) {
  return new Promise((resolve) => {
    const child = spawn('node', [script, target], {
      env: { ...process.env, SLICCY_AI_PROBE_MS: '1500', ...extra },
    });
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

const settled = async (seen) => {
  for (let i = 0; i < 50 && seen.closes < seen.opened; i += 1)
    await new Promise((resolve) => setTimeout(resolve, 20));
};

test('the probe names the hosted hubs and refuses anything that is not an origin', () => {
  assert.equal(originOf('staging'), TARGETS.staging);
  assert.equal(originOf('production'), 'https://www.sliccy.ai');
  assert.equal(originOf('https://example.com'), 'https://example.com');
  assert.equal(originOf('https://example.com/path'), null);
  assert.equal(originOf('ftp://example.com'), null);
  assert.equal(originOf('nonsense'), null);
});

test('a leader socket and a follower attach that gets a turn server pass, without printing the credential', async () => {
  const { origin, seen } = await hub();
  const run = await probe(origin);
  assert.equal(run.status, 0, run.output);
  assert.match(run.output, /runs slicc-tray-hub version stand-in/);
  assert.match(run.output, /the follower got ICE servers stun:\S+ turn:\S+ turns:\S+/);
  assert.match(run.output, /PASS/);
  assert.doesNotMatch(run.output, new RegExp(secret));
  assert.doesNotMatch(run.output, /user-that-must-not-print/);
  assert.deepEqual(seen.joins, [{ runtime: RUNTIME }]);
  await settled(seen);
  assert.equal(seen.opened, 1);
  assert.equal(seen.closes, 1);
});

test('no ICE servers, or only STUN, fail, and the leader socket is still closed', async () => {
  for (const [iceServers, pattern] of [
    [null, /no ICE servers, so the hub got no TURN credentials/],
    [[stun], /no turn: or turns: server with credentials, only stun:/],
    [[{ ...turn, credential: '' }], /no turn: or turns: server with credentials/],
  ]) {
    const { origin, seen } = await hub({ iceServers });
    const run = await probe(origin);
    assert.equal(run.status, 1, run.output);
    assert.match(run.output, pattern);
    await settled(seen);
    assert.equal(seen.closes, seen.opened);
    assert.equal(seen.opened, 1);
  }
});

test('a leader socket that never connects, a follower without a live leader, or foreign URLs fail', async () => {
  const silent = await hub({ silent: true });
  const quiet = await probe(silent.origin);
  assert.equal(quiet.status, 1);
  assert.match(quiet.output, /no leader\.connected within 1500 ms/);
  await settled(silent.seen);
  assert.equal(silent.seen.closes, 1);
  assert.deepEqual(silent.seen.joins, []);
  const waiting = await hub({ result: { action: 'wait', code: 'LEADER_NOT_CONNECTED' } });
  const alone = await probe(waiting.origin);
  assert.equal(alone.status, 1);
  assert.match(alone.output, /says LEADER_NOT_CONNECTED, not a live leader/);
  const foreign = await hub({ origin: 'https://elsewhere.example' });
  const away = await probe(foreign.origin);
  assert.equal(away.status, 1);
  assert.match(away.output, /the join URL is on https:\/\/elsewhere\.example/);
  assert.equal(foreign.seen.opened, 0);
});

test('turnServers lists every URL and needs credentials on a turn server', () => {
  assert.deepEqual(turnServers([stun, turn]), [
    'stun:stun.cloudflare.com:3478',
    'turn:turn.cloudflare.com:3478?transport=udp',
    'turns:turn.cloudflare.com:443?transport=tcp',
  ]);
  assert.deepEqual(turnServers([{ ...turn, urls: 'turn:x:1' }]), ['turn:x:1']);
  assert.throws(() => turnServers([]), /no ICE servers/);
});

test('an unknown target prints the usage', async () => {
  const run = await probe('nowhere');
  assert.equal(run.status, 2);
  assert.match(run.output, /usage: npm run probe:turn -- staging\|production\|<origin>/);
});
