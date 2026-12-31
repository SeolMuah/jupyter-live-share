import * as vscode from 'vscode';
import { TunnelManager } from '../server/tunnel';
import { monitorReachability, waitUntilReachable } from '../server/tunnelReadiness';
import { getViewerCount } from '../server/wsServer';
import { StatusBarManager } from './statusBar';
import { SessionViewProvider } from './sidebarView';
import { Logger } from '../utils/logger';

// 평소에는 몇 초 안에 열리므로 이만큼은 조용히 기다리고, 넘으면 "준비 중"으로 안내한다.
const READINESS_GRACE_MS = 8000;
const READINESS_TIMEOUT_MS = 30 * 60 * 1000;
const RECREATE = '터널 다시 만들기';

export interface TunnelContext {
  /** 다운로드한 cloudflared를 두는 폴더 (globalStorage) */
  storageDir: string;
  port: number;
  teacherToken: string;
  /** 세션이 끝나면 취소되는 신호. 취소된 뒤에는 화면을 절대 갱신하지 않는다. */
  sessionSignal: AbortSignal;
  statusBar: StatusBarManager;
  sidebarView?: SessionViewProvider;
}

interface ActiveTunnel {
  manager: TunnelManager;
  abort: AbortController;
  lost: boolean;
}

let active: ActiveTunnel | null = null;
// 만드는 중인 터널. 주소를 받으면 active가 되고, 그때까지 기존 터널은 살려 둔다.
let pending: ActiveTunnel | null = null;

function dispose(tunnel: ActiveTunnel | null): void {
  if (active === tunnel) active = null;
  if (pending === tunnel) pending = null;
  tunnel?.abort.abort();
  tunnel?.manager.stop();
}

/** 터널을 모두 닫고 진행 중인 확인 작업을 취소한다. 동기 함수라 프로세스 종료 시에도 쓸 수 있다. */
export function closeTunnel(): void {
  dispose(pending);
  dispose(active);
}

/** 주소를 클립보드에 복사한다. 복사에 실패해도 수업 진행을 막지 않는다. */
export async function copyUrl(url: string): Promise<void> {
  try {
    await vscode.env.clipboard.writeText(url);
  } catch (err) {
    Logger.warn(`Failed to copy URL: ${err}`);
  }
}

/**
 * 터널을 만들고 공개 주소를 안내한다. 터널을 만들지 못했으면 false.
 * 주소가 실제로 열리는지 확인하는 일과 이후 감시는 이 함수가 끝난 뒤에도 뒤에서 이어진다.
 */
export async function openTunnel(
  ctx: TunnelContext,
  onProgress: (message: string) => void
): Promise<boolean> {
  if (ctx.sessionSignal.aborted) return false;
  dispose(pending);

  const mine: ActiveTunnel = {
    manager: new TunnelManager(ctx.storageDir),
    abort: new AbortController(),
    lost: false,
  };
  pending = mine;
  const { signal } = mine.abort;

  mine.manager.onUnexpectedExit = () => {
    if (active !== mine) return;
    dispose(mine);
    mine.lost = true;
    ctx.sidebarView?.updateState({ tunnelStatus: '터널 끊김: 학생이 접속할 수 없습니다' });
    // 이미 새 터널을 만드는 중이면 그 결과가 곧 안내된다
    if (!pending) offerRecreate(ctx, mine, '공유 터널이 종료되어 학생이 접속할 수 없습니다.');
  };

  let url: string;
  try {
    // 세션을 끄면 다운로드나 재시도를 기다리지 않고 바로 빠져나온다
    url = await untilAborted(mine.manager.start(ctx.port, onProgress), signal);
  } catch (err) {
    if (signal.aborted) return false;
    Logger.warn(`Tunnel failed: ${err}`);
    dispose(mine);
    return false;
  }
  if (signal.aborted) return false;
  pending = null;
  dispose(active);
  active = mine;

  ctx.statusBar.show(getViewerCount(), url);
  ctx.sidebarView?.updateState({ url, tunnelStatus: '주소가 열리는지 확인 중...' });
  // 학생 배포용 주소이므로 교사 토큰을 붙이지 않는다
  await copyUrl(url);
  Logger.info(`Public URL: ${url}`);

  onProgress('주소가 열리는지 확인 중...');
  const quick = await waitUntilReachable(url, {
    signal,
    timeoutMs: READINESS_GRACE_MS,
    intervalMs: 2000,
  });
  if (quick === 'ready') {
    void watch(ctx, mine, url);
  } else if (quick === 'timeout') {
    void waitThenWatch(ctx, mine, url);
  }
  return true;
}

/** 학생이 접속할 수 있는 상태가 되었음을 알린다. */
export function announceReady(url: string, teacherToken: string): void {
  vscode.window.showInformationMessage(
    `Code Class Live Sharing started! URL copied to clipboard: ${url}`,
    'Open in Browser'
  ).then((choice) => {
    if (choice === 'Open in Browser') {
      // 선생님 본인이 여는 탭: URL 프래그먼트로 교사 토큰을 전달해
      // teacherPanel로 조인시킨다(학생 수 미집계 + 교사 권한).
      // 프래그먼트(#)는 서버/터널/프록시 로그에 남지 않고, 뷰어가 로드 즉시
      // 주소창에서 제거한다. 클립보드의 학생용 URL에는 붙지 않는다.
      vscode.env.openExternal(vscode.Uri.parse(`${url}#tt=${teacherToken}`));
    }
  });
}

