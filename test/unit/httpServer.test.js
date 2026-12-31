const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const net = require('net');
require('./register');
const { startHttpServer, stopHttpServer, getServerPort } = require('../../src/server/httpServer.ts');

const occupy = (port, host) => new Promise((resolve, reject) => {
  const s = net.createServer().on('error', reject).listen(port, host, () => resolve(s));
});
const freePort = async () => {
  const s = await occupy(0, '127.0.0.1'); const { port } = s.address();
  await new Promise((r) => s.close(r)); return port;
};
const health = (port) => new Promise((resolve) => {
  http.get({ host: '127.0.0.1', port, path: '/health', agent: false }, (res) => { res.resume(); resolve(res.statusCode); })
    .on('error', () => resolve(null));
});

test('포트가 사용 중이면 점유자를 건드리지 않고 다음 포트를 쓴다', async () => {
  const port = await freePort(); const other = await occupy(port, '127.0.0.1');
  await startHttpServer(port);
  // 바로 다음 포트도 이 컴퓨터의 다른 프로그램이 쓰고 있을 수 있어 정확한 번호는 확인하지 않는다
  const used = getServerPort();
  assert.ok(used > port);
  assert.strictEqual(await health(used), 200);
  assert.ok(other.listening);
  await stopHttpServer(); assert.strictEqual(getServerPort(), null);
  await new Promise((r) => other.close(r));
});
test('0.0.0.0 이면 포트를 바꾸지 않고 알린다', async () => {
  const port = await freePort(); const other = await occupy(port, '0.0.0.0');
  await assert.rejects(startHttpServer(port, '0.0.0.0'), /already in use/);
  assert.strictEqual(getServerPort(), null);
  await new Promise((r) => other.close(r));
});
test('0.0.0.0 인데 다른 앱이 127.0.0.1 쪽만 쓰고 있어도 알린다', async () => {
  const port = await freePort(); const other = await occupy(port, '127.0.0.1');
  await assert.rejects(startHttpServer(port, '0.0.0.0'), /already in use/);
  await new Promise((r) => other.close(r));
  await startHttpServer(port, '0.0.0.0');
  assert.strictEqual(getServerPort(), port);
  await stopHttpServer();
});
test('종료 중에 새로 시작해도 이전 서버가 포트를 쥔 채 남지 않는다', async () => {
  const port = await freePort();
  await startHttpServer(port);
  const stopped = stopHttpServer();
  await startHttpServer(port); await stopped;
  const current = getServerPort();
  assert.strictEqual(await health(current), 200);
  await stopHttpServer();
  assert.deepStrictEqual([await health(port), await health(current)], [null, null]);
});
test('잘못된 포트 설정은 바로 실패한다', async () => {
  await assert.rejects(startHttpServer(70000));
});
