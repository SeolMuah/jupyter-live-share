const test = require('node:test');
const assert = require('node:assert');
const net = require('net');
const WebSocket = require('ws');
require('./register');
const { startHttpServer, stopHttpServer, getServerPort } = require('../../src/server/httpServer.ts');
const { startWsServer, stopWsServer, broadcast, getViewerCount } = require('../../src/server/wsServer.ts');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => resolve(port));
  });
});
const join = (port) => new Promise((resolve, reject) => {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  const student = { ws, types: [], closed: new Promise((done) => ws.on('close', done)) };
  ws.on('error', reject);
  ws.on('open', () => ws.send(JSON.stringify({ type: 'join', data: {} })));
  ws.on('message', (raw) => {
    const { type } = JSON.parse(raw);
    student.types.push(type);
    if (type === 'join:result') resolve(student);
  });
});

test('응답 없는 학생이 있어도 종료 직후 시작한 새 세션이 정상 동작한다', async () => {
  const port = await freePort();
  startWsServer(await startHttpServer(port), 10);
  const asleep = await join(getServerPort());
  asleep.ws._socket.pause(); // 노트북을 덮은 학생: 종료 신호에 답하지 않는다

  await stopWsServer();
  await stopHttpServer();
  startWsServer(await startHttpServer(port), 10);
  const student = await join(getServerPort());
  await sleep(300); // 이전 서버의 늦은 close 콜백이 지나가도록 둔다

  broadcast('document:update', {});
  await sleep(100);
  assert.ok(student.types.includes('document:update'));
  assert.strictEqual(getViewerCount(), 1);

  await stopWsServer();
  await stopHttpServer();
  assert.strictEqual(await student.closed, 1000);
  asleep.ws.terminate();
});
