import express from 'express';
import * as http from 'http';
import * as net from 'net';
import * as path from 'path';
import * as fs from 'fs';
import * as crypto from 'crypto';
import { Logger } from '../utils/logger';
import { getWatchMode, getCurrentFileUri, getCurrentFileName, getCurrentContent } from '../notebook/watcher';
import { startPoll, endPoll, getTeacherToken } from './wsServer';

let server: http.Server | null = null;
const activeConnections = new Set<net.Socket>();

// 설정한 포트를 다른 프로그램이 쓰고 있을 때 이어서 시도할 포트 수
const FALLBACK_PORT_COUNT = 20;

/** 현재 서버가 실제로 쓰는 포트. 설정값과 다를 수 있으므로 접속에는 반드시 이 값을 쓴다. */
export function getServerPort(): number | null {
  const address = server?.address();
  return address && typeof address === 'object' ? address.port : null;
}

/**
 * @param bindAddress listen 인터페이스. 기본 127.0.0.1(루프백). cloudflared가 127.0.0.1로
 *        접속하므로 터널 공유에 손실이 없고, 터널 실패 폴백 시 LAN 노출도 차단된다.
 *
 * 포트를 다른 프로그램이 쓰고 있으면 다음 빈 포트를 쓴다. 점유한 프로세스를 종료하지 않는다:
 * 다른 VS Code 창의 수업이나 확장 자신이 점유자일 수 있기 때문이다. 단 0.0.0.0은 학생이
 * http://IP:포트 로 직접 접속하는 방식이라 포트가 바뀌면 안 되므로 에러로 알린다.
 */
export async function startHttpServer(
  port: number,
  bindAddress = '127.0.0.1'
): Promise<http.Server> {
  const app = createApp();
  const lastPort = bindAddress === '127.0.0.1' ? Math.min(port + FALLBACK_PORT_COUNT, 65535) : port;

  for (let candidate = port; ; candidate++) {
    try {
      // macOS는 다른 앱이 127.0.0.1:포트를 쓰고 있어도 0.0.0.0 listen을 허용한다. 그러면 터널과
      // 미리보기가 그 앱에 연결되므로, 127.0.0.1에서도 비어 있는지 먼저 확인한다.
      if (bindAddress !== '127.0.0.1') await assertFree(candidate, '127.0.0.1');
      const listening = await listen(app, candidate, bindAddress);
      server = listening;
      Logger.info(`HTTP server started on ${bindAddress}:${candidate}`);
      return listening;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      // EACCES: Windows가 예약해 둔 포트 범위에 걸린 경우
      if (code !== 'EADDRINUSE' && code !== 'EACCES') {
        Logger.error('HTTP server error', err);
        throw err;
      }
      Logger.warn(`Port ${candidate} is not available (${code})`);
      if (candidate >= lastPort) {
        throw new Error(
          port === lastPort
            ? `Port ${port} is already in use. Close the application using it or change the port in settings (codeClassLive.port).`
            : `Ports ${port}-${lastPort} are all in use. Change the port in settings (codeClassLive.port).`
        );
      }
    }
  }
}

function assertFree(port: number, host: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(port, host, () => probe.close(() => resolve()));
  });
}

function listen(app: express.Express, port: number, bindAddress: string): Promise<http.Server> {
  return new Promise((resolve, reject) => {
    const candidate = http.createServer(app);

    // 활성 연결 추적 (강제 종료 시 즉시 정리 가능하도록)
    candidate.on('connection', (socket: net.Socket) => {
      activeConnections.add(socket);
      // 터널 뒤 학생 연결은 갑자기 끊기며(ECONNRESET/EPIPE) raw 소켓 error를 낸다.
      // 리스너가 없으면 프로세스 uncaughtException으로 번질 수 있으므로 명시적으로 흡수한다.
      socket.on('error', () => { /* 원격 급단절 흡수 */ });
      socket.on('close', () => {
        activeConnections.delete(socket);
      });
    });
    // 시작에 성공한 뒤의 오류는 reject가 무시되므로 로그로 남긴다
    candidate.on('error', (err) => {
      if (candidate.listening) Logger.error('HTTP server error', err);
      reject(err);
    });
    candidate.listen(port, bindAddress, () => resolve(candidate));
  });
}

