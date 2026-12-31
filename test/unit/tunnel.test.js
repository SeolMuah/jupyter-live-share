const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
require('./register');
const { TunnelManager } = require('../../src/server/tunnel.ts');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// PATH 앞에 가짜 cloudflared를 둔다. 실행될 때마다 인자를 runs 파일에 남긴다.
function fakeCloudflared(body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-cloudflared-'));
  const runs = path.join(dir, 'runs');
  fs.writeFileSync(path.join(dir, 'cloudflared'),
    `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "cloudflared version 2099.1.1"; exit 0; fi\necho "$@" >> "${runs}"\n${body}\n`,
    { mode: 0o755 });
  const oldPath = process.env.PATH;
  process.env.PATH = `${dir}:${oldPath}`;
  return {
    runs: () => (fs.existsSync(runs) ? fs.readFileSync(runs, 'utf8').trim().split('\n') : []),
    restore: () => { process.env.PATH = oldPath; fs.rmSync(dir, { recursive: true, force: true }); },
  };
}
const options = { skip: process.platform === 'win32' };
const PRINT_URL = 'echo "https://abc-def.trycloudflare.com" >&2';

test('생성 중에 끄면 재시도로 터널을 되살리지 않는다', options, async () => {
  const fake = fakeCloudflared('exec sleep 30');
  try {
    const t = new TunnelManager(os.tmpdir());
    const started = assert.rejects(t.start(1234));
    while (fake.runs().length === 0) await sleep(20);
    t.stop();
    await started; await sleep(2500);
    assert.strictEqual(fake.runs().length, 1);
  } finally { fake.restore(); }
});
test('localhost가 아닌 127.0.0.1로 연결하고, 스스로 죽으면 알린다', options, async () => {
  const fake = fakeCloudflared(`${PRINT_URL}\nsleep 0.3`);
  try {
    const t = new TunnelManager(os.tmpdir()); let exits = 0;
    t.onUnexpectedExit = () => exits++;
    assert.strictEqual(await t.start(1234), 'https://abc-def.trycloudflare.com');
    assert.match(fake.runs()[0], /http:\/\/127\.0\.0\.1:1234/);
    await sleep(800); assert.strictEqual(exits, 1);
  } finally { fake.restore(); }
});
test('생성 실패 문구에 나오는 api 주소를 공유 주소로 읽지 않는다', options, async () => {
  const fake = fakeCloudflared(`echo 'failed to request quick Tunnel: Post "https://api.trycloudflare.com/tunnel": dial tcp: lookup failed' >&2\nexit 1`);
  try {
    await assert.rejects(new TunnelManager(os.tmpdir()).start(1234));
    assert.strictEqual(fake.runs().length, 3);
  } finally { fake.restore(); }
});
test('직접 끈 경우에는 끊김으로 알리지 않는다', options, async () => {
  const fake = fakeCloudflared(`${PRINT_URL}\nexec sleep 30`);
  try {
    const t = new TunnelManager(os.tmpdir()); let exits = 0;
    t.onUnexpectedExit = () => exits++;
    await t.start(1234); t.stop(); await sleep(400);
    assert.strictEqual(exits, 0);
  } finally { fake.restore(); }
});
