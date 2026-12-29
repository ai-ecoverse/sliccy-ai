import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { env } from 'node:process';
import { test } from 'node:test';
import WebSocket, { WebSocketServer } from 'ws';

env.SLICCY_AI_VERSION = 'branch';
env.SLICCY_AI_RETRY_MS = '1';
delete env.GITHUB_STEP_SUMMARY;
const { attach, get, opened } = await import('./live/live.mjs');

const secret = '0123456789abcdef0123456789abcdef0123';
const path = `/controller/${randomUUID()}.${secret}`;

async function hub(t, stray) {
  const seen = [];
  let leader;
  const elect = ({ controllerId = randomUUID(), leaderKey }) => {
    if (!leader || leader.leaderKey === leaderKey) {
      leader = { controllerId, leaderKey: leader?.leaderKey ?? randomUUID() };
      return [200, { role: 'leader', ...leader }];
    }
    if (leader.controllerId === controllerId) return [409, { code: 'LEADER_KEY_REQUIRED' }];
    return [200, { role: 'follower', controllerId }];
  };
  const server = createServer(async (request, response) => {
    const body = Buffer.concat(await Array.fromAsync(request)).toString();
    seen.push(body);
    const [status, answer] = elect(JSON.parse(body));
    response.writeHead(status, {
      'content-type': 'application/json',
      'x-sliccy-ai-version': seen.length <= stray ? 'stable' : 'branch',
    });
    response.end(JSON.stringify(answer));
  });
  const sockets = new WebSocketServer({ noServer: true });
  server.on('upgrade', (request, socket, head) => {
    const query = new URL(request.url, 'http://hub').searchParams;
    if (query.get('leaderKey') === leader?.leaderKey)
      return sockets.handleUpgrade(request, socket, head, (accepted) => accepted.close());
    const body = JSON.stringify({ code: 'LEADER_ONLY', path, padding: ' '.repeat(2000) });
    socket.end(
      `HTTP/1.1 403 Forbidden\r\ncf-ray: ray-1\r\nserver: cloudflare\r\nx-sliccy-ai-version: branch\r\ncontent-type: application/json\r\ncontent-length: ${body.length}\r\n\r\n${body}`
    );
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { origin: `127.0.0.1:${server.address().port}`, seen };
}

for (const body of [{ controllerId: randomUUID(), runtime: 'live' }, {}])
  test(`a leader attach another version answered is retried with the key it got (${Object.keys(body).length ? 'own' : 'no'} controller id)`, async (t) => {
    const log = t.mock.method(console, 'log', () => {});
    const { origin, seen } = await hub(t, 2);
    const response = await attach(`http://${origin}${path}`, body);
    assert.equal(response.headers.get('x-sliccy-ai-version'), 'branch');
    const { role, leaderKey } = await response.json();
    assert.equal(role, 'leader');
    assert.deepEqual(
      seen.map((sent) => JSON.parse(sent)),
      [body, { ...body, leaderKey }, { ...body, leaderKey }]
    );
    const lines = log.mock.calls.map((call) => call.arguments[0]);
    assert.equal(lines.length, 2);
    for (const line of lines) {
      assert.match(line, /^::warning .*POST .*\/controller\/….… was answered by version stable/);
      assert.ok(!line.includes(secret));
    }
    await opened(new WebSocket(`ws://${origin}${path}?leaderKey=${leaderKey}`));
  });

test('repeating a leader attach without its key loses the leader role', async (t) => {
  t.mock.method(console, 'log', () => {});
  const { origin } = await hub(t, 1);
  const init = { method: 'POST', body: JSON.stringify({ controllerId: 'one' }) };
  const response = await get(`http://${origin}${path}`, init);
  assert.equal(response.status, 409);
  assert.equal((await response.json()).leaderKey, undefined);
});

test('a refused WebSocket says who refused it and why, without tokens', async (t) => {
  const { origin } = await hub(t, 0);
  await assert.rejects(
    opened(new WebSocket(`ws://${origin}${path}?leaderKey=undefined`)),
    ({ message }) => {
      assert.match(
        message,
        /^the WebSocket was refused with 403 \(cf-ray: ray-1, server: cloudflare, x-sliccy-ai-version: branch, content-type: application\/json\): \{"code":"LEADER_ONLY"/
      );
      assert.ok(!message.includes(secret));
      assert.equal(message.split('): ')[1].length, 300);
      return true;
    }
  );
});
