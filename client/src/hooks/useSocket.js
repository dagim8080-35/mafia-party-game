import { useEffect, useRef, useState, useCallback } from 'react';
import { io } from 'socket.io-client';
import { sanitizeText } from '@shared/gameEngine.js';

const SESSION_KEY = 'mafia_room_session';
const SERVER_URL_KEY = 'mafia_server_url';
const ACCESS_CODE_KEY = 'mafia_access_code';
const DEFAULT_APK_SERVER = 'https://mafia-app-production-9f26330d.up.railway.app';
const ENV_SERVER_URL =
  typeof import.meta !== 'undefined' && import.meta.env?.VITE_SERVER_URL
    ? String(import.meta.env.VITE_SERVER_URL)
    : '';

export function isEmbeddedApp() {
  try {
    return (
      window.location.hostname === 'appassets.androidplatform.net' ||
      window.location.protocol === 'file:'
    );
  } catch {
    return false;
  }
}

export function isSafeServerUrl(url) {
  if (typeof url !== 'string' || !url.trim()) return false;
  try {
    const parsed = new URL(url.trim());
    if (parsed.protocol === 'https:') return true;
    if (
      parsed.protocol === 'http:' &&
      (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function loadServerUrl() {
  try {
    const stored = localStorage.getItem(SERVER_URL_KEY) || '';
    return isSafeServerUrl(stored) ? stored.replace(/\/+$/, '') : DEFAULT_APK_SERVER;
  } catch {
    return DEFAULT_APK_SERVER;
  }
}

export function saveServerUrl(url) {
  try {
    if (isSafeServerUrl(url)) localStorage.setItem(SERVER_URL_KEY, url.trim().replace(/\/+$/, ''));
    else localStorage.removeItem(SERVER_URL_KEY);
  } catch {
    // ignore storage errors
  }
}

export function loadAccessCode() {
  try {
    return localStorage.getItem(ACCESS_CODE_KEY) || '';
  } catch {
    return '';
  }
}

export function saveAccessCode(code) {
  try {
    if (code) localStorage.setItem(ACCESS_CODE_KEY, code);
    else localStorage.removeItem(ACCESS_CODE_KEY);
  } catch {
    // ignore storage errors
  }
}

export function loadSavedSession() {
  try {
    const raw = sessionStorage.getItem(SESSION_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export function saveSession(session) {
  try {
    if (session) {
      sessionStorage.setItem(SESSION_KEY, JSON.stringify(session));
    } else {
      sessionStorage.removeItem(SESSION_KEY);
    }
  } catch {
    // ignore storage errors
  }
}

export function useSocket() {
  const socketRef = useRef(null);
  const embedded = isEmbeddedApp();
  const envServerUrl = isSafeServerUrl(ENV_SERVER_URL)
    ? ENV_SERVER_URL.trim().replace(/\/+$/, '')
    : '';
  const [serverUrl, setServerUrlState] = useState(() => (embedded ? loadServerUrl() : envServerUrl));
  const [accessCode, setAccessCodeState] = useState(() => loadAccessCode());
  const [connectNonce, setConnectNonce] = useState(0);
  const [accessRequired, setAccessRequired] = useState(false);
  const [accessError, setAccessError] = useState('');
  const [connectionError, setConnectionError] = useState('');
  const [connected, setConnected] = useState(false);
  const [roomState, setRoomState] = useState(null);
  const [kickedMessage, setKickedMessage] = useState(null);
  const accessBlockedRef = useRef(false);

  const updateServerUrl = useCallback((nextUrl) => {
    const trimmed = String(nextUrl || '').trim().replace(/\/+$/, '');
    if (!isSafeServerUrl(trimmed)) return;
    saveServerUrl(trimmed);
    setServerUrlState(trimmed);
  }, []);

  const updateAccessCode = useCallback((nextCode) => {
    const trimmed = sanitizeText(nextCode, 64);
    saveAccessCode(trimmed);
    accessBlockedRef.current = false;
    setAccessError('');
    setConnectionError('');
    setAccessCodeState(trimmed);
    setConnectNonce((n) => n + 1);
  }, []);

  const retryConnection = useCallback(() => {
    accessBlockedRef.current = false;
    setConnectionError('');
    const socket = socketRef.current;
    if (socket) {
      if (!socket.connected) {
        socket.connect();
      }
    } else {
      setConnectNonce((n) => n + 1);
    }
  }, []);

  useEffect(() => {
    const target = serverUrl || undefined;
    if (embedded && !target) {
      setConnected(false);
      return undefined;
    }

    const socket = io(target, {
      transports: ['polling', 'websocket'],
      auth: accessCode ? { accessCode } : {},
      autoConnect: true,
      reconnection: true,
      reconnectionAttempts: Infinity,
      reconnectionDelay: 1000,
      reconnectionDelayMax: 8000,
      timeout: 20000,
    });
    socketRef.current = socket;

    socket.on('connect', () => {
      accessBlockedRef.current = false;
      setConnected(true);
      setAccessRequired(false);
      setAccessError('');
      setConnectionError('');
      const saved = loadSavedSession();
      if (saved?.code && saved?.token) {
        socket.emit('room:join', { code: saved.code, token: saved.token }, (res) => {
          if (!res?.ok) {
            saveSession(null);
          }
        });
      }
    });

    socket.on('connect_error', (err) => {
      setConnected(false);
      if (err?.message === 'ACCESS_CODE_REQUIRED') {
        accessBlockedRef.current = true;
        setAccessRequired(true);
        setConnectionError('');
        setAccessError(
          accessCode
            ? 'Invalid private access code.'
            : 'Enter the private access code to unlock Live Multiplayer.'
        );
        socket.disconnect();
      } else if (err?.message === 'ACCESS_RATE_LIMITED') {
        accessBlockedRef.current = true;
        setAccessRequired(true);
        setConnectionError('');
        setAccessError('Too many failed attempts. Please wait a minute.');
        socket.disconnect();
      } else {
        setConnectionError('Unable to reach multiplayer server yet — retrying automatically.');
      }
    });

    socket.on('disconnect', () => {
      setConnected(false);
    });

    const handleWakeOrOnline = () => {
      if (!accessBlockedRef.current && !socket.connected) {
        setConnectionError('');
        socket.connect();
      }
    };
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        handleWakeOrOnline();
      }
    };
    window.addEventListener('online', handleWakeOrOnline);
    document.addEventListener('visibilitychange', handleVisibility);

    socket.on('room:state', (nextState) => {
      setRoomState(nextState);
    });

    socket.on('room:kicked', ({ message }) => {
      saveSession(null);
      setRoomState(null);
      setKickedMessage(message || 'Removed from room.');
    });

    return () => {
      window.removeEventListener('online', handleWakeOrOnline);
      document.removeEventListener('visibilitychange', handleVisibility);
      socket.disconnect();
      socketRef.current = null;
      setConnected(false);
    };
  }, [embedded, serverUrl, accessCode, connectNonce]);

  const emitAck = useCallback((event, payload = {}) => {
    return new Promise((resolve) => {
      const socket = socketRef.current;
      if (!socket || !socket.connected) {
        if (socket && !accessBlockedRef.current) {
          socket.connect();
        }
        return resolve({ ok: false, error: 'Connection lost. Reconnecting to server...' });
      }
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          resolve({ ok: false, error: 'Server response timed out. Please try again.' });
        }
      }, 10000);
      socket.emit(event, payload, (res) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(res || { ok: false, error: 'No response from server.' });
        }
      });
    });
  }, []);

  const createRoom = useCallback(
    async ({ name, settings }) => {
      setKickedMessage(null);
      const res = await emitAck('room:create', { name, settings });
      if (res.ok) {
        saveSession({ code: res.code, playerId: res.playerId, token: res.token });
      }
      return res;
    },
    [emitAck]
  );

  const joinRoom = useCallback(
    async ({ code, name }) => {
      setKickedMessage(null);
      const res = await emitAck('room:join', { code, name });
      if (res.ok) {
        saveSession({ code: res.code, playerId: res.playerId, token: res.token });
      }
      return res;
    },
    [emitAck]
  );

  const leaveRoom = useCallback(async () => {
    await emitAck('room:leave');
    saveSession(null);
    setRoomState(null);
  }, [emitAck]);

  return {
    connected,
    embedded,
    serverUrl,
    updateServerUrl,
    accessCode,
    accessRequired,
    accessError,
    connectionError,
    updateAccessCode,
    retryConnection,
    roomState,
    kickedMessage,
    clearKickedMessage: () => setKickedMessage(null),
    createRoom,
    joinRoom,
    leaveRoom,
    emitAck,
  };
}