function createApp(): express.Express {
  const app = express();

  // 보안 응답 헤더 (모든 응답에 적용) — CSP는 index.html <meta>에서 관리하므로 여기서 설정하지 않는다
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    next();
  });

  // 정적 파일 서빙 (브라우저 뷰어) — 캐시 완전 비활성화
  // 학생 브라우저가 구버전 JS/CSS를 캐시하면 실시간 동기화 버그 발생
  const viewerPath = path.join(__dirname, 'viewer');
  app.use(express.static(viewerPath, {
    etag: false,
    lastModified: false,
    setHeaders: (res) => {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
    },
  }));

  app.use(express.json());

  // Localhost-only middleware for API routes
  const requireLocalhost: express.RequestHandler = (req, res, next) => {
    const addr = req.socket.remoteAddress;
    if (addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1') {
      next();
    } else {
      res.status(403).json({ error: 'Forbidden' });
    }
  };

  // 교사 토큰 검증 미들웨어 — /api/poll/* 는 requireLocalhost만으로는 안전하지 않다
  // (Cloudflare 터널을 거치면 원격 학생의 요청도 remoteAddress가 127.0.0.1로 보임).
  // constant-time 비교로 토큰을 검증해 실제 교사(확장 프로세스)만 호출을 허용한다.
  const requireTeacherToken: express.RequestHandler = (req, res, next) => {
    const token = getTeacherToken();
    const provided = req.header('x-teacher-token');
    if (!token || typeof provided !== 'string' || !provided) {
      res.status(403).json({ error: 'Forbidden' });
      return;
    }
    const a = Buffer.from(provided);
    const b = Buffer.from(token);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      res.status(403).json({ error: 'Forbidden' });
      return;
    }
    next();
  };

  // Health check
  app.get('/health', (_req, res) => {
    res.json({ status: 'ok' });
  });

  // 파일 다운로드 (메모리 기반 - 저장하지 않은 수정사항도 포함)
  app.get('/download', (_req, res) => {
    const fileName = getCurrentFileName();
    if (!fileName) {
      res.status(404).json({ error: 'No file is currently being shared' });
      return;
    }

    // 이미지 모드: 학생 화면엔 최적화본이 보이지만 다운로드는 '원본 파일'을 제공
    if (getWatchMode() === 'image') {
      const uri = getCurrentFileUri();
      if (uri) {
        try {
          const buf = fs.readFileSync(uri.fsPath);
          const ext = path.extname(uri.fsPath).toLowerCase();
          const mimeMap: Record<string, string> = {
            '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
            '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp', '.svg': 'image/svg+xml',
          };
          res.setHeader('Content-Type', mimeMap[ext] || 'application/octet-stream');
          res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(fileName)}`);
          res.send(buf);
          return;
        } catch {
          res.status(404).json({ error: 'Image file not readable' });
          return;
        }
      }
    }

    const current = getCurrentContent();
    if (!current) {
      res.status(404).json({ error: 'No content available' });
      return;
    }

    const contentType = current.mode === 'notebook'
      ? 'application/json'
      : 'text/plain';

    res.setHeader('Content-Type', `${contentType}; charset=utf-8`);
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(fileName)}`);
    res.send(current.content);
  });

  // Poll API (VS Code에서 사용)
  app.post('/api/poll/start', requireLocalhost, requireTeacherToken, (req, res) => {
    const { question, optionCount, options } = req.body;
    const q = typeof question === 'string' ? question.trim() : '';
    const count = Math.min(Math.max(Number(optionCount) || 2, 2), 10);
    const pollId = Date.now().toString();
    const sanitizedOptions = Array.isArray(options)
      ? options.map((o: unknown) => String(o || '').trim().slice(0, 100))
      : undefined;
    startPoll(q, count, pollId, sanitizedOptions);
    res.json({ success: true, pollId });
  });

  app.post('/api/poll/end', requireLocalhost, requireTeacherToken, (_req, res) => {
    const result = endPoll();
    if (!result) {
      res.status(404).json({ error: 'No active poll' });
      return;
    }
    res.json({ success: true, ...result });
  });

  // 뷰어 진입점
  app.get('/', (_req, res) => {
    res.sendFile(path.join(viewerPath, 'index.html'));
  });

  return app;
}

export function stopHttpServer(): Promise<void> {
  return new Promise((resolve) => {
    // 닫을 서버를 먼저 붙잡아 둔다. 전역 변수로 닫으면 그 사이 시작된 새 서버를 대신 닫고
    // 원래 서버는 포트를 쥔 채 남을 수 있다.
    const closing = server;
    server = null;
    if (!closing) {
      resolve();
      return;
    }

    const SHUTDOWN_TIMEOUT = 3000;

    // 타임아웃: 정상 종료가 안 되면 강제로 끝냄
    const forceShutdown = setTimeout(() => {
      Logger.warn('HTTP server graceful shutdown timed out, destroying connections');
      destroyAllConnections();
      resolve();
    }, SHUTDOWN_TIMEOUT);

    // 먼저 새 연결 수락 중지
    closing.close(() => {
      clearTimeout(forceShutdown);
      Logger.info('HTTP server stopped');
      resolve();
    });

    // 기존 활성 연결 즉시 종료 (빠른 shutdown을 위해)
    destroyAllConnections();
  });
}

/**
 * 동기적으로 서버를 강제 종료한다 (프로세스 exit 핸들러용)
 */
export function forceStopHttpServer(): void {
  destroyAllConnections();
  if (server) {
    try {
      server.close();
    } catch {
      // 이미 닫힌 경우 무시
    }
    server = null;
  }
  Logger.info('HTTP server force-stopped');
}

function destroyAllConnections(): void {
  for (const socket of activeConnections) {
    try {
      socket.destroy();
    } catch {
      // 이미 닫힌 소켓 무시
    }
  }
  activeConnections.clear();
}
