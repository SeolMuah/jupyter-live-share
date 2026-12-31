/* websocket.js - WebSocket client with auto-reconnect */

const WsClient = (() => {
  let ws = null;
  let reconnectAttempt = 0;
  let reconnectTimer = null;
  let messageHandler = null;
  let statusHandler = null;
  let pin = null;
  let extraJoinData = null;

  const MAX_RECONNECT_DELAY = 30000; // 30s max
  const SESSION_FULL_RETRY_MS = 15000;

  function getWsUrl() {
    if (window.__WS_URL__) return window.__WS_URL__;
    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${protocol}//${location.host}`;
  }

  function connect(onMessage, onStatus, sessionPin, joinData) {
    messageHandler = onMessage;
    statusHandler = onStatus;
    pin = sessionPin;
    extraJoinData = joinData || null;

    _doConnect();
  }

  function _doConnect() {
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      return;
    }

    const url = getWsUrl();
    statusHandler?.('connecting');

    try {
      ws = new WebSocket(url);
    } catch (err) {
      console.error('WebSocket creation error:', err);
      _scheduleReconnect();
      return;
    }

    ws.onopen = () => {
      console.log('WebSocket connected');
      reconnectAttempt = 0;
      statusHandler?.('connected');

      // Send join event
      const joinPayload = { pin: pin || undefined };
      if (extraJoinData) Object.assign(joinPayload, extraJoinData);
      ws.send(JSON.stringify({
        type: 'join',
        data: joinPayload
      }));
    };

    ws.onmessage = (event) => {
      try {
        const msg = JSON.parse(event.data);
        messageHandler?.(msg);
      } catch (err) {
        console.error('Message parse error:', err);
      }
    };

    ws.onclose = (event) => {
      console.log('WebSocket closed:', event.code, event.reason);
      statusHandler?.('disconnected', event.code);

      // 정원 초과(4002): 끊긴 학생의 이전 접속이 최대 1분쯤 자리를 차지하므로, 천천히 다시 시도한다
      if (event.code === 4002) {
        _scheduleReconnect(SESSION_FULL_RETRY_MS);
        return;
      }

      // Don't reconnect on: normal close, auth failure, invalid teacher token
      // (4003: stale/빈 교사 토큰 — 같은 토큰으로 재조인해봐야 다시 거부되므로 중단)
      if (event.code === 1000 || event.code === 4001 || event.code === 4003) return;

      _scheduleReconnect();
    };

    ws.onerror = (err) => {
      console.error('WebSocket error:', err);
    };
  }

  function _scheduleReconnect(baseDelay) {
    if (reconnectTimer) return;

    // Exponential backoff: 1s, 2s, 4s, 8s, 16s, 30s (max)
    const base = baseDelay || Math.min(1000 * Math.pow(2, reconnectAttempt), MAX_RECONNECT_DELAY);
    // 한꺼번에 끊긴 학생들이 같은 순간에 몰리지 않도록 0.5~1.5배로 흩어 놓는다
    const delay = Math.round(base * (0.5 + Math.random()));
    reconnectAttempt++;

    console.log(`Reconnecting in ${delay / 1000}s (attempt ${reconnectAttempt})...`);
    statusHandler?.('reconnecting');

    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      _doConnect();
    }, delay);
  }

  function disconnect() {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }

    if (ws) {
      ws.onclose = null; // Prevent reconnect
      ws.close();
      ws = null;
    }
  }

  function reconnect(newUrl) {
    // Update WS URL if provided (e.g., port changed)
    if (newUrl) window.__WS_URL__ = newUrl;

    // Close existing connection without triggering auto-reconnect
    disconnect();

    // Reset backoff and reconnect immediately
    reconnectAttempt = 0;
    _doConnect();
  }

  function isConnected() {
    return ws && ws.readyState === WebSocket.OPEN;
  }

  function isConnecting() {
    return ws && ws.readyState === WebSocket.CONNECTING;
  }

  function send(type, data) {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify({ type, data }));
  }

  return {
    connect,
    disconnect,
    reconnect,
    isConnected,
    isConnecting,
    send,
  };
})();
