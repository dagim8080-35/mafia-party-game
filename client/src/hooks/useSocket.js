import { useEffect, useRef, useState, useCallback } from 'react';
import { io } from 'socket.io-client';
import { sanitizeText } from '@shared/gameEngine.js';

const SESSION_KEY = 'mafia_room_session';
const HOTSPOT_SESSION_KEY = 'mafia_hotspot_session';
const SERVER_URL_KEY = 'mafia_server_url';
const ACCESS_CODE_KEY = 'mafia_access_code';
const DEFAULT_APK_SERVER = 'https://mafia-app-production-9f26330d.up.railway.app';
const ENV_SERVER_URL =
  typeof import.meta !== 'undefined' && import.meta.env?.VITE_SERVER_URL
    ? String(import.meta.env.VITE_SERVER_URL)
    : '';

export function readInitialRoomCode() {
  try {
    const params = new URLSearchParams(window.location.search);
    return sanitizeText(params.get('room') || '', 20)
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, '');
  } catch {
    return '';
  }
}

function getHotspotBridge() {
  try {
    const bridge = typeof window !== 'undefined' ? window.MafiaHotspot : null;
    if (bridge && typeof bridge.isAvailable === 'function' && bridge.isAvailable()) {
      return bridge;
    }
    return null;
  } catch {
    return null;
  }
}

