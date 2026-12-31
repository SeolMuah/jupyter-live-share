import * as https from 'https';
import * as net from 'net';

// cloudflared는 주소를 발급받는 즉시 출력하지만, Cloudflare가 그 주소를 DNS에 올리기까지
// 수 분 이상 걸릴 수 있다(cloudflare/cloudflared#1835, 2026-12-30 실측 약 12분).
// 그 사이에 접속하면 브라우저가 "연결할 수 없음"을 띄우므로, 실제로 열리는지 따로 확인한다.

const REQUEST_TIMEOUT_MS = 8000;

export interface WaitOptions {
  signal: AbortSignal;
  timeoutMs: number;
  intervalMs?: number;
  /** 확인이 한 번 실패할 때마다 호출된다 (경과 시간 표시용) */
  onPending?: (elapsedMs: number) => void;
  /** 테스트용 주입 지점 */
  probe?: (url: string, signal: AbortSignal) => Promise<boolean>;
}

export type WaitResult = 'ready' | 'timeout' | 'aborted';

export async function waitUntilReachable(url: string, options: WaitOptions): Promise<WaitResult> {
  const { signal, timeoutMs, intervalMs = 10000, onPending, probe = isReachable } = options;
  const startedAt = Date.now();

  while (!signal.aborted) {
    const ready = await probe(url, signal).catch(() => false);
    if (signal.aborted) break;
    if (ready) return 'ready';

    const elapsed = Date.now() - startedAt;
    if (elapsed >= timeoutMs) return 'timeout';
    onPending?.(elapsed);
    await delay(Math.min(intervalMs, timeoutMs - elapsed), signal);
  }
  return 'aborted';
}

export interface MonitorOptions {
  signal: AbortSignal;
  onLost: () => void;
  onRecovered: () => void;
  intervalMs?: number;
  /** 한 번 실패한 뒤 다시 확인하는 간격 */
  retryMs?: number;
  /** 순간적인 끊김에 알리지 않도록, 연속으로 이만큼 실패해야 끊긴 것으로 본다 */
  failuresBeforeLost?: number;
  probe?: (url: string, signal: AbortSignal) => Promise<boolean>;
}

/**
 * 열린 주소가 계속 열려 있는지 감시한다. cloudflared가 살아 있어도 연결만 끊길 수 있어
 * 프로세스 종료 감지만으로는 부족하다. signal이 취소될 때까지 끝나지 않는다.
 */
export async function monitorReachability(url: string, options: MonitorOptions): Promise<void> {
  const {
    signal, onLost, onRecovered,
    intervalMs = 60000, retryMs = 15000, failuresBeforeLost = 3, probe = isReachable,
  } = options;
  let failures = 0;

  for (;;) {
    await delay(failures > 0 ? retryMs : intervalMs, signal);
    if (signal.aborted) return;
    const ok = await probe(url, signal).catch(() => false);
    if (signal.aborted) return;

    if (ok) {
      if (failures >= failuresBeforeLost) onRecovered();
      failures = 0;
    } else {
      failures++;
      if (failures === failuresBeforeLost) onLost();
    }
  }
}

/**
 * 공개 주소가 실제로 열리는지 1회 확인한다.
 * 시스템 DNS로 먼저 조회하면 "없는 주소"라는 응답이 이 컴퓨터에 캐시되어, 등록된 뒤에도
 * 한동안 강사 브라우저에서 열리지 않는다. 그래서 DNS-over-HTTPS로 조회하고 그 IP로 접속한다.
 */
export async function isReachable(url: string, signal: AbortSignal): Promise<boolean> {
  const hostname = new URL(url).hostname;
  let ip: string | null;
  try {
    ip = await resolveOverHttps(hostname, signal);
  } catch {
    // DoH가 막힌 네트워크에서는 시스템 DNS로 확인한다
    return (await get({ host: hostname, path: '/health' }, signal)).status === 200;
  }
  if (!ip) return false;

  const res = await get(
    { host: ip, servername: hostname, path: '/health', headers: { Host: hostname } },
    signal
  );
  return res.status === 200;
}

/** 등록된 IPv4 주소. 아직 등록되지 않았으면 null, 조회 자체가 실패하면 예외. */
async function resolveOverHttps(hostname: string, signal: AbortSignal): Promise<string | null> {
  const res = await get(
    {
      host: 'cloudflare-dns.com',
      path: `/dns-query?name=${encodeURIComponent(hostname)}&type=A`,
      headers: { Accept: 'application/dns-json' },
    },
    signal
  );
  if (res.status !== 200) throw new Error(`DNS query failed with status ${res.status}`);
  const answers = (JSON.parse(res.body) as { Answer?: { data: string }[] }).Answer ?? [];
  return answers.map((a) => a.data).find((d) => net.isIPv4(d)) ?? null;
}

function get(options: https.RequestOptions, signal: AbortSignal): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = https.get({ ...options, signal, agent: false }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      res.on('error', reject);
    });
    req.setTimeout(REQUEST_TIMEOUT_MS, () => req.destroy(new Error('Request timed out')));
    req.on('error', reject);
  });
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done);
  });
}
