// 실행: npm test  (실제 네트워크까지: NETWORK=1 npm test)
const test = require('node:test');
const assert = require('node:assert');
require('./register');
const { waitUntilReachable, monitorReachability, isReachable } = require('../../src/server/tunnelReadiness.ts');
const URL_ = 'https://x.trycloudflare.com';
const opts = (o) => ({ signal: new AbortController().signal, timeoutMs: 1000, intervalMs: 5, ...o });

test('늦게 열리는 주소는 열린 뒤에만 ready', async () => {
  let n = 0, pending = 0;
  const r = await waitUntilReachable(URL_, opts({ probe: async () => ++n >= 4, onPending: () => pending++ }));
  assert.deepStrictEqual([r, n, pending], ['ready', 4, 3]);
});
test('확인 중 오류는 실패로 보고 계속 시도', async () => {
  let n = 0;
  const r = await waitUntilReachable(URL_, opts({ probe: async () => { if (++n < 3) throw new Error('x'); return true; } }));
  assert.strictEqual(r, 'ready');
});
test('끝내 안 열리면 timeout', async () => {
  assert.strictEqual(await waitUntilReachable(URL_, opts({ timeoutMs: 40, probe: async () => false })), 'timeout');
});
test('대기 중 세션을 끄면 즉시 aborted', async () => {
  const ac = new AbortController(); const t = Date.now();
  setTimeout(() => ac.abort(), 20);
  const r = await waitUntilReachable(URL_, opts({ signal: ac.signal, timeoutMs: 60000, intervalMs: 60000, probe: async () => false }));
  assert.strictEqual(r, 'aborted'); assert.ok(Date.now() - t < 2000);
});
test('감시: 잠깐 끊기면 알리지 않고, 계속 끊기면 한 번만 알리고, 복구되면 알린다', async () => {
  const script = [true, false, false, true, false, false, false, false, false, true, true];
  const events = []; const ac = new AbortController(); let i = 0;
  await monitorReachability(URL_, {
    signal: ac.signal, intervalMs: 1, retryMs: 1, failuresBeforeLost: 3,
    probe: async () => { if (i === script.length) { ac.abort(); return true; } return script[i++]; },
    onLost: () => events.push('lost@' + i), onRecovered: () => events.push('recovered@' + i),
  });
  assert.deepStrictEqual(events, ['lost@7', 'recovered@10']);
});
test('실제 네트워크: 없는 주소는 false', { skip: !process.env.NETWORK }, async () => {
  const s = new AbortController().signal;
  assert.strictEqual(await isReachable('https://nope-zz-readiness-test.trycloudflare.com', s), false);
});