function safeJsonParse(raw, fallback = null) {
  try {
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

export function formatHotspotWsUrl(protocol, host) {
  const wsProto = protocol === 'https:' ? 'wss:' : 'ws:';
  return `${wsProto}//${host}/hotspot-ws`;
}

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

export function loadSavedSession(storageKey = SESSION_KEY) {
  try {
    const raw = sessionStorage.getItem(storageKey);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export function saveSession(session, storageKey = SESSION_KEY) {
  try {
    if (session) {
      sessionStorage.setItem(storageKey, JSON.stringify(session));
    } else {
      sessionStorage.removeItem(storageKey);
    }
  } catch {
    // ignore storage errors
  }
}

export function useSocket() {
  const socketRef = useRef(null);
  const browserWsRef = useRef(null);
  const pendingAcksRef = useRef(new Map());
  const ackSeqRef = useRef(1);
  const nativeConnectWaiterRef = useRef(null);
  const discoverWaiterRef = useRef(null);
  const resolveWaiterRef = useRef(null);
  const qrWaiterRef = useRef(null);
  const hotspotTargetRef = useRef(null);
  const accessBlockedRef = useRef(false);

  const embedded = isEmbeddedApp();
  const bridge = getHotspotBridge();
  const hotspotSupported = Boolean(bridge);

  const envServerUrl = isSafeServerUrl(ENV_SERVER_URL)
    ? ENV_SERVER_URL.trim().replace(/\/+$/, '')
    : '';
  const [serverUrl, setServerUrlState] = useState(() => (embedded ? loadServerUrl() : envServerUrl));
  const [accessCode, setAccessCodeState] = useState(() => loadAccessCode());
  const [connectNonce, setConnectNonce] = useState(0);
  const [transportMode, setTransportMode] = useState('socketio'); // 'socketio' | 'browser_ws' | 'native_hotspot'
  const [initialRoomCode] = useState(() => readInitialRoomCode());
  const [accessRequired, setAccessRequired] = useState(false);
  const [accessError, setAccessError] = useState('');
  const [connectionError, setConnectionError] = useState('');
  const [connected, setConnected] = useState(false);
  const [hotspotConnected, setHotspotConnected] = useState(false);
  const [roomState, setRoomState] = useState(null);
  const [kickedMessage, setKickedMessage] = useState(null);
  const [isHotspotHost, setIsHotspotHost] = useState(false);
  const [hotspotInfo, setHotspotInfo] = useState(null);
  const [hotspotGames, setHotspotGames] = useState([]);
  const [hotspotScanning, setHotspotScanning] = useState(false);

  const sessionStorageKey =
    transportMode === 'socketio' ? SESSION_KEY : HOTSPOT_SESSION_KEY;

  const rejectPendingAcks = useCallback((message) => {
    for (const [id, entry] of pendingAcksRef.current.entries()) {
      clearTimeout(entry.timer);
      entry.resolve({ ok: false, error: message });
      pendingAcksRef.current.delete(id);
    }
  }, []);

  const handleHotspotEnvelope = useCallback(
    (raw) => {
      const msg = typeof raw === 'string' ? safeJsonParse(raw) : raw;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'ack' && msg.id != null) {
        const entry = pendingAcksRef.current.get(String(msg.id));
        if (entry) {
          clearTimeout(entry.timer);
          pendingAcksRef.current.delete(String(msg.id));
          entry.resolve(msg.res || { ok: false, error: 'Empty response from hotspot host.' });
        }
        return;
      }
      if (msg.type === 'event') {
        if (msg.event === 'room:state') {
          setRoomState(msg.payload || null);
          if (msg.payload?.code) {
            setHotspotInfo((prev) => (prev ? { ...prev, roomCode: msg.payload.code } : prev));
          }
        } else if (msg.event === 'room:kicked') {
          saveSession(null, HOTSPOT_SESSION_KEY);
          setRoomState(null);
          setKickedMessage(msg.payload?.message || 'Removed from room.');
        }
      }
    },
    []
  );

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

  // Detect browser Hotspot LAN server (Android HotspotLanServer or Node LAN server)
  useEffect(() => {
    if (embedded || envServerUrl) return undefined;
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch('/api/health', { cache: 'no-store' });
        const health = await res.json();
        if (!cancelled && health?.ok && health?.mode === 'hotspot') {
          setTransportMode('browser_ws');
        }
      } catch {
        // Not served by hotspot HTTP server
      }
      try {
        const infoRes = await fetch('/api/hotspot-info', { cache: 'no-store' });
        const info = await infoRes.json();
        if (!cancelled && info?.ok) {
          setHotspotInfo(info);
        }
      } catch {
        // Ignore when endpoint unavailable
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [embedded, envServerUrl]);

  // Register native Android Hotspot bridge callbacks
  useEffect(() => {
    if (!hotspotSupported) return undefined;

    window.__onHotspotMessage = (rawJson) => {
      handleHotspotEnvelope(rawJson);
    };
    window.__onHotspotEvent = (type, data) => {
      const payload = typeof data === 'string' ? safeJsonParse(data, {}) : data || {};
      if (type === 'connected') {
        setHotspotConnected(true);
        if (nativeConnectWaiterRef.current) {
          clearTimeout(nativeConnectWaiterRef.current.timer);
          nativeConnectWaiterRef.current.resolve({ ok: true });
          nativeConnectWaiterRef.current = null;
        }
        const saved = loadSavedSession(HOTSPOT_SESSION_KEY);
        const currentBridge = getHotspotBridge();
        if (saved?.code && saved?.token && currentBridge) {
          const id = String(ackSeqRef.current++);
          currentBridge.send(
            JSON.stringify({
              id,
              event: 'room:join',
              payload: { code: saved.code, token: saved.token },
            })
          );
        }
      } else if (type === 'disconnected') {
        setHotspotConnected(false);
        rejectPendingAcks('Disconnected from hotspot host.');
        if (nativeConnectWaiterRef.current) {
          clearTimeout(nativeConnectWaiterRef.current.timer);
          nativeConnectWaiterRef.current.resolve({
            ok: false,
            error: payload?.error || 'Could not reach hotspot host.',
          });
          nativeConnectWaiterRef.current = null;
        }
      } else if (type === 'qrError') {
        if (qrWaiterRef.current) {
          clearTimeout(qrWaiterRef.current.timer);
          qrWaiterRef.current.resolve({
            ok: false,
            error: payload?.error || 'QR scan failed.',
          });
          qrWaiterRef.current = null;
        }
      }
    };
    window.__onHotspotGames = (jsonStr) => {
      setHotspotScanning(false);
      const list = safeJsonParse(jsonStr, []);
      const safeList = Array.isArray(list) ? list : [];
      setHotspotGames(safeList);
      if (discoverWaiterRef.current) {
        clearTimeout(discoverWaiterRef.current.timer);
        discoverWaiterRef.current.resolve(safeList);
        discoverWaiterRef.current = null;
      }
    };
    window.__onHotspotTargetResolved = (jsonStr) => {
      const res = safeJsonParse(jsonStr, { ok: false, error: 'Invalid hotspot target.' });
      if (resolveWaiterRef.current) {
        clearTimeout(resolveWaiterRef.current.timer);
        resolveWaiterRef.current.resolve(res);
        resolveWaiterRef.current = null;
      }
    };
    window.__onHotspotQrScanned = (text) => {
      if (qrWaiterRef.current) {
        clearTimeout(qrWaiterRef.current.timer);
        qrWaiterRef.current.resolve({ ok: Boolean(text), text: text || '' });
        qrWaiterRef.current = null;
      }
    };

    const status = safeJsonParse(getHotspotBridge()?.getHostStatus(), null);
    if (status?.running) {
      setIsHotspotHost(true);
      setHotspotInfo(status);
    }

    return () => {
      delete window.__onHotspotMessage;
      delete window.__onHotspotEvent;
      delete window.__onHotspotGames;
      delete window.__onHotspotTargetResolved;
      delete window.__onHotspotQrScanned;
    };
  }, [hotspotSupported, handleHotspotEnvelope, rejectPendingAcks]);

  // Browser WebSocket transport when loaded from Android Hotspot HTTP server
  useEffect(() => {
    if (transportMode !== 'browser_ws') return undefined;

    let cancelled = false;
    let reconnectTimer = null;

    const connectBrowserWs = () => {
      if (cancelled) return;
      try {
        const ws = new WebSocket(formatHotspotWsUrl(window.location.protocol, window.location.host));
        browserWsRef.current = ws;

        ws.onopen = () => {
          if (cancelled) {
            ws.close();
            return;
          }
          setHotspotConnected(true);
          setConnectionError('');
          const saved = loadSavedSession(HOTSPOT_SESSION_KEY);
          if (saved?.code && saved?.token) {
            const id = String(ackSeqRef.current++);
            ws.send(
              JSON.stringify({
                id,
                event: 'room:join',
                payload: { code: saved.code, token: saved.token },
              })
            );
          }
        };

        ws.onmessage = (evt) => {
          handleHotspotEnvelope(evt.data);
        };

        ws.onclose = () => {
          setHotspotConnected(false);
          rejectPendingAcks('Hotspot connection closed. Reconnecting...');
          if (!cancelled) {
            reconnectTimer = setTimeout(connectBrowserWs, 1500);
          }
        };

        ws.onerror = () => {
          setConnectionError('Unable to reach hotspot host — retrying.');
        };
      } catch {
        if (!cancelled) {
          reconnectTimer = setTimeout(connectBrowserWs, 1500);
        }
      }
    };

    connectBrowserWs();
    return () => {
      cancelled = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      try {
        browserWsRef.current?.close();
      } catch {
        // ignore close error
      }
      browserWsRef.current = null;
      setHotspotConnected(false);
    };
  }, [transportMode, handleHotspotEnvelope, rejectPendingAcks]);

  // Cloud / Node Socket.IO transport
  useEffect(() => {
    if (transportMode !== 'socketio') return undefined;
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
  }, [transportMode, embedded, serverUrl, accessCode, connectNonce]);

  const emitAck = useCallback(
    (event, payload = {}) => {
      if (transportMode === 'browser_ws' || transportMode === 'native_hotspot') {
        return new Promise((resolve) => {
          const id = String(ackSeqRef.current++);
          const msg = JSON.stringify({ id, event, payload });
          const timer = setTimeout(() => {
            pendingAcksRef.current.delete(id);
            resolve({ ok: false, error: 'Hotspot host timed out. Please try again.' });
          }, 10000);
          pendingAcksRef.current.set(id, { resolve, timer });

          if (transportMode === 'browser_ws') {
            const ws = browserWsRef.current;
            if (!ws || ws.readyState !== WebSocket.OPEN) {
              clearTimeout(timer);
              pendingAcksRef.current.delete(id);
              resolve({ ok: false, error: 'Hotspot connection lost. Reconnecting...' });
              return;
            }
            ws.send(msg);
          } else {
            const currentBridge = getHotspotBridge();
            if (!currentBridge) {
              clearTimeout(timer);
              pendingAcksRef.current.delete(id);
              resolve({ ok: false, error: 'Hotspot bridge is unavailable.' });
              return;
            }
            currentBridge.send(msg);
          }
        });
      }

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
    },
    [transportMode]
  );

  const emitAckOverNativeRef = useCallback((event, payload = {}) => {
    return new Promise((resolve) => {
      const currentBridge = getHotspotBridge();
      if (!currentBridge) {
        resolve({ ok: false, error: 'Hotspot bridge is unavailable.' });
        return;
      }
      const id = String(ackSeqRef.current++);
      const timer = setTimeout(() => {
        pendingAcksRef.current.delete(id);
        resolve({ ok: false, error: 'Hotspot host timed out. Please try again.' });
      }, 10000);
      pendingAcksRef.current.set(id, { resolve, timer });
      currentBridge.send(JSON.stringify({ id, event, payload }));
    });
  }, []);

  const createRoom = useCallback(
    async ({ name, settings }) => {
      setKickedMessage(null);
      const res = await emitAck('room:create', { name, settings });
      if (res.ok) {
        saveSession({ code: res.code, playerId: res.playerId, token: res.token }, sessionStorageKey);
        if (transportMode === 'browser_ws') {
          try {
            const infoRes = await fetch('/api/hotspot-info', { cache: 'no-store' });
            const info = await infoRes.json();
            if (info?.ok) setHotspotInfo(info);
          } catch {
            // ignore
          }
        }
      }
      return res;
    },
    [emitAck, sessionStorageKey, transportMode]
  );

  const joinRoom = useCallback(
    async ({ code, name }) => {
      setKickedMessage(null);
      const res = await emitAck('room:join', { code, name });
      if (res.ok) {
        saveSession({ code: res.code, playerId: res.playerId, token: res.token }, sessionStorageKey);
      }
      return res;
    },
    [emitAck, sessionStorageKey]
  );

  const connectNativeHotspot = useCallback((hostIp, port) => {
    return new Promise((resolve) => {
      const currentBridge = getHotspotBridge();
      if (!currentBridge) {
        resolve({ ok: false, error: 'Hotspot requires the Mafia Android app.' });
        return;
      }
      if (nativeConnectWaiterRef.current) {
        clearTimeout(nativeConnectWaiterRef.current.timer);
      }
      const timer = setTimeout(() => {
        nativeConnectWaiterRef.current = null;
        resolve({ ok: false, error: 'Timed out connecting to hotspot host.' });
      }, 6500);
      nativeConnectWaiterRef.current = { resolve, timer };
      currentBridge.connect(hostIp, Number(port));
    });
  }, []);

  const discoverHotspotGames = useCallback(() => {
    const currentBridge = getHotspotBridge();
    if (!currentBridge) return Promise.resolve([]);
    setHotspotScanning(true);
    return new Promise((resolve) => {
      if (discoverWaiterRef.current) {
        clearTimeout(discoverWaiterRef.current.timer);
      }
      const timer = setTimeout(() => {
        setHotspotScanning(false);
        discoverWaiterRef.current = null;
        resolve([]);
      }, 2600);
      discoverWaiterRef.current = { resolve, timer };
      currentBridge.discoverGamesAsync();
    });
  }, []);

  const resolveHotspotTarget = useCallback((rawInput) => {
    const currentBridge = getHotspotBridge();
    if (!currentBridge) {
      return Promise.resolve({ ok: false, error: 'Hotspot resolution requires the Android app.' });
    }
    return new Promise((resolve) => {
      if (resolveWaiterRef.current) {
        clearTimeout(resolveWaiterRef.current.timer);
      }
      const timer = setTimeout(() => {
        resolveWaiterRef.current = null;
        resolve({ ok: false, error: 'Could not resolve hotspot address.' });
      }, 5000);
      resolveWaiterRef.current = { resolve, timer };
      currentBridge.resolveTargetAsync(String(rawInput || ''));
    });
  }, []);

  const scanHotspotQr = useCallback(() => {
    const currentBridge = getHotspotBridge();
    if (!currentBridge) {
      return Promise.resolve({ ok: false, error: 'Camera QR scanner requires the Android app.' });
    }
    return new Promise((resolve) => {
      if (qrWaiterRef.current) {
        clearTimeout(qrWaiterRef.current.timer);
      }
      const timer = setTimeout(() => {
        qrWaiterRef.current = null;
        resolve({ ok: false, error: 'QR scan cancelled or timed out.' });
      }, 60000);
      qrWaiterRef.current = { resolve, timer };
      currentBridge.scanQrCode();
    });
  }, []);

  const hostHotspotGame = useCallback(
    async ({ name, settings }) => {
      const currentBridge = getHotspotBridge();
      if (!currentBridge) {
        return { ok: false, error: 'Hotspot hosting is available in the Mafia Android app.' };
      }
      setKickedMessage(null);
      saveSession(null, HOTSPOT_SESSION_KEY);
      const startInfo = safeJsonParse(currentBridge.startHost(), {
        ok: false,
        error: 'Could not start hotspot host server.',
      });
      if (!startInfo?.ok) {
        return { ok: false, error: startInfo?.error || 'Could not start hotspot host server.' };
      }

      hotspotTargetRef.current = { hostIp: '127.0.0.1', port: startInfo.port };
      setTransportMode('native_hotspot');
      setIsHotspotHost(true);
      setHotspotInfo(startInfo);

      const connRes = await connectNativeHotspot('127.0.0.1', startInfo.port);
      if (!connRes?.ok) {
        currentBridge.stopHost();
        setIsHotspotHost(false);
        setHotspotInfo(null);
        setTransportMode('socketio');
        return { ok: false, error: connRes?.error || 'Failed to attach host player to hotspot.' };
      }

      const createRes = await emitAckOverNativeRef('room:create', { name, settings });
      if (!createRes?.ok) {
        currentBridge.disconnect();
        currentBridge.stopHost();
        setIsHotspotHost(false);
        setHotspotInfo(null);
        setTransportMode('socketio');
        return createRes;
      }

      saveSession(
        { code: createRes.code, playerId: createRes.playerId, token: createRes.token },
        HOTSPOT_SESSION_KEY
      );
      const updatedStatus = safeJsonParse(currentBridge.getHostStatus(), startInfo);
      setHotspotInfo({ ...updatedStatus, roomCode: createRes.code });
      return createRes;
    },
    [connectNativeHotspot, emitAckOverNativeRef]
  );

  const joinHotspotGame = useCallback(
    async ({ target, hostIp, port, code, name }) => {
      const currentBridge = getHotspotBridge();
      if (!currentBridge) {
        return { ok: false, error: 'Hotspot joining is available in the Mafia Android app.' };
      }
      setKickedMessage(null);
      saveSession(null, HOTSPOT_SESSION_KEY);

      let resolvedIp = hostIp;
      let resolvedPort = Number(port) || 38471;
      let resolvedRoomCode = sanitizeText(code || '', 20).toUpperCase().replace(/[^A-Z0-9]/g, '');

      if (!resolvedIp && target) {
        const resolved = await resolveHotspotTarget(target);
        if (!resolved?.ok || !resolved?.ip) {
          return {
            ok: false,
            error: resolved?.error || 'Could not find hotspot host from that code.',
          };
        }
        resolvedIp = resolved.ip;
        resolvedPort = Number(resolved.port) || 38471;
        if (!resolvedRoomCode && resolved.roomCode) {
          resolvedRoomCode = resolved.roomCode;
        }
      }

      if (!resolvedIp) {
        return { ok: false, error: 'Enter a Hotspot Group Code, host IP, or pick a nearby game.' };
      }

      hotspotTargetRef.current = { hostIp: resolvedIp, port: resolvedPort };
      setTransportMode('native_hotspot');
      setIsHotspotHost(false);
      setHotspotInfo({
        ok: true,
        mode: 'hotspot',
        hostIp: resolvedIp,
        port: resolvedPort,
        roomCode: resolvedRoomCode,
        joinUrl: `http://${resolvedIp}:${resolvedPort}${resolvedRoomCode ? `/?room=${resolvedRoomCode}` : ''}`,
      });

      const connRes = await connectNativeHotspot(resolvedIp, resolvedPort);
      if (!connRes?.ok) {
        setHotspotInfo(null);
        setTransportMode('socketio');
        return { ok: false, error: connRes?.error || 'Could not connect to hotspot host.' };
      }

      const joinRes = await emitAckOverNativeRef('room:join', {
        code: resolvedRoomCode,
        name,
      });
      if (!joinRes?.ok) {
        currentBridge.disconnect();
        setHotspotInfo(null);
        setTransportMode('socketio');
        return joinRes;
      }

      saveSession(
        { code: joinRes.code, playerId: joinRes.playerId, token: joinRes.token },
        HOTSPOT_SESSION_KEY
      );
      setHotspotInfo((prev) => (prev ? { ...prev, roomCode: joinRes.code } : prev));
      return joinRes;
    },
    [connectNativeHotspot, emitAckOverNativeRef, resolveHotspotTarget]
  );

  const stopHotspot = useCallback(() => {
    const currentBridge = getHotspotBridge();
    if (currentBridge) {
      try {
        currentBridge.disconnect();
        currentBridge.stopHost();
      } catch {
        // ignore bridge stop errors
      }
    }
    hotspotTargetRef.current = null;
    rejectPendingAcks('Hotspot session closed.');
    saveSession(null, HOTSPOT_SESSION_KEY);
    setHotspotConnected(false);
    setIsHotspotHost(false);
    setHotspotInfo(null);
    setRoomState(null);
    setTransportMode((prev) => (prev === 'native_hotspot' ? 'socketio' : prev));
  }, [rejectPendingAcks]);

  const leaveRoom = useCallback(async () => {
    await emitAck('room:leave');
    saveSession(null, sessionStorageKey);
    setRoomState(null);
    if (transportMode === 'native_hotspot') {
      const currentBridge = getHotspotBridge();
      if (currentBridge) {
        currentBridge.disconnect();
        if (isHotspotHost) {
          currentBridge.stopHost();
        }
      }
      setHotspotConnected(false);
      setIsHotspotHost(false);
      setHotspotInfo(null);
      setTransportMode('socketio');
    }
  }, [emitAck, isHotspotHost, sessionStorageKey, transportMode]);

  const effectiveConnected =
    transportMode === 'socketio' ? connected : hotspotConnected;

  return {
    connected: effectiveConnected,
    cloudConnected: connected,
    embedded,
    transportMode,
    isHotspotMode: transportMode !== 'socketio' || hotspotInfo?.mode === 'hotspot',
    hotspotSupported,
    isHotspotHost,
    hotspotInfo,
    hotspotGames,
    hotspotScanning,
    initialRoomCode,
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
    discoverHotspotGames,
    resolveHotspotTarget,
    scanHotspotQr,
    hostHotspotGame,
    joinHotspotGame,
    stopHotspot,
  };
}
