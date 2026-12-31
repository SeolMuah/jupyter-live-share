/* viewer.js - Main viewer application */

(function () {
  'use strict';

  // VS Code Webview detection
  const isVSCodeWebview = typeof window.__VSCODE_WEBVIEW__ !== 'undefined';
  let vscodeApi = null;
  if (isVSCodeWebview) {
    try { vscodeApi = acquireVsCodeApi(); } catch(e) { /* ignore */ }
  }

  // State
  let notebookCells = [];
  let needsPin = false;
  let documentType = 'notebook'; // 'notebook' | 'plaintext'
  let currentDocument = null;

  // Scroll priority: cursor:position이 scroll:sync보다 우선
  let lastCursorScrollTime = 0;
  const CURSOR_SCROLL_PRIORITY_MS = 300;

  // 프리뷰가 에디터를 따라 프로그램적으로 스크롤한 직후, 그 스크롤이 scroll:sync로 재전송(에코)되지 않도록 억제
  let lastProgrammaticScrollTime = 0;
  const PROGRAMMATIC_SCROLL_SUPPRESS_MS = 250;

  // 셀 추가/삭제(cells:structure) 직후 억제창. 셀을 지우면 교사 쪽 선택/뷰포트가 바뀌어
  // 서버가 focus:cell·scroll:sync를 연달아 보내는데, 그 auto-scroll이 handleStructureChange가
  // 이미 보존해 둔 앵커 위치를 덮어써 학생 화면이 맨 위로 튄다(특히 상단 마크다운 셀 삭제 시).
  // 이 창 동안은 파생 focus/scroll의 '스크롤'만 억제한다(활성 셀 하이라이트는 계속 갱신).
  // 창 밖의 '의도적 셀 클릭' 추종은 그대로 동작한다.
  let lastStructureChangeTime = 0;
  const STRUCTURE_SETTLE_MS = 400;

  // 가로 스크롤 프록시 상태 — init()이 로드 직후 실행되며 toggleChat→updateHScrollProxy에서
  // 즉시 참조하므로 반드시 상단에 선언(TDZ 방지). 아래 함수 정의부에서 사용.
  let hScrollProxy = null;
  let hScrollSyncing = false;

  // 교사 브라우저 탭 식별: 확장이 'Open in Browser'로 열 때 URL 프래그먼트(#tt=토큰)로
  // teacherToken을 전달한다. 이 토큰으로 teacherPanel 조인해 학생 수(viewerCount)에
  // 집계되지 않게 한다. 주소창 노출·실수 공유를 막기 위해 URL에서 즉시 제거하고,
  // sessionStorage(탭 전용 — 새로고침은 생존, 링크 복사로는 전파 안 됨)에 보관한다.
  let teacherTabToken = null;
  try {
    const ttMatch = (location.hash || '').match(/[#&]tt=([0-9a-f]+)/);
    if (ttMatch) {
      teacherTabToken = ttMatch[1];
      sessionStorage.setItem('jls-teacher-token', teacherTabToken);
      history.replaceState(null, '', location.pathname + location.search);
    } else {
      teacherTabToken = sessionStorage.getItem('jls-teacher-token');
    }
  } catch (e) { /* sessionStorage/replaceState 불가 환경 무시 — 학생으로 동작 */ }

  // 교사 토큰이 서버에서 거부(4003)된 뒤에는 재접속이 없으므로 상태 문구를 안내로 고정
  let teacherTokenRejected = false;
  let sessionFull = false; // 정원 초과로 거부됨. 자리가 나면 websocket.js가 자동으로 다시 접속한다.

  // Chat/Poll state
  let myNickname = '';
  let isTeacher = location.hostname === 'localhost' || location.hostname === '127.0.0.1' || !!window.__TEACHER_PREVIEW__ || !!teacherTabToken;
  const isTeacherPreview = !!window.__TEACHER_PREVIEW__;
  let teacherTokenPollTimer = null; // Teacher Preview 자기 치유: 확장에 토큰을 주기적으로 요청
  let chatVisible = false;
  let unreadCount = 0;
  let currentPollId = null;
  let hasVoted = false;
  let lastUsedPin = null;

  const MAX_CHAT_DOM = 200;

  // === File Tree state (강사 탐색기) ===
  // explorer:tree를 한 번이라도 받기 전에는 패널·Files 버튼을 아예 노출하지 않는다
  // (shareExplorer 설정이 꺼진 세션 대응).
  let fileTreeData = null;          // 마지막으로 수신한 explorer:tree payload
  let fileTreeReceived = false;
  let fileTreeVisible = true;       // 넓은 화면(in-flow) 표시 여부 — localStorage로 유지
  try { fileTreeVisible = localStorage.getItem('jls-tree-visible') !== 'false'; } catch (e) { /* 무시 */ }
  let fileTreeForcedOpen = false;   // 여유 부족 상태에서 버튼으로 '강제로 연' 상태 (세션 한정, 비영속)
  const expandedTreePaths = new Set(); // 펼쳐진 디렉터리 경로 — 재렌더 시 상태 보존
  let treeRowByPath = new Map();    // path → { row, childrenBox|null } (렌더마다 재구축)
  let activeFilePath = null;        // 마지막 filePath — explorer:tree가 늦게 와도 렌더 시 적용
  const pendingExpandPaths = new Set(); // '더 보기' 요청을 보낸 경로 (중복 요청 방지)
  // 반응형 모드 감지: 고정 브레이크포인트가 아니라 '실제 여유 공간'으로 동적 판정.
  // 필요폭 = 트리 240 + 코드 992(판서 좌표계 고정폭) + (채팅이 열려 있으면 채팅 실측 폭).
  // 채팅을 닫으면(또는 접으면) 같은 뷰포트에서도 여유가 생겨 트리가 자동으로 in-flow 표시된다.
  const TREE_PANEL_WIDTH = 240;
  const CODE_AREA_WIDTH = 992;
  const TREE_MODE_BUFFER = 24; // 스크롤바/보더 여유
  let lastTreeNarrow = null;   // 모드 전환 감지용 (전환 시 드로어 상태 정리)

  // === Terminal share state (강사 터미널 미러링) ===
  // 강사가 공유를 켜기 전(terminal:state/terminal:full의 sharing:true 수신 전)에는
  // 하단 툴바의 Terminal 버튼조차 노출하지 않는다. Explorer 버튼(fileTreeReceived)과 같은 방식.
  let terminalSharing = false;   // 강사가 현재 터미널을 공유 중인가
  let terminalVisible = false;   // 학생이 패널을 열었는가 (기본 닫힘, localStorage 복원 안 함)
  let terminalHasNew = false;    // 닫힌 상태에서 새 명령이 도착했는가 (배지)
  let terminalHeight = 0;        // 패널 높이(px). 높이만 localStorage로 유지한다
  const TERMINAL_MIN_HEIGHT = 120;
  const TERMINAL_HEIGHT_KEY = 'jls-terminal-height';

  // DOM elements
  const pinScreen = document.getElementById('pin-screen');
  const pinInput = document.getElementById('pin-input');
  const pinSubmit = document.getElementById('pin-submit');
  const pinError = document.getElementById('pin-error');
  const nameScreen = document.getElementById('name-screen');
  const nameInput = document.getElementById('name-input');
  const nameSubmit = document.getElementById('name-submit');
  const connectionStatus = document.getElementById('connection-status');
  const statusText = document.getElementById('status-text');
  const fileName = document.getElementById('file-name');
  const viewerCount = document.getElementById('viewer-count');
  const notebookContainer = document.getElementById('notebook-cells');
  const toolbar = document.getElementById('toolbar');
  const themeToggle = document.getElementById('theme-toggle');
  const btnDownload = document.getElementById('btn-download');
  // 하단 툴바 전체 복사 버튼 — VS Code webview 템플릿에만 존재 (웹은 헤더 Copy 사용).
  // 웹뷰는 폭이 좁아 헤더 오른쪽 끝 Copy까지 가로 스크롤이 필요했던 불편 해소.
  const btnCopy = document.getElementById('btn-copy');

  // Layout
  const appLayout = document.getElementById('app-layout');

  // Chat elements
  const chatPanel = document.getElementById('chat-panel');
  const chatMessages = document.getElementById('chat-messages');
  const chatInput = document.getElementById('chat-input');
  const chatSend = document.getElementById('chat-send');
  const chatClose = document.getElementById('chat-close');
  const chatCollapse = document.getElementById('chat-collapse');
  const chatResizeHandle = document.getElementById('chat-resize-handle');
  const chatEdgeTab = document.getElementById('chat-edge-tab');
  const chatEdgeBadge = document.getElementById('chat-edge-badge');
  const chatEmptyState = document.getElementById('chat-empty-state');
  const btnChat = document.getElementById('btn-chat');

  // Poll elements
  const pollBanner = document.getElementById('poll-banner');
  const pollModal = document.getElementById('poll-modal');
  const pollQuestionInput = document.getElementById('poll-question-input');
  const pollOptionCount = document.getElementById('poll-option-count');
  const pollModalCancel = document.getElementById('poll-modal-cancel');
  const pollModalStart = document.getElementById('poll-modal-start');
  const pollModeSelect = document.getElementById('poll-mode-select');
  const pollNumberMode = document.getElementById('poll-number-mode');
  const pollTextMode = document.getElementById('poll-text-mode');
  const pollTextOptions = document.getElementById('poll-text-options');
  const btnPoll = document.getElementById('btn-poll');
  const btnEndPoll = document.getElementById('btn-end-poll');

  // File tree elements
  const fileTreePanel = document.getElementById('file-tree-panel');
  const fileTreeRootEl = document.getElementById('file-tree-root');
  const fileTreeBody = document.getElementById('file-tree-body');
  const fileTreeClose = document.getElementById('file-tree-close');
  const btnFiles = document.getElementById('btn-files');

  // Terminal elements (터미널 공유가 배포되지 않은 호스트에서는 전부 null. 모든 참조에 ?. 사용)
  const btnTerminal = document.getElementById('btn-terminal');
  const terminalBadge = document.getElementById('terminal-badge');
  const terminalPanel = document.getElementById('terminal-panel');
  const terminalResizeHandle = document.getElementById('terminal-resize-handle');
  const terminalBody = document.getElementById('terminal-body');
  const terminalTitle = document.getElementById('terminal-title');
  const terminalClose = document.getElementById('terminal-close');
  const terminalJumpBottom = document.getElementById('terminal-jump-bottom');

  // 한글 등 IME 조합 중 Enter는 "글자 확정"이지 제출이 아니다. 조합 확정 Enter와 제출 Enter가
  // keydown을 연달아 발생시켜 채팅이 2번 전송되고, 두 번째가 서버 rate limit(500ms)에 걸려
  // "Too fast. Please wait a moment."가 뜨는 원인이었다. (keyCode 229 = 레거시 IME 신호)
  function isImeComposing(e) {
    return e.isComposing || e.keyCode === 229;
  }

  // Initialize
  init();

  function init() {
    // Theme
    initTheme();

    // VS Code Webview: hide chat UI (chat handled by separate Viewer Chat panel)
    if (isVSCodeWebview) {
      if (chatPanel) chatPanel.style.display = 'none';
      if (btnChat) btnChat.style.display = 'none';
    }

    // Teacher UI (직접 브라우저 접속 시)
    if (isTeacher) {
      myNickname = 'Teacher'; // 서버에서 실제 이름으로 덮어씌움
      if (btnPoll) btnPoll.style.display = '';
    }

    // Restore saved nickname
    const savedName = localStorage.getItem('jls-nickname');
    if (savedName && nameInput) {
      nameInput.value = savedName;
    }

    // Connect WebSocket (teacher preview joins as teacherPanel to avoid viewerCount increment).
    // teacherToken proves this is the trusted Teacher Preview webview, not a remote student
    // (source IP alone is unreliable once traffic passes through the Cloudflare tunnel).
    // 교사 브라우저 탭(#tt= 프래그먼트로 열림)도 동일하게 teacherPanel로 조인해 미집계.
    // 학생/브라우저 탭은 여기서 바로 연결한다.
    // Teacher Preview의 연결 시작은 Drawing.init 이후로 미룬다(아래) — connectTeacherPreview가
    // 재연결 시 Drawing을 재초기화하는데, 여기서 먼저 연결하면 Drawing.init이 이중 실행된다.
    if (!isTeacherPreview) {
      const joinData = teacherTabToken ? { teacherPanel: true, teacherToken: teacherTabToken } : undefined;
      WsClient.connect(handleMessage, handleStatus, null, joinData);
    }

    // Event listeners
    themeToggle.addEventListener('click', toggleTheme);
    btnDownload?.addEventListener('click', downloadNotebook);
    btnCopy?.addEventListener('click', () => {
      const src = document.querySelector('.plaintext-document')?.dataset?.source;
      if (src) Renderer.copyToClipboard(src, btnCopy);
    });

    pinSubmit?.addEventListener('click', submitPin);
    pinInput?.addEventListener('keydown', (e) => {
      if (isImeComposing(e)) return;
      if (e.key === 'Enter') submitPin();
    });

    nameSubmit?.addEventListener('click', submitName);
    nameInput?.addEventListener('keydown', (e) => {
      if (isImeComposing(e)) return;
      if (e.key === 'Enter') submitName();
    });

    // Chat events
    chatSend?.addEventListener('click', sendChatMessage);
    chatInput?.addEventListener('keydown', (e) => {
      if (isImeComposing(e)) return;
      if (e.key === 'Enter') sendChatMessage();
    });
    chatClose?.addEventListener('click', () => toggleChat(false));
    chatCollapse?.addEventListener('click', () => toggleChat(false));
    chatEdgeTab?.addEventListener('click', () => toggleChat(true));
    btnChat?.addEventListener('click', () => toggleChat(!chatVisible));

    // Chat: restore saved width
    const savedChatWidth = localStorage.getItem('jls-chat-width');
    if (savedChatWidth) {
      document.documentElement.style.setProperty('--chat-width', savedChatWidth + 'px');
    }

    // Chat: default open on desktop (unless VS Code Webview)
    if (!isVSCodeWebview) {
      const isMobile = window.innerWidth <= 768;
      if (!isMobile) {
        const savedChatState = localStorage.getItem('jls-chat-open');
        const shouldOpen = savedChatState !== 'false';
        // Disable transition for initial state setup (no animation on page load)
        if (chatPanel) chatPanel.style.transition = 'none';
        if (chatResizeHandle) chatResizeHandle.style.transition = 'none';
        if (appLayout) appLayout.style.transition = 'none';
        toggleChat(shouldOpen);
        // Force reflow then re-enable transitions
        if (chatPanel) {
          chatPanel.offsetHeight;
          chatPanel.style.transition = '';
        }
        if (chatResizeHandle) chatResizeHandle.style.transition = '';
        if (appLayout) { appLayout.offsetHeight; appLayout.style.transition = ''; }
      }
    }

    // File tree events (패널·버튼은 explorer:tree 수신 전까지 숨김 상태)
    btnFiles?.addEventListener('click', toggleFileTree);
    fileTreeClose?.addEventListener('click', () => closeFileTree());
    // 여유 공간 변화(창 리사이즈) 감지 — rAF로 합쳐서 표시 모드 재평가.
    // 채팅 열기/닫기·채팅 폭 드래그도 여유를 바꾸므로 각 지점에서 refreshTreeMode()를 호출한다.
    let treeModeRAF = 0;
    window.addEventListener('resize', () => {
      cancelAnimationFrame(treeModeRAF);
      treeModeRAF = requestAnimationFrame(refreshTreeMode);
    });

    // Chat resize drag
    initChatResize();

    // Terminal (강사 터미널 공유): 버튼·패널은 sharing:true를 받기 전까지 숨김 상태
    initTerminal();

    // Responsive: handle mobile ↔ desktop transitions (debounced)
    let resizeTimer = null;
    window.addEventListener('resize', () => {
      if (resizeTimer) clearTimeout(resizeTimer);
      resizeTimer = setTimeout(handleWindowResize, 100);
    });

    // Poll events (teacher only)
    btnPoll?.addEventListener('click', showNewPollModal);
    btnEndPoll?.addEventListener('click', () => {
      WsClient.send('poll:end', {});
    });
    pollModeSelect?.addEventListener('change', () => {
      if (pollModeSelect.value === 'text') {
        pollNumberMode.style.display = 'none';
        pollTextMode.style.display = '';
      } else {
        pollNumberMode.style.display = '';
        pollTextMode.style.display = 'none';
      }
    });
    pollModalCancel?.addEventListener('click', () => {
      pollModal.style.display = 'none';
    });
    pollModalStart?.addEventListener('click', submitNewPoll);
    pollQuestionInput?.addEventListener('keydown', (e) => {
      if (isImeComposing(e)) return;
      if (e.key === 'Enter') submitNewPoll();
    });

    // Drawing module initialization
    Drawing.init(isTeacherPreview);

    // Teacher Preview는 확장에서 현재 세션 토큰을 받아 연결한다(자기 치유). Drawing.init 이후에
    // 시작해 connectTeacherPreview의 재초기화와 이중 init이 겹치지 않게 한다. 세션이 없으면
    // 빈 토큰으로 join해 거부(4003)당하는 대신, 세션이 생길 때까지 확장에 주기적으로 토큰을
    // 물어본다. 패널이 reload로 재생성되지 못한 상태(고아)여도 세션이 뜨는 즉시 스스로 연결되고,
    // 세션이 재시작돼 토큰이 바뀌어도 새 토큰으로 자동 재연결된다.
    if (isTeacherPreview) startTeacherPreviewConnect();

    // When cursor removal restores markup (raw→rendered), cell heights change —
    // redraw all drawing strokes at new positions.
    // Debounce via rAF so layout is fully settled before reading cell positions.
    let layoutRedrawRAF = 0;
    Renderer.onLayoutChange(() => {
      cancelAnimationFrame(layoutRedrawRAF);
      layoutRedrawRAF = requestAnimationFrame(() => Drawing.redrawAll());
    });

    // VS Code Webview: listen for extension messages (e.g., session reconnect)
    if (isVSCodeWebview) {
      window.addEventListener('message', (event) => {
        const msg = event.data;
        // Teacher Preview: 확장이 알려준 현재 세션 토큰으로 (재)연결
        if (msg && msg.type === 'teacherToken') {
          if (isTeacherPreview && msg.hasSession && msg.token && !WsClient.isConnected()) {
            connectTeacherPreview(msg.token, msg.wsUrl);
          }
          return;
        }
        if (msg && msg.type === 'sessionReady') {
          // New session started — reset UI state, re-init Drawing, reconnect WS
          notebookContainer.innerHTML = '';
          connectionStatus.style.display = 'block';
          statusText.textContent = 'Connecting...';
          notebookCells = [];
          currentDocument = null;
          currentPollId = null;

          Drawing.destroy();
          Drawing.init(isTeacherPreview);
          WsClient.reconnect(msg.wsUrl || null);
        }
      });
    }

    // Teacher scroll sync — 선생님 프리뷰에서만 활성
    if (isTeacherPreview) {
      let scrollThrottleTimer = null;
      const SCROLL_THROTTLE_MS = 150;

      let lastScrollEventTime = 0;
      const onScroll = () => {
        // 에디터 추종으로 인한 프로그램적 스크롤이면 학생에게 재전송하지 않음 (에코 방지)
        if (performance.now() - lastProgrammaticScrollTime < PROGRAMMATIC_SCROLL_SUPPRESS_MS) return;

        // window/document 이중 발화 방지 (같은 frame 내 중복 무시)
        const now = performance.now();
        if (now - lastScrollEventTime < 5) return;
        lastScrollEventTime = now;

        if (scrollThrottleTimer) clearTimeout(scrollThrottleTimer);
        scrollThrottleTimer = setTimeout(() => {
          scrollThrottleTimer = null;
          const anchor = computeScrollAnchor();
          if (anchor) WsClient.send('scroll:sync', anchor);
        }, SCROLL_THROTTLE_MS);
      };

      // VS Code Webview은 iframe 내부에서 렌더링되어
      // window scroll 이벤트가 발생하지 않을 수 있음 → document에도 등록
      window.addEventListener('scroll', onScroll, { passive: true });
      document.addEventListener('scroll', onScroll, { passive: true });
    }
  }

  /**
   * Get current scroll position (robust for VS Code Webview iframe)
   */
  function getScrollY() {
    return window.scrollY || window.pageYOffset
      || document.documentElement.scrollTop || document.body.scrollTop || 0;
  }

  function computeScrollAnchor() {
    const headerHeight = document.getElementById('header')?.offsetHeight || 48;

    if (documentType === 'notebook') {
      const cells = document.querySelectorAll('#notebook-cells .cell');
      let anchorCell = null;
      let anchorRect = null;
      let anchorIndex = 0;

      // Use getBoundingClientRect for reliable positioning regardless of
      // positioned ancestors (container has position:relative for canvas overlay)
      for (let i = 0; i < cells.length; i++) {
        const rect = cells[i].getBoundingClientRect();
        if (rect.bottom > headerHeight) {
          anchorCell = cells[i];
          anchorRect = rect;
          anchorIndex = i;
          break;
        }
      }
      if (!anchorCell) return null;

      // How far into the cell the visible area top (header bottom) is
      const offsetRatio = Math.max(0, Math.min(1,
        (headerHeight - anchorRect.top) / (anchorRect.height || 1)
      ));
      return { type: 'notebook', cellIndex: anchorIndex, offsetRatio };
    }

    // Plaintext: 첫 번째 가시 소스 라인을 앵커로 사용 (화면 크기 독립적)
    // 하위 호환을 위해 scrollRatio도 함께 포함
    const clamp01 = (x) => Math.min(1, Math.max(0, x));
    const scrollY = getScrollY();
    const maxScroll = document.documentElement.scrollHeight - window.innerHeight;
    const scrollRatio = maxScroll > 0 ? scrollY / maxScroll : 0;

    const contentEl = document.getElementById('document-content');
    if (!contentEl) return maxScroll > 0 ? { type: 'plaintext', scrollRatio } : null;

    // Markdown plaintext: [data-line] 속성 기반 앵커
    const markupEl = contentEl.querySelector('.cell-markup');
    if (markupEl) {
      const lineEls = markupEl.querySelectorAll('[data-line]');
      for (const el of lineEls) {
        const rect = el.getBoundingClientRect();
        if (rect.bottom > headerHeight) {
          const line = parseInt(el.getAttribute('data-line'), 10);
          const offsetRatio = clamp01((headerHeight - rect.top) / (rect.height || 1));
          return { type: 'plaintext', line, offsetRatio, scrollRatio };
        }
      }
      // 앵커 요소를 찾지 못한 경우 비율 fallback
      return { type: 'plaintext', scrollRatio };
    }

    // 코드 plaintext: 균일 라인 높이 기반 앵커 (white-space:pre, no-wrap)
    const code = contentEl.querySelector('pre code');
    if (code) {
      const lineHeight = parseFloat(getComputedStyle(code).lineHeight) || 24;
      const codeTop = code.getBoundingClientRect().top;
      // 문서 최상단(scrollY≈0)에서는 코드 상단이 sticky 헤더 아래에 있어
      // firstVisible가 음수가 될 수 있음 → line/offsetRatio가 어긋나지 않도록 0으로 클램프
      const firstVisible = Math.max(0, (headerHeight - codeTop) / lineHeight);
      const line = Math.floor(firstVisible);
      const offsetRatio = firstVisible - line;
      return { type: 'plaintext', line, offsetRatio, scrollRatio };
    }

    // 콘텐츠 요소가 없는 경우
    return maxScroll > 0 ? { type: 'plaintext', scrollRatio } : null;
  }

  // === Name Flow ===

  function submitName() {
    const name = nameInput.value.trim();
    if (!name) return;
    myNickname = name;
    localStorage.setItem('jls-nickname', name);
    WsClient.send('join:name', { nickname: name });
    if (vscodeApi) {
      vscodeApi.postMessage({ type: 'nameSet', nickname: name });
    }
    nameScreen.style.display = 'none';
    toolbar.style.display = 'flex';
  }

  function showNameScreen() {
    if (isTeacher) {
      // Teacher skips name screen
      WsClient.send('join:name', { nickname: 'Teacher' });
      if (vscodeApi) {
        vscodeApi.postMessage({ type: 'nameSet', nickname: 'Teacher' });
      }
      toolbar.style.display = 'flex';
      return;
    }

    // Reconnection: if student already has nickname, skip name screen
    if (myNickname) {
      WsClient.send('join:name', { nickname: myNickname });
      if (vscodeApi) {
        vscodeApi.postMessage({ type: 'nameSet', nickname: myNickname });
      }
      toolbar.style.display = 'flex';
      return;
    }

    nameScreen.style.display = 'flex';
    nameInput.focus();
  }

  // === Teacher Preview 자기 치유 연결 ===

  // 확장에 현재 세션 토큰을 요청한다 (확장은 'teacherToken' 메시지로 응답).
  function requestTeacherToken() {
    if (vscodeApi) vscodeApi.postMessage({ type: 'requestTeacherToken' });
  }

  // 받은 토큰으로 teacherPanel 연결. 이미 연결됐거나 연결 중이면 건드리지 않는다
  // (연결 중 재진입 시 in-flight 소켓을 끊고 다시 여는 churn 방지).
  function connectTeacherPreview(token, wsUrl) {
    if (!token) return;
    window.__TEACHER_TOKEN__ = token;
    if (wsUrl) window.__WS_URL__ = wsUrl;
    if (WsClient.isConnected() || WsClient.isConnecting()) return;
    // 세션 종료(handleSessionEnd)로 Drawing이 destroy된 상태일 수 있으므로 재연결 시 재초기화한다.
    // (Drawing.init 이후에만 이 함수가 호출되므로 destroy→init 순서로 캔버스 중복 없이 재생성.)
    Drawing.destroy();
    Drawing.init(isTeacherPreview);
    WsClient.disconnect();
    WsClient.connect(handleMessage, handleStatus, null, { teacherPanel: true, teacherToken: token });
  }

  // 패널 생성 시 세션이 이미 있었으면(baked 토큰) 즉시 연결하고, 어느 경우든 연결이
  // 끊겨 있는 동안 확장에 토큰을 주기적으로 물어봐 세션이 뜨는 즉시 자동 연결한다.
  function startTeacherPreviewConnect() {
    if (window.__TEACHER_TOKEN__) {
      connectTeacherPreview(window.__TEACHER_TOKEN__, window.__WS_URL__);
    } else {
      connectionStatus.style.display = 'block';
      statusText.textContent = '세션 대기 중...';
    }
    requestTeacherToken();
    if (teacherTokenPollTimer) clearInterval(teacherTokenPollTimer);
    teacherTokenPollTimer = setInterval(() => {
      if (!WsClient.isConnected()) requestTeacherToken();
    }, 3000);
  }

  // === WebSocket Message Handler ===

  function handleMessage(msg) {
    switch (msg.type) {
      case 'join:result':
        handleJoinResult(msg.data);
        break;

      case 'notebook:full':
        handleNotebookFull(msg.data);
        break;

      case 'cell:update':
        handleCellUpdate(msg.data);
        break;

      case 'cell:output':
        handleCellOutput(msg.data);
        break;

      case 'cells:structure':
        handleCellsStructure(msg.data);
        break;

      case 'document:full':
        handleDocumentFull(msg.data);
        break;

      case 'explorer:tree':
        handleExplorerTree(msg.data);
        break;

      case 'explorer:children':
        handleExplorerChildren(msg.data);
        break;

      case 'document:update':
        handleDocumentUpdate(msg.data);
        break;

      case 'image:full':
        handleImageFull(msg.data);
        break;

      case 'focus:cell':
        if (documentType === 'notebook') {
          // focus:cell fires on deliberate cell click — all viewers (including teacher preview) should follow.
          // 단, 셀 추가/삭제 직후 파생된 focus:cell은 구조 변경의 부수효과이므로 스크롤을 억제한다
          // (handleStructureChange가 이미 앵커로 위치를 보존함). 활성 셀 하이라이트는 그대로 갱신.
          const structureSettling = (Date.now() - lastStructureChangeTime) < STRUCTURE_SETTLE_MS;
          Renderer.setActiveCell(msg.data.cellIndex, structureSettling);
          if (!structureSettling) lastCursorScrollTime = Date.now();  // 셀 클릭 직후 휠 스크롤 동기화보다 우선
        }
        break;

      case 'cursor:position':
        // All viewers (including teacher preview) display cursor identically.
        // Teacher preview auto-scroll fight is prevented by:
        //   1) scroll:sync: 프리뷰는 source:'editor' 태그된 에디터 스크롤만 따라감 (자신의 에코 무시)
        //   2) cursor-priority guard: 커서 클릭 직후 300ms 동안 scroll:sync 무시 (클릭↔스크롤 충돌 방지)
        // Mode-aware: plaintext cursor has mode:'plaintext', notebook cursor has no mode field
        if (msg.data.mode === 'plaintext') {
          if (documentType === 'plaintext') {
            Renderer.showDocumentCursor(msg.data);
            nudgeForTerminalInset(); // 하단 터미널이 열려 있으면 커서가 그 뒤로 가려지지 않게 보정
            lastCursorScrollTime = Date.now();
            updateHScrollProxy(); // md rendered→raw 전환 직후 문서 전체 pre가 생기므로 프록시 갱신
          }
        } else {
          if (documentType === 'notebook') {
            Renderer.showTeacherCursor(msg.data);
            nudgeForTerminalInset(); // 하단 터미널이 열려 있으면 커서가 그 뒤로 가려지지 않게 보정
            lastCursorScrollTime = Date.now();
          }
        }
        break;

      case 'scroll:sync':
        handleScrollSync(msg.data);
        break;

      case 'viewers:count':
        viewerCount.textContent = `${msg.data.count}명 접속`;
        break;

      case 'session:end':
        handleSessionEnd();
        break;

      // Terminal events (강사 터미널 미러링)
      case 'terminal:state':
        applyTerminalState(msg.data);
        break;

      case 'terminal:full':
        applyTerminalState(msg.data);
        if (msg.data && msg.data.sharing) {
          window.TerminalView?.applyFull?.(msg.data);
          // 스냅샷에 이미 명령이 들어 있고 패널이 닫혀 있으면 배지로 알린다
          if (!terminalVisible && (window.TerminalView?.count?.() || 0) > 0) {
            terminalHasNew = true;
            updateTerminalBadge();
          }
        }
        break;

      case 'terminal:start':
        window.TerminalView?.onStart?.(msg.data);
        if (!terminalVisible) {
          terminalHasNew = true;
          updateTerminalBadge();
        }
        break;

      case 'terminal:data':
        window.TerminalView?.onData?.(msg.data);
        break;

      case 'terminal:end':
        window.TerminalView?.onEnd?.(msg.data);
        break;

      // Chat events
      case 'chat:broadcast':
        handleChatBroadcast(msg.data);
        break;

      case 'chat:error':
        handleChatError(msg.data);
        break;

      // Poll events
      case 'poll:start':
        handlePollStart(msg.data);
        break;

      case 'poll:results':
        handlePollResults(msg.data);
        break;

      case 'poll:end':
        handlePollEnd(msg.data);
        break;

      // Drawing events
      // Teacher preview skips only draw:stroke and draw:stroking (already rendered locally).
      // draw:undo/erase/clear are allowed through — they are idempotent when already
      // processed locally, but critical for server-initiated clears (file switch, cells:structure).
      // draw:full is always processed (reconnection sync).
      case 'draw:stroke':
        if (!isTeacherPreview) Drawing.receiveStroke(msg.data);
        break;
      case 'draw:stroking':
        if (!isTeacherPreview) Drawing.receiveStroking(msg.data);
        break;
      case 'draw:undo':
        Drawing.receiveUndo(msg.data);
        break;
      case 'draw:erase':
        Drawing.receiveErase(msg.data);
        break;
      case 'draw:clear':
        Drawing.receiveClear();
        break;
      case 'draw:full':
        Drawing.receiveFull(msg.data);
        break;

      default:
        console.log('Unknown message type:', msg.type);
    }
  }

  function handleJoinResult(data) {
    if (data.success) {
      sessionFull = false;
      connectionStatus.style.display = 'none';
      pinScreen.style.display = 'none';
      needsPin = false;
      // Notify VS Code extension of successful auth (include PIN for chat panel)
      if (vscodeApi) {
        vscodeApi.postMessage({ type: 'authenticated', wsUrl: window.__WS_URL__, pin: lastUsedPin });
      }
      // Show name screen (or skip for teacher)
      showNameScreen();
    } else {
      if (data.error === 'Invalid PIN') {
        // Show PIN screen
        needsPin = true;
        pinScreen.style.display = 'flex';
        pinError.textContent = pinInput.value ? 'Wrong PIN. Try again.' : '';
        pinError.style.display = pinInput.value ? 'block' : 'none';
        pinInput.value = '';
        pinInput.focus();
      } else if (data.error === 'Invalid teacher token' && isTeacherPreview) {
        // Teacher Preview는 stale 토큰으로 거부돼도 폴링이 새 토큰을 받아 자동 재연결하므로
        // 포기하지 않고 대기 상태만 표시한다.
        statusText.textContent = '세션 대기 중...';
        connectionStatus.style.display = 'block';
      } else if (data.error === 'Invalid teacher token') {
        // (브라우저 탭) 이전 세션의 stale 교사 토큰 — 폐기하고 안내만 표시.
        // (서버가 4003으로 닫아 자동 재접속은 없다. 새 토큰은 'Open in Browser'로 다시 열면 됨)
        try { sessionStorage.removeItem('jls-teacher-token'); } catch (e) { /* 무시 */ }
        teacherTabToken = null;
        teacherTokenRejected = true; // handleStatus('disconnected')가 'Reconnecting...'으로 덮어쓰지 않게
        isTeacher = false;
        if (btnPoll) btnPoll.style.display = 'none'; // 연결 없는 탭에 교사 UI 잔존 방지
        statusText.textContent = '세션이 바뀌었습니다. Open in Browser로 다시 열어주세요.';
        connectionStatus.style.display = 'block';
      } else if (data.error === 'Session is full') {
        // alert는 재시도 때마다 화면을 막으므로 쓰지 않는다
        sessionFull = true;
        showSessionFull();
      } else {
        alert(data.error || 'Failed to join session');
      }
    }
  }

  function handleNotebookFull(data) {
    documentType = 'notebook';
    currentDocument = null;
    notebookCells = data.cells || [];
    // 헤더: 프로젝트 루트 기준 상대경로 표시 (없으면 파일명 폴백)
    const nbPath = data.filePath || data.fileName || 'notebook.ipynb';
    fileName.textContent = nbPath;
    fileName.title = nbPath;
    setActiveFile(data.filePath || null); // 파일 트리 활성 하이라이트 (트리 미수신 시 경로만 기억)
    updateCopyButton();
    Renderer.renderNotebook(data, notebookContainer);
    updateHScrollProxy(); // 노트북 모드에서는 프록시 숨김

    // 다운로드 버튼 텍스트 업데이트
    if (btnDownload) {
      btnDownload.textContent = 'Download';
      btnDownload.title = 'Download .ipynb';
    }
  }

  function handleCellUpdate(data) {
    if (documentType !== 'notebook') return;
    if (data.index >= 0 && data.index < notebookCells.length) {
      notebookCells[data.index].source = data.source;
      Renderer.updateCellSource(data.index, data.source);
      Drawing.invalidateCellCache(); // cell height may change
    } else {
      console.error('[JLS] cell:update DROPPED — index out of bounds:', data.index, '>=', notebookCells.length);
    }
  }

  function handleCellOutput(data) {
    if (documentType !== 'notebook') return;
    if (data.index >= 0 && data.index < notebookCells.length) {
      notebookCells[data.index].outputs = data.outputs;
      if (data.executionOrder) {
        notebookCells[data.index].executionOrder = data.executionOrder;
      }
      Renderer.updateCellOutputs(data.index, data.outputs, data.executionOrder);
      Drawing.invalidateCellCache(); // output changes cell height
    }
  }

  // 하단 Copy 버튼은 전체 소스 복사가 의미 있는 plaintext 문서에서만 노출
  function updateCopyButton() {
    if (btnCopy) btnCopy.style.display = documentType === 'plaintext' ? '' : 'none';
  }

  function handleDocumentFull(data) {
    documentType = 'plaintext';
    currentDocument = data;
    notebookCells = [];
    // 헤더: 프로젝트 루트 기준 상대경로 표시 (없으면 파일명 폴백)
    const docPath = data.filePath || data.fileName || 'untitled.txt';
    fileName.textContent = docPath;
    fileName.title = docPath;
    setActiveFile(data.filePath || null); // 파일 트리 활성 하이라이트 (트리 미수신 시 경로만 기억)
    updateCopyButton();
    Renderer.renderPlaintextDocument(data, notebookContainer);
    updateHScrollProxy();

    // 다운로드 버튼 텍스트 업데이트
    if (btnDownload) {
      btnDownload.textContent = 'Download';
      btnDownload.title = `Download ${data.fileName || 'file'}`;
    }
  }

  // === 가로 스크롤 프록시 ===
  // plaintext 코드가 가로로 넘칠 때, 세로 스크롤 위치와 무관하게 화면 하단에
  // 항상 보이는(고정) 가로 스크롤바를 제공한다 (파일 맨 끝까지 안 내려가도 사용 가능).
  // (상태 변수 hScrollProxy/hScrollSyncing는 파일 상단에 선언 — init()이 로드 직후 참조하므로 TDZ 방지)
  function ensureHScrollProxy() {
    if (hScrollProxy) return hScrollProxy;
    hScrollProxy = document.createElement('div');
    hScrollProxy.id = 'hscroll-proxy';
    hScrollProxy.setAttribute('aria-hidden', 'true');
    const inner = document.createElement('div');
    inner.id = 'hscroll-proxy-inner';
    hScrollProxy.appendChild(inner);
    document.body.appendChild(hScrollProxy);
    // 프록시 스크롤 → 코드 pre로 반영
    hScrollProxy.addEventListener('scroll', () => {
      if (hScrollSyncing) return;
      const pre = document.querySelector('#document-content > pre');
      if (!pre) return;
      hScrollSyncing = true;
      pre.scrollLeft = hScrollProxy.scrollLeft;
      hScrollSyncing = false;
    }, { passive: true });
    // 창 크기 변경 시 위치/크기 갱신
    window.addEventListener('resize', () => updateHScrollProxy(), { passive: true });
    return hScrollProxy;
  }

  function updateHScrollProxy() {
    const proxy = ensureHScrollProxy();
    // 문서 전체 소스를 담는 '직계' <pre>만 프록시 대상: 코드/텍스트 문서 + md 문서의 raw 뷰.
    // (md raw 뷰의 pre도 자체 스크롤바가 CSS로 숨겨져 있어, 프록시가 없으면 가로 스크롤 수단이 없다)
    // 렌더된 md 뷰의 코드블록 pre는 .cell-markup 하위라 직계 선택자에 안 걸림 → 자체 스크롤바 유지.
    const pre = (documentType === 'plaintext')
      ? document.querySelector('#document-content > pre')
      : null;
    // plaintext가 아니거나 가로 넘침이 없으면 숨김
    if (!pre || pre.scrollWidth <= pre.clientWidth + 1) {
      proxy.style.display = 'none';
      return;
    }
    const rect = pre.getBoundingClientRect();
    proxy.style.left = Math.max(0, rect.left) + 'px';
    proxy.style.width = rect.width + 'px';
    hScrollProxy.firstChild.style.width = pre.scrollWidth + 'px';
    proxy.style.display = 'block';
    proxy.scrollLeft = pre.scrollLeft;

    // 코드 pre 스크롤 → 프록시로 반영 (한 번만 바인딩)
    if (!pre.__hscrollBound) {
      pre.__hscrollBound = true;
      pre.addEventListener('scroll', () => {
        if (hScrollSyncing) return;
        hScrollSyncing = true;
        proxy.scrollLeft = pre.scrollLeft;
        hScrollSyncing = false;
      }, { passive: true });
    }
  }

  // 단일 이미지 공유 (강사가 jpg/png 등 이미지 탭을 활성화)
  function handleImageFull(data) {
    documentType = 'image';
    currentDocument = null;
    notebookCells = [];
    currentPollId = currentPollId; // 투표 상태는 유지
    const imgPath = data.filePath || data.fileName || 'image';
    fileName.textContent = imgPath;
    fileName.title = imgPath;
    Renderer.renderImageDocument(data, notebookContainer);
    updateHScrollProxy();
    setActiveFile(data.filePath || null); // 파일 트리 활성 하이라이트
    updateCopyButton();

    if (btnDownload) {
      btnDownload.textContent = 'Download';
      btnDownload.title = `Download ${data.fileName || 'image'} (원본)`;
    }
  }

  function handleDocumentUpdate(data) {
    if (documentType !== 'plaintext') return;
    if (currentDocument) {
      currentDocument.content = data.content;
    }
    Renderer.updateDocumentContent(data.content);
    updateHScrollProxy(); // 내용 변경으로 코드 폭이 바뀔 수 있음
  }

  function handleCellsStructure(data) {
    if (documentType !== 'notebook') return;
    if (data.type === 'insert' && data.addedCells) {
      notebookCells.splice(data.index, 0, ...data.addedCells);
    } else if (data.type === 'delete') {
      notebookCells.splice(data.index, data.removedCount || 1);
    }
    Renderer.handleStructureChange(data, notebookCells);
    // 이 시점 이후 짧게, 삭제/삽입이 유발하는 파생 focus:cell·scroll:sync의 auto-scroll을 억제해
    // handleStructureChange가 보존한 앵커 위치가 덮어써지지(맨 위로 튐) 않도록 한다.
    lastStructureChangeTime = Date.now();
    Drawing.invalidateCellCache(); // cells added/removed changes all positions
  }

  function handleSessionEnd() {
    WsClient.disconnect();
    Drawing.destroy();
    // 헤더의 접속자 수를 리셋한다 — 리셋하지 않으면 죽은 화면에 '이전 세션의 마지막
    // 카운트'가 동결 표시되어, 새 세션의 실제 수(사이드바)와 어긋나 보이는 혼란을 만든다.
    if (viewerCount) viewerCount.textContent = '0명 접속';
    notebookContainer.innerHTML = '';
    if (hScrollProxy) hScrollProxy.style.display = 'none'; // 세션 종료 시 가로 스크롤 프록시 명시적 숨김
    const endMsg = document.createElement('div');
    endMsg.className = 'session-ended';
    endMsg.textContent = 'Session has ended.';
    notebookContainer.appendChild(endMsg);
    toolbar.style.display = 'none';
    connectionStatus.style.display = 'none';
    toggleChat(false);
    resetTerminalUI(); // 터미널 패널·버튼·배지 정리 및 카드 폐기
    chatMessages.innerHTML = '';
    if (pollBanner) pollBanner.style.display = 'none';
    currentPollId = null;
  }

  // === Scroll Sync (선생님→학생 스크롤 동기화) ===

  function handleScrollSync(data) {
    // Teacher Preview: 실제 에디터 스크롤(source:'editor')은 따라가되, 자신이 보낸 에코(source 없음)는 무시
    if (isTeacherPreview && data.source !== 'editor') return;

    // md 문서 raw 뷰: 교사의 에디터 스크롤 = '다음 행동' 신호 → rendered로 복귀.
    // auto-scroll 체크보다 앞에 둬서 설정과 무관하게 모든 학생의 view 모드를 일관되게 유지.
    if (data.type === 'plaintext' && documentType === 'plaintext') {
      Renderer.maybeRevertDocRawOnTeacherScroll();
      updateHScrollProxy(); // raw→rendered 복귀 시 문서 전체 pre가 사라지므로 프록시 표시/숨김 갱신
    }

    // Auto-scroll 체크
    const autoScroll = document.getElementById('auto-scroll');
    if (!autoScroll || !autoScroll.checked) return;

    // 커서 스크롤 우선 (300ms 이내 cursor:position이 있었으면 무시)
    if (Date.now() - lastCursorScrollTime < CURSOR_SCROLL_PRIORITY_MS) return;

    // 구조 변경 직후 파생된 scroll:sync(뷰포트 변동)도 억제 — 앵커 보존을 덮어써 튐 유발.
    if (Date.now() - lastStructureChangeTime < STRUCTURE_SETTLE_MS) return;

    if (data.type === 'notebook' && documentType === 'notebook') {
      const scrolled = Renderer.scrollToNotebookAnchor(data.cellIndex, data.offsetRatio);
      // 프리뷰 에코 억제: 실제로 스크롤한 경우에만 억제창을 켠다. 튐 제거로 스크롤을 생략했는데
      // 억제하면, 직후 교사의 진짜 수동 스크롤이 억제창(250ms)에 먹혀 동기화를 놓친다.
      if (isTeacherPreview && scrolled) lastProgrammaticScrollTime = performance.now();
    } else if (data.type === 'plaintext' && documentType === 'plaintext') {
      // 프리뷰가 에디터를 따라 스크롤하기 직전 타임스탬프 기록 → onScroll 재전송 억제
      if (isTeacherPreview) lastProgrammaticScrollTime = performance.now();
      // 새 라인 앵커 방식 우선, 없으면 비율 fallback
      if (typeof data.line === 'number') {
        Renderer.scrollToDocumentAnchor(data.line, typeof data.offsetRatio === 'number' ? data.offsetRatio : 0);
      } else {
        Renderer.scrollToRatio(data.scrollRatio);
      }
    }
  }

  // === File Tree (강사 탐색기 트리) ===

  function isNarrowTreeLayout() {
    // 데스크톱에서 채팅이 열려 있으면(접힘 아님) 그 실측 폭만큼 여유가 줄어든다.
    // (채팅 폭은 드래그로 240~600px 가변 — 상수가 아니라 offsetWidth로 읽는다.)
    let chatW = 0;
    if (chatVisible && window.innerWidth > 768 && chatPanel && !chatPanel.classList.contains('collapsed')) {
      // 채팅 패널은 width 트랜지션(0.2s)이 있어 열리는 순간의 offsetWidth는 과도기 값 —
      // 정착 폭인 CSS 변수(--chat-width, 드래그 리사이즈도 이 변수를 갱신)를 읽는다.
      const cssW = parseInt(getComputedStyle(document.documentElement).getPropertyValue('--chat-width'), 10);
      chatW = cssW || chatPanel.offsetWidth || 340;
    }
    return window.innerWidth < TREE_PANEL_WIDTH + CODE_AREA_WIDTH + chatW + TREE_MODE_BUFFER;
  }

  // 여유 공간이 바뀌는 모든 지점(리사이즈·채팅 토글·채팅 폭 드래그)에서 호출 —
  // 여유 있음/없음이 '전환'될 때 강제 열림 상태를 정리해 자동 규칙(여유 기반)으로 복귀시킨다.
  function refreshTreeMode() {
    const narrow = isNarrowTreeLayout();
    if (lastTreeNarrow !== null && narrow !== lastTreeNarrow) {
      fileTreeForcedOpen = false;
    }
    lastTreeNarrow = narrow;
    applyFileTreeVisibility();
  }

  function handleExplorerTree(data) {
    if (!data || !fileTreePanel) return;
    fileTreeData = data;
    fileTreeReceived = true;
    renderFileTree();
    refreshTreeMode();
  }

  /**
   * 폴더 확장 요청. 서버가 거부하면 응답이 아예 오지 않으므로 반드시 타임아웃을 건다.
   * 타임아웃이 없으면 그 경로가 pending에 영원히 남아 재시도가 막힌다.
   */
  function requestExpand(path, onTimeout) {
    if (!path || pendingExpandPaths.has(path)) return;
    pendingExpandPaths.add(path);
    WsClient.send('explorer:expand', { path: path });
    setTimeout(() => {
      if (!pendingExpandPaths.delete(path)) return; // 이미 응답을 받았으면 아무것도 하지 않는다
      if (onTimeout) onTimeout();
    }, 5000);
  }

  /** '더 보기' 응답: 해당 경로의 자식을 트리에 채워 넣는다 */
  function handleExplorerChildren(data) {
    if (!data || typeof data.path !== 'string' || !Array.isArray(data.nodes)) return;
    pendingExpandPaths.delete(data.path);
    if (!fileTreeData || !Array.isArray(fileTreeData.tree)) return;

    const parts = data.path.split('/').filter(Boolean);
    let level = fileTreeData.tree;
    let target = null;
    for (const part of parts) {
      if (!Array.isArray(level)) return;
      target = level.find((x) => x && x.n === part && x.t === 'd');
      if (!target) return; // 트리가 그사이 바뀌었으면 무시(다음 explorer:tree가 정리한다)
      if (!Array.isArray(target.c)) target.c = [];
      level = target.c;
    }
    if (!target) return;

    target.c = data.nodes;
    delete target.m;
    // 서버 상한에 걸려 일부만 왔다면, 다시 눌러도 같은 앞부분만 오므로 안내만 남긴다
    target.partial = data.more === true;
    expandedTreePaths.add(data.path);
    renderFileTree();
  }

  // 트리 전체 재렌더. 펼침/접힘 상태는 expandedTreePaths(경로 기준)로 보존된다.
  // ★ XSS: 파일/폴더명은 신뢰불가 입력 — 반드시 createElement + textContent로만 삽입.
  function renderFileTree() {
    if (!fileTreeBody || !fileTreeData) return;
    if (fileTreeRootEl) fileTreeRootEl.textContent = fileTreeData.root || '';
    treeRowByPath = new Map();
    fileTreeBody.innerHTML = ''; // 자식 전부 제거 (빈 문자열 — 외부 입력 아님)
    const frag = document.createDocumentFragment();
    buildTreeLevel(Array.isArray(fileTreeData.tree) ? fileTreeData.tree : [], '', 0, frag);
    // 폴더마다 '더 보기'가 붙으므로, 하단 안내는 최상위 목록 자체가 잘린 경우에만 띄운다
    if (fileTreeData.rootMore) {
      const note = document.createElement('div');
      note.className = 'file-tree-truncated';
      note.textContent = '… 최상위 항목이 너무 많아 일부만 표시합니다';
      frag.appendChild(note);
    }
    fileTreeBody.appendChild(frag);
    // 재렌더 후 활성 파일 하이라이트 재적용 (explorer:tree가 filePath보다 늦게 온 경우 포함)
    if (activeFilePath) setActiveFile(activeFilePath);
  }

  function buildTreeLevel(nodes, parentPath, depth, container) {
    for (const node of nodes) {
      if (!node || typeof node.n !== 'string') continue;
      const path = parentPath ? parentPath + '/' + node.n : node.n;
      const row = document.createElement('div');
      row.className = 'file-tree-row';
      const isDir = node.t === 'd';
      // 들여쓰기 12px/depth. 파일 행은 twisty(12px)가 없으므로 12px 보정해 이름 정렬을 맞춘다.
      row.style.paddingLeft = (8 + depth * 12 + (isDir ? 0 : 12)) + 'px';

      if (isDir) {
        row.classList.add('dir');
        const twisty = document.createElement('span');
        twisty.className = 'tree-twisty';
        row.appendChild(twisty);
        const name = document.createElement('span');
        name.className = 'tree-name';
        name.textContent = node.n;
        row.appendChild(name);
        container.appendChild(row);

        const childrenBox = document.createElement('div');
        childrenBox.className = 'file-tree-children';
        buildTreeLevel(Array.isArray(node.c) ? node.c : [], path, depth + 1, childrenBox);
        container.appendChild(childrenBox);

        // 서버가 예산 때문에 자식을 다 못 보낸 디렉터리: '더 보기' 행을 붙인다.
        // 누르면 그 폴더만 서버에 요청해 받아온다(전체를 미리 보내면 50명에게 매번
        // 큰 페이로드가 나가므로, 필요한 사람이 필요한 폴더만 받는다).
        // 아직 자식을 하나도 못 받은 폴더는 행을 따로 만들지 않는다. 폴더를 펼치면
        // 자동으로 요청되므로, 모든 폴더에 '더 보기'가 붙어 지저분해지는 것을 막는다.
        const hasSomeChildren = Array.isArray(node.c) && node.c.length > 0;
        if (node.m === 1 && hasSomeChildren) {
          const more = document.createElement('div');
          more.className = 'file-tree-more';
          more.style.paddingLeft = (8 + (depth + 1) * 12) + 'px';
          more.textContent = '… 더 보기';
          more.addEventListener('click', (ev) => {
            ev.stopPropagation();
            if (more.dataset.loading === '1') return;
            more.dataset.loading = '1';
            more.textContent = '… 불러오는 중';
            requestExpand(path, () => {
              if (!more.isConnected) return;
              more.dataset.loading = '';
              more.textContent = '… 더 보기';
            });
          });
          childrenBox.appendChild(more);
        }

        if (node.partial) {
          const note = document.createElement('div');
          note.className = 'file-tree-truncated';
          note.style.paddingLeft = (8 + (depth + 1) * 12) + 'px';
          note.textContent = '… 항목이 많아 일부만 표시합니다';
          childrenBox.appendChild(note);
        }

        const expanded = expandedTreePaths.has(path);
        row.classList.toggle('expanded', expanded);
        childrenBox.style.display = expanded ? '' : 'none';

        row.addEventListener('click', () => {
          const nowExpanded = !expandedTreePaths.has(path);
          if (nowExpanded) expandedTreePaths.add(path);
          else expandedTreePaths.delete(path);
          row.classList.toggle('expanded', nowExpanded);
          childrenBox.style.display = nowExpanded ? '' : 'none';
          // 아직 자식을 못 받은 폴더는 펼치는 순간 자동으로 요청한다
          if (nowExpanded && node.m === 1) requestExpand(path);
        });

        treeRowByPath.set(path, { row, childrenBox });
      } else {
        // 파일 행: 클릭 무반응 (강사가 공유 중인 파일만 라이브)
        row.classList.add('file');
        const name = document.createElement('span');
        name.className = 'tree-name';
        name.textContent = node.n;
        row.appendChild(name);
        container.appendChild(row);
        treeRowByPath.set(path, { row, childrenBox: null });
      }
    }
  }

  // 활성 파일 하이라이트: notebook:full/document:full의 filePath('/' 구분 상대경로) 사용.
  // 트리를 아직 못 받았으면 경로만 기억해 두었다가 renderFileTree()가 재적용한다.
  function setActiveFile(filePath) {
    activeFilePath = filePath || null;
    if (!fileTreeBody) return;
    const prev = fileTreeBody.querySelector('.file-tree-row.active');
    if (prev) prev.classList.remove('active');
    fileTreeBody.querySelectorAll('.file-tree-row.on-active-path')
      .forEach((el) => el.classList.remove('on-active-path'));
    if (!activeFilePath || !fileTreeReceived) return;
    const entry = treeRowByPath.get(activeFilePath);
    if (!entry) {
      // 트리에 아직 없는 경로: 가장 깊은 '아는' 상위 폴더를 요청해 끌어온다
      const segs = activeFilePath.split('/');
      let known = '';
      for (let i = 0; i < segs.length - 1; i++) {
        const cand = known ? known + '/' + segs[i] : segs[i];
        if (!treeRowByPath.has(cand)) break;
        known = cand;
      }
      if (known) requestExpand(known);
      return;
    }
    // 조상 디렉터리 자동 펼침
    const parts = activeFilePath.split('/');
    let prefix = '';
    for (let i = 0; i < parts.length - 1; i++) {
      prefix = prefix ? prefix + '/' + parts[i] : parts[i];
      const dir = treeRowByPath.get(prefix);
      if (dir && dir.childrenBox) {
        expandedTreePaths.add(prefix);
        dir.row.classList.add('expanded');
        dir.row.classList.add('on-active-path');
        dir.childrenBox.style.display = '';
      }
    }
    entry.row.classList.add('active');
    entry.row.scrollIntoView({ block: 'nearest' });
  }

  function toggleFileTree() {
    if (!fileTreeReceived || !fileTreePanel) return;
    const shown = fileTreePanel.classList.contains('visible');
    if (isNarrowTreeLayout()) {
      // 여유 부족: 강제 열기/닫기 (비영속 — 여유가 회복되면 자동 규칙으로 복귀).
      // 강제로 열면 트리가 코드 왼쪽을 in-flow로 차지하고 가로 스크롤이 생길 수 있다(의도).
      fileTreeForcedOpen = !shown;
    } else {
      fileTreeVisible = !shown;
      try { localStorage.setItem('jls-tree-visible', fileTreeVisible ? 'true' : 'false'); } catch (e) { /* 무시 */ }
    }
    applyFileTreeVisibility();
  }

  function closeFileTree() {
    if (isNarrowTreeLayout()) {
      fileTreeForcedOpen = false;
    } else {
      fileTreeVisible = false;
      try { localStorage.setItem('jls-tree-visible', 'false'); } catch (e) { /* 무시 */ }
    }
    applyFileTreeVisibility();
  }

  // 표시 모드는 in-flow 단일 — 오버레이가 아니라 항상 코드 왼쪽에 자리를 차지한다.
  // 여유가 있으면 사용자 선호(fileTreeVisible, 영속)를, 여유가 없으면 자동 닫힘을 따르되
  // 버튼으로 강제로 연 경우(fileTreeForcedOpen)는 가로 스크롤을 감수하고 연다.
  function applyFileTreeVisibility() {
    if (!fileTreePanel) return;
    if (btnFiles) btnFiles.style.display = fileTreeReceived ? '' : 'none';
    if (!fileTreeReceived) {
      fileTreePanel.classList.remove('visible');
      return;
    }
    const shown = isNarrowTreeLayout() ? fileTreeForcedOpen : fileTreeVisible;
    fileTreePanel.classList.toggle('visible', shown);
    // 트리 표시/숨김으로 #notebook-container의 좌우 위치가 바뀔 수 있음 → 가로 스크롤 프록시 재정렬
    updateHScrollProxy();
  }

  // === Chat ===

  function hideChatEmptyState() {
    if (chatEmptyState && chatEmptyState.parentNode) {
      chatEmptyState.remove();
    }
  }

  function handleChatBroadcast(data) {
    // VS Code mode: chat handled by separate Viewer Chat panel
    if (isVSCodeWebview) return;

    hideChatEmptyState();

    const msgEl = document.createElement('div');
    msgEl.className = 'chat-msg' + (data.isTeacher ? ' teacher-msg' : '');

    const header = document.createElement('div');
    header.className = 'chat-msg-header';

    const nick = document.createElement('span');
    nick.className = 'chat-nickname' + (data.isTeacher ? ' teacher' : '');
    nick.textContent = data.nickname;
    header.appendChild(nick);

    const time = document.createElement('span');
    time.className = 'chat-time';
    const d = new Date(data.timestamp);
    time.textContent = d.getHours().toString().padStart(2, '0') + ':' + d.getMinutes().toString().padStart(2, '0');
    header.appendChild(time);

    const text = document.createElement('div');
    text.className = 'chat-text';
    text.textContent = data.text; // XSS safe: textContent

    msgEl.appendChild(header);
    msgEl.appendChild(text);
    chatMessages.appendChild(msgEl);

    // DOM limit (preserve active poll card)
    trimChatDOM();

    // Auto scroll
    chatMessages.scrollTop = chatMessages.scrollHeight;

    // Unread badge
    if (!chatVisible) {
      unreadCount++;
      updateChatBadge();
    }
  }

  function handleChatError(data) {
    // VS Code mode: chat handled by separate Viewer Chat panel
    if (isVSCodeWebview) return;

    const errEl = document.createElement('div');
    errEl.className = 'chat-error';
    errEl.textContent = data.error;
    chatMessages.appendChild(errEl);
    chatMessages.scrollTop = chatMessages.scrollHeight;

    // Auto-remove after 3 seconds
    setTimeout(() => {
      if (errEl.parentNode) errEl.parentNode.removeChild(errEl);
    }, 3000);
  }

  function sendChatMessage() {
    const text = chatInput.value.trim();
    if (!text) return;
    WsClient.send('chat:message', { text });
    chatInput.value = '';
    chatInput.focus();
  }

  function toggleChat(show) {
    chatVisible = typeof show === 'boolean' ? show : !chatVisible;
    const isMobile = window.innerWidth <= 768;

    if (isMobile) {
      // Mobile: fixed overlay with slide-in animation
      if (appLayout) appLayout.classList.remove('chat-open');
      if (chatVisible) {
        chatPanel.classList.add('open');
        chatPanel.classList.remove('collapsed');
      } else {
        chatPanel.classList.remove('open');
      }
    } else {
      // Desktop: fixed sidebar with collapsed class + margin on app-layout
      if (chatVisible) {
        chatPanel.classList.remove('collapsed');
        if (appLayout) appLayout.classList.add('chat-open');
        if (chatResizeHandle) chatResizeHandle.classList.add('visible');
      } else {
        chatPanel.classList.add('collapsed');
        if (appLayout) appLayout.classList.remove('chat-open');
        if (chatResizeHandle) chatResizeHandle.classList.remove('visible');
      }
    }

    // 모바일에서는 채팅과 터미널이 모두 fixed 오버레이라 동시에 뜨면 본문이 남지 않는다.
    // 채팅을 열면 터미널을 접는다(반대 방향은 toggleTerminal이 담당).
    if (chatVisible && isMobile && terminalVisible) {
      toggleTerminal(false);
    }

    if (chatVisible) {
      unreadCount = 0;
      updateChatBadge();
      chatInput.focus();
      chatMessages.scrollTop = chatMessages.scrollHeight;
    }

    // Save state
    localStorage.setItem('jls-chat-open', chatVisible ? 'true' : 'false');

    // Update draw tools position
    updateDrawToolsPosition();

    // 채팅 열림/닫힘은 트리의 여유 공간도 바꿈 → 표시 모드 재평가
    // (채팅을 닫으면 같은 뷰포트에서도 트리가 자동으로 in-flow 표시된다)
    refreshTreeMode();

    // 채팅 열림/닫힘으로 코드 영역 폭이 바뀜 → 가로 스크롤 프록시 재정렬
    // (레이아웃 트랜지션 0.25s 후에도 한 번 더 갱신)
    updateHScrollProxy();
    setTimeout(updateHScrollProxy, 280);
  }

  function updateChatBadge() {
    // Footer toolbar badge
    if (btnChat) {
      const existing = btnChat.querySelector('.chat-badge');
      if (existing) existing.remove();
      if (unreadCount > 0) {
        const badge = document.createElement('span');
        badge.className = 'chat-badge';
        badge.textContent = unreadCount > 99 ? '99+' : unreadCount;
        btnChat.appendChild(badge);
      }
    }

    // Edge tab badge
    if (chatEdgeBadge) {
      if (unreadCount > 0) {
        chatEdgeBadge.textContent = unreadCount > 99 ? '99+' : unreadCount;
        chatEdgeBadge.style.display = '';
      } else {
        chatEdgeBadge.style.display = 'none';
      }
    }
  }

  function trimChatDOM() {
    // Count how many messages to remove (excluding active poll cards)
    const children = Array.from(chatMessages.children);
    const activePollCards = children.filter(el =>
      el.classList.contains('chat-poll-card') && !el.classList.contains('ended')
    );
    const removableCount = children.length - activePollCards.length;
    let toRemove = removableCount - MAX_CHAT_DOM;

    if (toRemove <= 0) return;

    // Remove oldest removable messages (skip active poll cards)
    for (const child of children) {
      if (toRemove <= 0) break;
      const isActivePoll = child.classList.contains('chat-poll-card') && !child.classList.contains('ended');
      if (!isActivePoll) {
        chatMessages.removeChild(child);
        toRemove--;
      }
    }
  }

  // === Poll ===

  function handlePollStart(data) {
    currentPollId = data.pollId;

    // Check localStorage for previous vote on this poll
    const savedVote = localStorage.getItem('jls-poll-' + data.pollId);

    // Show End Poll button for teacher (toolbar에 표시, VS Code webview 포함)
    if (isTeacher && btnEndPoll) {
      btnEndPoll.style.display = '';
    }

    // VS Code mode: poll handled by separate Viewer Chat panel, only track state
    if (isVSCodeWebview) return;

    // Idempotency: skip if card already exists (e.g. reconnection)
    const existingCard = document.getElementById('poll-card-' + data.pollId);
    if (existingCard) return;

    // Create poll card in chat messages
    hideChatEmptyState();
    const card = document.createElement('div');
    card.className = 'chat-poll-card';
    card.id = 'poll-card-' + data.pollId;
    if (data.options) card.dataset.options = JSON.stringify(data.options);

    const questionEl = document.createElement('div');
    questionEl.className = 'chat-poll-question';
    questionEl.textContent = '\u{1F4CA} ' + data.question;
    card.appendChild(questionEl);

    const buttonsEl = document.createElement('div');
    buttonsEl.className = 'chat-poll-buttons';

    for (let i = 0; i < data.optionCount; i++) {
      const btn = document.createElement('button');
      btn.textContent = (data.options && data.options[i]) ? data.options[i] : (i + 1).toString();
      btn.dataset.option = i;
      if (savedVote !== null) {
        btn.disabled = true;
        if (parseInt(savedVote) === i) btn.classList.add('voted');
      }
      btn.addEventListener('click', () => votePoll(data.pollId, i));
      buttonsEl.appendChild(btn);
    }
    card.appendChild(buttonsEl);

    const resultsEl = document.createElement('div');
    resultsEl.className = 'chat-poll-results';
    card.appendChild(resultsEl);

    const statusEl = document.createElement('div');
    statusEl.className = 'chat-poll-status';
    statusEl.textContent = '\uD22C\uD45C \uC9C4\uD589 \uC911';
    card.appendChild(statusEl);

    chatMessages.appendChild(card);
    trimChatDOM();

    // Auto-scroll and open chat panel
    chatMessages.scrollTop = chatMessages.scrollHeight;
    toggleChat(true);
  }

  function votePoll(pollId, option) {
    if (pollId !== currentPollId) return;

    // 이미 투표했으면 무시
    const savedVote = localStorage.getItem('jls-poll-' + pollId);
    if (savedVote !== null) return;

    localStorage.setItem('jls-poll-' + pollId, option.toString());
    WsClient.send('poll:vote', { pollId, option });

    // 투표한 버튼 하이라이트 + 전체 버튼 비활성화
    const card = document.getElementById('poll-card-' + pollId);
    if (card) {
      const buttons = card.querySelectorAll('.chat-poll-buttons button');
      buttons.forEach((btn, i) => {
        if (i === option) btn.classList.add('voted');
        btn.disabled = true;
      });
    }
  }

  function handlePollResults(data) {
    if (isVSCodeWebview) return;
    if (data.pollId !== currentPollId) return;
    const card = document.getElementById('poll-card-' + data.pollId);
    if (card) {
      const opts = data.options || (card.dataset.options ? JSON.parse(card.dataset.options) : null);
      const resultsEl = card.querySelector('.chat-poll-results');
      const statusEl = card.querySelector('.chat-poll-status');
      if (resultsEl) renderPollBars(resultsEl, data.votes, data.totalVoters, opts);
      if (statusEl) statusEl.textContent = `${data.totalVoters}\uBA85 \uD22C\uD45C`;
    }
  }

  function handlePollEnd(data) {
    // Find the poll card (use saved pollId from data, or find the latest card)
    const cardId = data.pollId || currentPollId;
    currentPollId = null;

    // Hide End Poll button (toolbar, VS Code webview 포함)
    if (btnEndPoll) btnEndPoll.style.display = 'none';

    if (isVSCodeWebview) return;

    const card = cardId ? document.getElementById('poll-card-' + cardId) : null;

    if (card) {
      const opts = data.options || (card.dataset.options ? JSON.parse(card.dataset.options) : null);
      const resultsEl = card.querySelector('.chat-poll-results');
      const statusEl = card.querySelector('.chat-poll-status');
      if (resultsEl) renderPollBars(resultsEl, data.finalVotes, data.totalVoters, opts);
      if (statusEl) statusEl.textContent = `\uD22C\uD45C \uC885\uB8CC \u2014 \uCD1D ${data.totalVoters}\uBA85`;
      card.classList.add('ended');

      // Disable buttons
      const buttons = card.querySelectorAll('.chat-poll-buttons button');
      buttons.forEach(btn => { btn.disabled = true; });
    }
  }

  function renderPollBars(container, votes, totalVoters, options) {
    container.innerHTML = '';

    for (let i = 0; i < votes.length; i++) {
      const row = document.createElement('div');
      row.className = 'poll-bar-row';

      const label = document.createElement('span');
      label.className = 'poll-bar-label';
      label.textContent = (options && options[i]) ? options[i] : (i + 1).toString();

      const track = document.createElement('div');
      track.className = 'poll-bar-track';

      const fill = document.createElement('div');
      fill.className = 'poll-bar-fill';
      const pct = totalVoters > 0 ? (votes[i] / totalVoters) * 100 : 0;
      fill.style.width = pct + '%';

      track.appendChild(fill);

      const value = document.createElement('span');
      value.className = 'poll-bar-value';
      value.textContent = `${votes[i]} (${Math.round(pct)}%)`;

      row.appendChild(label);
      row.appendChild(track);
      row.appendChild(value);
      container.appendChild(row);
    }
  }

  // Teacher: Poll creation modal
  function showNewPollModal() {
    if (!isTeacher) return;
    pollQuestionInput.value = '';
    pollOptionCount.value = '2';
    if (pollModeSelect) pollModeSelect.value = 'number';
    if (pollNumberMode) pollNumberMode.style.display = '';
    if (pollTextMode) pollTextMode.style.display = 'none';
    if (pollTextOptions) pollTextOptions.value = '';
    pollModal.style.display = 'flex';
    pollQuestionInput.focus();
  }

  function submitNewPoll() {
    const question = pollQuestionInput.value.trim();
    const pollId = Date.now().toString();
    let pollData;

    if (pollModeSelect && pollModeSelect.value === 'text') {
      const lines = (pollTextOptions ? pollTextOptions.value : '').split('\n').map(l => l.trim()).filter(l => l);
      if (lines.length < 2) {
        if (pollTextOptions) pollTextOptions.focus();
        return;
      }
      pollData = { question, optionCount: lines.length, options: lines, pollId };
    } else {
      const optionCount = parseInt(pollOptionCount.value) || 2;
      pollData = { question, optionCount, pollId };
    }

    WsClient.send('poll:start', pollData);
    pollModal.style.display = 'none';
  }

  // === Connection Status ===

  function showSessionFull() {
    connectionStatus.style.display = 'block';
    statusText.textContent = '정원이 가득 찼습니다. 자리가 나면 자동으로 접속합니다.';
  }

  function handleStatus(status, closeCode) {
    // 정원 초과가 아닌 이유로 끊겼으면(수업 종료, 네트워크 단절) 평소 안내로 돌아간다
    if (status === 'disconnected' && closeCode !== 4002) sessionFull = false;
    // 자리를 기다리는 동안에는 접속과 끊김이 반복되므로 안내 문구를 그대로 둔다
    if (sessionFull) {
      showSessionFull();
      return;
    }
    switch (status) {
      case 'connecting':
        connectionStatus.style.display = 'block';
        statusText.textContent = 'Connecting...';
        break;

      case 'connected':
        connectionStatus.style.display = 'none';
        break;

      case 'disconnected':
        connectionStatus.style.display = 'block';
        // 교사 토큰 거부(4003)로 닫힌 경우엔 재접속하지 않으므로 'Reconnecting...'이
        // 아닌 안내 문구를 유지한다 (join:result 핸들러가 이미 표시).
        // Teacher Preview는 WsClient 자동 재연결이 아니라 토큰 폴링으로 복구하므로
        // 'Reconnecting...' 대신 '세션 대기 중'을 표시한다(오해 방지).
        if (isTeacherPreview) statusText.textContent = '세션 대기 중...';
        else if (!teacherTokenRejected) statusText.textContent = 'Disconnected. Reconnecting...';
        break;

      case 'reconnecting':
        connectionStatus.style.display = 'block';
        if (isTeacherPreview) statusText.textContent = '세션 대기 중...';
        else statusText.textContent = 'Reconnecting...';
        break;
    }
  }

  // === PIN ===

  function submitPin() {
    const pin = pinInput.value.trim();
    if (!pin) return;

    lastUsedPin = pin;
    pinError.style.display = 'none';
    WsClient.disconnect();
    WsClient.connect(handleMessage, handleStatus, pin);
  }

  // === Theme ===

  function initTheme() {
    const saved = localStorage.getItem('jls-theme');
    const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
    const theme = saved || (prefersDark ? 'dark' : 'light');
    setTheme(theme);
  }

  function toggleTheme() {
    const current = document.documentElement.getAttribute('data-theme');
    const next = current === 'dark' ? 'light' : 'dark';
    setTheme(next);
    localStorage.setItem('jls-theme', next);
  }

  function setTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    themeToggle.textContent = theme === 'dark' ? '🌙' : '☀️';

    // Switch highlight.js theme
    const lightCss = document.getElementById('hljs-light');
    const darkCss = document.getElementById('hljs-dark');
    if (lightCss && darkCss) {
      lightCss.disabled = theme === 'dark';
      darkCss.disabled = theme === 'light';
    }

    // Mermaid 다이어그램도 테마에 맞게 재렌더링
    if (window.Renderer && Renderer.reRenderMermaid) Renderer.reRenderMermaid();
  }

  // === Download ===

  function downloadNotebook() {
    if (isVSCodeWebview) {
      // VS Code webview: origin이 vscode-webview://라 상대경로 '/download'가 공유 서버로
      // 가지 않고 window.open도 차단됨 → 확장에 위임해 기본 브라우저로 절대 URL을 연다.
      const wsUrl = window.__WS_URL__ || '';
      const base = wsUrl.replace(/^wss:/, 'https:').replace(/^ws:/, 'http:').replace(/\/+$/, '');
      if (!base || !vscodeApi) return;
      vscodeApi.postMessage({ type: 'download', url: base + '/download' });
      return;
    }
    window.open('/download', '_blank');
  }

  // === Chat Resize ===

  function initChatResize() {
    if (!chatResizeHandle) return;

    let isResizing = false;
    let startX = 0;
    let startWidth = 0;
    let minW = 240;
    let maxW = 600;

    chatResizeHandle.addEventListener('mousedown', (e) => {
      if (window.innerWidth <= 768) return; // no resize on mobile
      isResizing = true;
      startX = e.clientX;
      startWidth = chatPanel.offsetWidth;
      const styles = getComputedStyle(document.documentElement);
      minW = parseInt(styles.getPropertyValue('--chat-min-width')) || 240;
      maxW = parseInt(styles.getPropertyValue('--chat-max-width')) || 600;
      chatResizeHandle.classList.add('active');
      document.body.style.cursor = 'col-resize';
      document.body.style.userSelect = 'none';
      e.preventDefault();
    });

    document.addEventListener('mousemove', (e) => {
      if (!isResizing) return;
      // Dragging left increases chat width (handle is left of chat panel)
      const delta = startX - e.clientX;
      const newWidth = Math.min(maxW, Math.max(minW, startWidth + delta));
      document.documentElement.style.setProperty('--chat-width', newWidth + 'px');
    });

    document.addEventListener('mouseup', () => {
      if (!isResizing) return;
      isResizing = false;
      chatResizeHandle.classList.remove('active');
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      // Save width
      const currentWidth = parseInt(getComputedStyle(document.documentElement).getPropertyValue('--chat-width'));
      if (currentWidth) {
        localStorage.setItem('jls-chat-width', currentWidth);
      }
      // 채팅 폭 변화도 트리 여유 공간을 바꿈 → 표시 모드 재평가
      refreshTreeMode();
      updateDrawToolsPosition();
    });
  }

  // === Terminal (강사 터미널 미러링) ===

  // 배포 상태에 따라 터미널 DOM이 아예 없을 수 있다. 모든 함수는 요소가 없어도 조용히 지나간다.
  function initTerminal() {
    if (!terminalPanel) return;

    // 높이만 복원한다. 열림 상태는 복원하지 않는다(버튼을 눌러야 보인다).
    let saved = 0;
    try { saved = parseInt(localStorage.getItem(TERMINAL_HEIGHT_KEY), 10) || 0; } catch (e) { /* 무시 */ }
    terminalHeight = clampTerminalHeight(saved || Math.round(window.innerHeight * 0.3));

    window.TerminalView?.mount?.({ bodyEl: terminalBody, jumpBtnEl: terminalJumpBottom });

    btnTerminal?.addEventListener('click', () => toggleTerminal(!terminalVisible));
    terminalClose?.addEventListener('click', () => toggleTerminal(false));

    initTerminalResize();

    // 초기 상태: 닫힘 + 버튼 숨김 (sharing:true를 받기 전까지)
    applyTerminalVisibility();
    updateTerminalButton();
  }

  function clampTerminalHeight(h) {
    const max = Math.max(TERMINAL_MIN_HEIGHT, Math.round(window.innerHeight * 0.6));
    return Math.min(max, Math.max(TERMINAL_MIN_HEIGHT, Math.round(h || 0)));
  }

  // --terminal-height는 --bottom-inset을 통해 하단에 앵커된 요소 전체에 영향을 준다.
  // 닫혀 있으면 0px이라 기존 레이아웃과 완전히 동일해진다.
  function applyTerminalHeight() {
    const px = terminalVisible ? clampTerminalHeight(terminalHeight) : 0;
    document.documentElement.style.setProperty('--terminal-height', px + 'px');
  }

  function applyTerminalVisibility() {
    if (terminalPanel) terminalPanel.style.display = terminalVisible ? '' : 'none';
    if (btnTerminal) btnTerminal.classList.toggle('active', terminalVisible);
    applyTerminalHeight();
  }

  function updateTerminalButton() {
    if (btnTerminal) btnTerminal.style.display = terminalSharing ? '' : 'none';
    updateTerminalBadge();
  }

  // 배지 span은 HTML에 이미 있다(채팅처럼 매번 생성하지 않는다). 표시 여부만 바꾼다.
  function updateTerminalBadge() {
    if (!terminalBadge) return;
    terminalBadge.style.display = (terminalSharing && terminalHasNew && !terminalVisible) ? '' : 'none';
  }

  function toggleTerminal(show) {
    const next = typeof show === 'boolean' ? show : !terminalVisible;
    if (next && !terminalSharing) return; // 공유 중이 아니면 열지 않는다
    if (next === terminalVisible) {
      applyTerminalVisibility();
      return;
    }
    terminalVisible = next;

    // 모바일: 채팅과 동시에 뜨면 본문이 남지 않으므로 채팅을 접는다
    if (terminalVisible && window.innerWidth <= 768 && chatVisible) {
      toggleChat(false);
    }

    applyTerminalVisibility();

    if (terminalVisible) {
      terminalHasNew = false;
    }
    updateTerminalBadge();

    // 하단 영역 높이가 바뀌면 셀의 화면 좌표도 바뀐다 → 판서 캐시 무효화
    if (window.Drawing) Drawing.invalidateCellCache?.();
    updateHScrollProxy();
    nudgeForTerminalInset();
  }

  function applyTerminalState(data) {
    const sharing = !!(data && data.sharing);
    if (!sharing) {
      resetTerminalUI();
      return;
    }
    terminalSharing = true;
    if (terminalTitle) terminalTitle.textContent = (data && data.terminalName) || 'Terminal';
    updateTerminalButton();
  }

  // 공유 중지·세션 종료 공통 정리: 두 경로가 어긋나지 않도록 한 곳에 모은다
  function resetTerminalUI() {
    terminalSharing = false;
    terminalHasNew = false;
    if (terminalVisible) {
      terminalVisible = false;
      if (window.Drawing) Drawing.invalidateCellCache?.();
    }
    applyTerminalVisibility();
    updateTerminalButton();
    window.TerminalView?.clear?.();
  }

  // 세로 리사이즈 (initChatResize는 clientX 기반 가로 전용이라 재사용 불가. 같은 구조를 세로로)
  function initTerminalResize() {
    if (!terminalResizeHandle || !terminalPanel) return;

    let isResizing = false;
    let startY = 0;
    let startHeight = 0;

    function begin(clientY) {
      isResizing = true;
      startY = clientY;
      startHeight = clampTerminalHeight(terminalHeight);
      terminalResizeHandle.classList.add('active');
      document.body.style.cursor = 'row-resize';
      document.body.style.userSelect = 'none';
    }

    function move(clientY) {
      if (!isResizing) return;
      // 위로 드래그하면 터미널이 커진다(핸들이 패널 위쪽 경계)
      const delta = startY - clientY;
      terminalHeight = clampTerminalHeight(startHeight + delta);
      applyTerminalHeight();
    }

    function end() {
      if (!isResizing) return;
      isResizing = false;
      terminalResizeHandle.classList.remove('active');
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      try { localStorage.setItem(TERMINAL_HEIGHT_KEY, String(clampTerminalHeight(terminalHeight))); } catch (e) { /* 무시 */ }
      if (window.Drawing) Drawing.invalidateCellCache?.();
      updateHScrollProxy();
      nudgeForTerminalInset();
    }

    terminalResizeHandle.addEventListener('mousedown', (e) => {
      begin(e.clientY);
      e.preventDefault();
    });
    document.addEventListener('mousemove', (e) => move(e.clientY));
    document.addEventListener('mouseup', end);

    // 터치(모바일): preventDefault를 쓰므로 passive:false
    terminalResizeHandle.addEventListener('touchstart', (e) => {
      if (!e.touches || !e.touches[0]) return;
      begin(e.touches[0].clientY);
      e.preventDefault();
    }, { passive: false });
    document.addEventListener('touchmove', (e) => {
      if (!isResizing || !e.touches || !e.touches[0]) return;
      move(e.touches[0].clientY);
      e.preventDefault();
    }, { passive: false });
    document.addEventListener('touchend', end);
    document.addEventListener('touchcancel', end);
  }

  // 하단 터미널이 가리는 만큼의 inset 보정.
  // 상단 앵커(setActiveCell, scrollToNotebookAnchor 등)는 헤더 기준이라 하단 높이의 영향을 받지
  // 않는다. 실제 문제는 renderer.js의 '이미 보이는가' 판정(scrollToCursorElement)이
  // window.innerHeight만 보고 터미널 뒤에 가려진 커서를 '보인다'고 판단해 스크롤을 생략하는 것이다.
  // 그 판정 뒤에 한 번 더 밀어 준다. #auto-scroll이 꺼져 있으면 Renderer와 동일하게 아무것도 안 한다.
  function nudgeForTerminalInset() {
    if (!terminalVisible) return;
    const autoScroll = document.getElementById('auto-scroll');
    if (!autoScroll || !autoScroll.checked) return;

    const target = document.querySelector('.teacher-line-highlight')
      || document.querySelector('.teacher-cursor')
      || document.querySelector('#notebook-cells .cell.active');
    if (!target) return;

    const inset = clampTerminalHeight(terminalHeight);
    const headerH = document.getElementById('header')?.offsetHeight || 48;
    const band = window.innerHeight - headerH - inset - 16;
    const rect = target.getBoundingClientRect();
    if (band <= 0 || rect.height > band) return; // 어차피 다 안 들어오는 대상은 건드리지 않는다

    const limit = window.innerHeight - inset - 8;
    if (rect.bottom <= limit) return;
    const room = Math.max(0, rect.top - headerH - 8);
    const delta = Math.min(rect.bottom - limit, room);
    if (delta > 1) window.scrollBy({ top: delta, behavior: 'auto' });
  }

  // === Draw Tools Position ===

  function updateDrawToolsPosition() {
    const drawToolsPanel = document.getElementById('draw-tools-panel');
    if (!drawToolsPanel) return;
    const isMobile = window.innerWidth <= 768;

    if (!isMobile && chatVisible && chatPanel && !chatPanel.classList.contains('collapsed')) {
      const chatW = parseInt(getComputedStyle(document.documentElement).getPropertyValue('--chat-width')) || 340;
      const handleW = parseInt(getComputedStyle(document.documentElement).getPropertyValue('--resize-handle-width')) || 4;
      drawToolsPanel.style.right = (chatW + handleW + 12) + 'px';
    } else if (!isMobile) {
      const tabW = parseInt(getComputedStyle(document.documentElement).getPropertyValue('--chat-tab-width')) || 32;
      drawToolsPanel.style.right = (tabW + 12) + 'px';
    } else {
      drawToolsPanel.style.right = '12px';
    }
  }

  // === Window Resize (mobile ↔ desktop) ===

  let lastIsMobile = window.innerWidth <= 768;

  function handleWindowResize() {
    const isMobile = window.innerWidth <= 768;
    if (isMobile !== lastIsMobile) {
      lastIsMobile = isMobile;
      // Reapply chat state for new mode
      if (isMobile) {
        // Switching to mobile: remove desktop classes, apply mobile classes
        chatPanel.classList.remove('collapsed');
        if (appLayout) appLayout.classList.remove('chat-open');
        if (chatResizeHandle) chatResizeHandle.classList.remove('visible');
        if (!chatVisible) {
          chatPanel.classList.remove('open');
        } else {
          chatPanel.classList.add('open');
        }
      } else {
        // Switching to desktop: remove mobile classes, apply desktop classes
        chatPanel.classList.remove('open');
        if (chatVisible) {
          chatPanel.classList.remove('collapsed');
          if (appLayout) appLayout.classList.add('chat-open');
          if (chatResizeHandle) chatResizeHandle.classList.add('visible');
        } else {
          chatPanel.classList.add('collapsed');
          if (appLayout) appLayout.classList.remove('chat-open');
        }
      }
    }
    // 창이 작아지면 터미널 최대 높이(60vh)도 줄어든다 → 다시 클램프해 반영
    if (terminalPanel) {
      const clamped = clampTerminalHeight(terminalHeight);
      if (clamped !== terminalHeight) terminalHeight = clamped;
      applyTerminalHeight();
      nudgeForTerminalInset();
    }
    updateDrawToolsPosition();
  }

})();