/** 주소가 늦게 열리는 동안 사이드바에 경과를 표시하고, 열리면 알린다. */
async function waitThenWatch(ctx: TunnelContext, mine: ActiveTunnel, url: string): Promise<void> {
  Logger.warn(`Tunnel URL is not reachable yet, waiting: ${url}`);
  const startedAt = Date.now();
  const showPending = (elapsedMs: number) => {
    const minutes = Math.floor(elapsedMs / 60000);
    ctx.sidebarView?.updateState({
      tunnelStatus: `주소 준비 중${minutes > 0 ? ` (${minutes}분 경과)` : ''}: 세션을 끄지 말고 기다려 주세요`,
    });
  };
  showPending(0);
  vscode.window.showWarningMessage(
    '공유 주소가 아직 열리지 않습니다. Cloudflare 등록이 늦어지는 중이며 10분 넘게 걸릴 수 있습니다. ' +
    '세션을 다시 시작하면 처음부터 기다려야 하니 그대로 두세요. 열리면 알려 드립니다.'
  );

  const result = await waitUntilReachable(url, {
    signal: mine.abort.signal,
    timeoutMs: READINESS_TIMEOUT_MS,
    onPending: showPending,
  });
  if (result === 'aborted') return;
  if (result === 'ready') {
    Logger.info(`Tunnel URL became reachable after ${Math.round((Date.now() - startedAt) / 1000)}s`);
    await copyUrl(url);
    await watch(ctx, mine, url);
    return;
  }
  Logger.error('Tunnel URL did not become reachable in time');
  mine.lost = true;
  ctx.sidebarView?.updateState({ tunnelStatus: '주소 열기 실패: 30분 동안 열리지 않았습니다' });
  offerRecreate(ctx, mine, '30분 동안 공유 주소가 열리지 않았습니다.');
}

/** 열린 주소를 안내하고, 수업이 끝날 때까지 계속 열려 있는지 감시한다. */
async function watch(ctx: TunnelContext, mine: ActiveTunnel, url: string): Promise<void> {
  if (mine.abort.signal.aborted) return;
  ctx.sidebarView?.updateState({ tunnelStatus: undefined });
  announceReady(url, ctx.teacherToken);

  await monitorReachability(url, {
    signal: mine.abort.signal,
    onLost: () => {
      mine.lost = true;
      Logger.warn(`Tunnel URL is no longer reachable: ${url}`);
      ctx.sidebarView?.updateState({ tunnelStatus: '주소 연결 끊김: 복구를 기다리는 중' });
      offerRecreate(
        ctx,
        mine,
        '공유 주소에 연결되지 않습니다. 인터넷 연결을 확인해 주세요. 복구되면 같은 주소로 다시 이어집니다.'
      );
    },
    onRecovered: () => {
      mine.lost = false;
      // 새 터널을 만드는 사이에 원래 주소가 살아났으면, 학생이 이미 가진 주소를 그대로 쓴다
      dispose(pending);
      Logger.info(`Tunnel URL is reachable again: ${url}`);
      ctx.sidebarView?.updateState({ tunnelStatus: undefined });
      vscode.window.showInformationMessage('공유 주소가 다시 연결되었습니다. 주소는 그대로입니다.');
    },
  });
}

/** 터널을 다시 만들지 묻는다. 새 터널은 주소가 바뀌므로 자동으로 만들지 않는다. */
function offerRecreate(ctx: TunnelContext, broken: ActiveTunnel, message: string): void {
  vscode.window.showErrorMessage(
    `${message} 터널을 다시 만들면 주소가 바뀌므로 학생에게 새 주소를 공유해야 합니다.`,
    RECREATE
  ).then(async (choice) => {
    if (choice !== RECREATE || ctx.sessionSignal.aborted || pending) return;
    // 알림을 늦게 눌렀을 때: 이미 새 터널이 있거나 복구됐으면 멀쩡한 주소를 버리지 않는다
    if ((active && active !== broken) || !broken.lost) {
      vscode.window.showInformationMessage('공유 주소가 이미 복구되어 그대로 사용합니다.');
      return;
    }
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: '공유 터널을 다시 만드는 중...' },
      async (progress) => {
        const opened = await openTunnel(ctx, (m) => progress.report({ message: m }));
        if (opened || ctx.sessionSignal.aborted || !broken.lost) return;
        ctx.sidebarView?.updateState({ tunnelStatus: '터널 만들기 실패: 학생이 접속할 수 없습니다' });
        offerRecreate(ctx, broken, '터널을 다시 만들지 못했습니다. 인터넷 연결을 확인해 주세요.');
      }
    );
  });
}

function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new Error('Tunnel closed'));
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}
