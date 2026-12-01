'use strict';
// =====================================================================
//  MaxCord — app.js
//  Mesh WebRTC com negociação perfeita (um offer por par) para
//  várias pessoas transmitirem tela ao mesmo tempo sem tela preta.
// =====================================================================

// ==================== ESTADO GLOBAL ====================

let socket = null;

let myId = null;
let myName = '';
let isOwner = false;

let currentRoomId = null;
let roomName = '';

let screenStream = null;
let cameraStream = null;
let micStream = null;

// Track de áudio que realmente enviamos aos peers (tela + mic mesclado, só tela, ou só mic).
// Quem entra depois PRECISA receber este mesmo track — getMicAudioTrack() sozinho não basta.
let outboundAudioTrack = null;
let outboundAudioStream = null; // mantém referência viva (merge/tela)

let isScreenSharing = false;
let isCameraOn = false;
let isMicOn = false;
let isAudioMuted = false;
let currentFacingMode = 'user';  // câmera frontal por padrão
let streamQuality = 'high';      // qualidade padrão
let roomHasPassword = false;

// Estado do chat
let chatUnread = 0;
let chatOpen = false;

// peerId -> { pc, streams, videoSender, audioSender, makingOffer, ignoreOffer, isSettingRemoteAnswerPending, needsNegotiation, disconnectTimer, iceFailTimer }
const peers = new Map();
const pendingIce = new Map();
let socketListenersBound = false;
let lastJoinPassword = '';
let screenShareBusy = false;

// id -> { name, isOwner, isBroadcasting, broadcastType, hasAudio, hasMic, micMuted, photoUrl, termsAccepted }
const participants = new Map();

// tileId -> element
const tiles = new Map();

// Volume por peer (0–1). Default 1. Usado no clique direito / long-press / botão
const peerVolumes = new Map();
let tileContextMenuEl = null;

// Canvas compositor
let compositeCanvas = null;
let compositeCtx = null;
let compositeStream = null;
let compScreenEl = null;
let compCameraEl = null;
let compRAF = null;
let compTimer = null;

// ==================== ICE CONFIG ====================
// STUN: descobre o IP público do usuário
// TURN: retransmite a mídia quando conexão direta falha (NAT/firewall)

let iceConfig = {
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun2.l.google.com:19302' },
    { urls: 'stun:stun3.l.google.com:19302' },
    { urls: 'stun:stun.cloudflare.com:3478' },
    {
      urls: [
        'turn:openrelay.metered.ca:80',
        'turn:openrelay.metered.ca:443',
        'turn:openrelay.metered.ca:443?transport=tcp',
        'turns:openrelay.metered.ca:443'
      ],
      username: 'openrelayproject',
      credential: 'openrelayproject'
    }
  ],
  iceCandidatePoolSize: 4,
  iceTransportPolicy: 'all',
  bundlePolicy: 'max-bundle',
  rtcpMuxPolicy: 'require'
};

async function loadIceConfig() {
  try {
    const base = window.SOCKET_URL || location.origin;
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const tid = ctrl ? setTimeout(() => ctrl.abort(), 2000) : null;
    const res = await fetch(`${base}/api/ice`, ctrl ? { signal: ctrl.signal } : undefined);
    if (tid) clearTimeout(tid);
    if (!res.ok) return;
    const data = await res.json();
    if (data && Array.isArray(data.iceServers) && data.iceServers.length) {
      iceConfig = Object.assign({}, iceConfig, { iceServers: data.iceServers });
    }
  } catch (_) {}
}

function shouldOffer(peerId) {
  return !!(myId && peerId && myId < peerId);
}

// ==================== UTILITÁRIOS ====================

function nameInitial(name) { return (name || '?').charAt(0).toUpperCase(); }

function nameColor(name) {
  const colors = ['#7c3aed','#2563eb','#0891b2','#059669','#d97706','#dc2626','#db2777','#0d9488'];
  let h = 0;
  for (let i = 0; i < (name || '').length; i++) h = (h * 31 + name.charCodeAt(i)) & 0xffff;
  return colors[h % colors.length];
}


// ==================== SONS DE NOTIFICAÇÃO ====================
let _audioCtx = null;
function getAudioCtx() {
  if (!_audioCtx) {
    try { _audioCtx = new (window.AudioContext || window.webkitAudioContext)(); } catch (_) {}
  }
  if (_audioCtx && _audioCtx.state === 'suspended') _audioCtx.resume().catch(() => {});
  return _audioCtx;
}
/** type: message | join | leave */
function playSound(type) {
  try {
    const ctx = getAudioCtx();
    if (!ctx) return;
    const now = ctx.currentTime;
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.connect(g); g.connect(ctx.destination);
    if (type === 'join') {
      o.type = 'sine';
      o.frequency.setValueAtTime(520, now);
      o.frequency.exponentialRampToValueAtTime(780, now + 0.12);
      g.gain.setValueAtTime(0.0001, now);
      g.gain.exponentialRampToValueAtTime(0.12, now + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, now + 0.28);
      o.start(now); o.stop(now + 0.3);
    } else if (type === 'leave') {
      o.type = 'triangle';
      o.frequency.setValueAtTime(420, now);
      o.frequency.exponentialRampToValueAtTime(220, now + 0.2);
      g.gain.setValueAtTime(0.0001, now);
      g.gain.exponentialRampToValueAtTime(0.1, now + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, now + 0.32);
      o.start(now); o.stop(now + 0.35);
    } else {
      // message — bip curto
      o.type = 'sine';
      o.frequency.setValueAtTime(880, now);
      o.frequency.exponentialRampToValueAtTime(660, now + 0.08);
      g.gain.setValueAtTime(0.0001, now);
      g.gain.exponentialRampToValueAtTime(0.09, now + 0.01);
      g.gain.exponentialRampToValueAtTime(0.0001, now + 0.15);
      o.start(now); o.stop(now + 0.16);
    }
  } catch (_) {}
}

function escapeHtml(str) {
  return String(str == null ? '' : str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Texto de usuário: remove controles, limita tamanho e bloqueia padrões perigosos. */
function sanitizeUserText(val, maxLen) {
  if (typeof val !== 'string') return '';
  let s = val.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim();
  s = s.slice(0, maxLen || 100);
  // Neutraliza tentativas óbvias de markup/handlers
  s = s.replace(/[<>]/g, '').replace(/javascript:/gi, '').replace(/data:text\/html/gi, '');
  return s;
}

function isSafePhotoUrl(url) {
  if (typeof url !== 'string') return false;
  const s = url.trim();
  if (!s) return false;
  if (/^data:image\/(png|jpe?g|gif|webp);base64,[A-Za-z0-9+/=]+$/i.test(s) && s.length <= 1200000) return true;
  if (/^https:\/\//i.test(s) && s.length <= 4000 && !/[\s<>"']/g.test(s)) return true;
  return false;
}

function showToast(msg, type) {
  type = type || 'info';
  const icons = { success: '✓', error: '✕', info: 'ℹ' };
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  const icon = document.createElement('span');
  icon.textContent = icons[type] || icons.info;
  const text = document.createElement('span');
  text.textContent = String(msg == null ? '' : msg);
  el.appendChild(icon);
  el.appendChild(text);
  const box = document.getElementById('toast-container');
  if (box) box.appendChild(el);
  setTimeout(() => { el.classList.add('fade-out'); setTimeout(() => el.remove(), 300); }, 3200);
}

function generateRoomId() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  return Array.from({ length: 6 }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
}

function isMobile() {
  return /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) || window.innerWidth < 640;
}

function supportsScreenShare() {
  return !!(navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia);
}

function saveName(n) {
  try { localStorage.setItem('sh_username', sanitizeUserText(n, 20)); } catch (_) {}
}
function loadName() {
  try { return sanitizeUserText(localStorage.getItem('sh_username') || '', 20); } catch (_) { return ''; }
}

const TERMS_KEY = 'mc_terms_accepted_v1';
const TERMS_META_KEY = 'mc_terms_meta_v1';

function loadTermsMeta() {
  try {
    const raw = localStorage.getItem(TERMS_META_KEY);
    if (!raw) return null;
    const data = JSON.parse(raw);
    if (!data || typeof data !== 'object') return null;
    return data;
  } catch (_) { return null; }
}

function loadTermsAccepted() {
  try {
    if (localStorage.getItem(TERMS_KEY) === '1') return true;
    const meta = loadTermsMeta();
    return !!(meta && meta.accepted);
  } catch (_) { return false; }
}

/** Salva aceite ligado ao perfil (apelido) + data. */
function saveTermsAccepted(profileName) {
  const name = sanitizeUserText(profileName || loadName() || '', 20);
  const meta = {
    accepted: true,
    name: name || '',
    at: new Date().toISOString(),
    version: 'v1'
  };
  try {
    localStorage.setItem(TERMS_KEY, '1');
    localStorage.setItem(TERMS_META_KEY, JSON.stringify(meta));
  } catch (_) {}
  return meta;
}

function formatTermsDate(iso) {
  if (!iso) return '';
  try {
    return new Date(iso).toLocaleString('pt-BR', {
      day: '2-digit', month: '2-digit', year: 'numeric',
      hour: '2-digit', minute: '2-digit'
    });
  } catch (_) { return ''; }
}

/** Emblema MaxCord — marca de quem aceitou os Termos / Privacidade */
function createTermsBadgeEl(compact) {
  const el = document.createElement('button');
  el.type = 'button';
  el.className = 'mc-terms-badge' + (compact ? ' mc-terms-badge--compact' : '');
  el.setAttribute('aria-label', 'Termos de uso e política de privacidade aceitos');
  const w = compact ? 20 : 28;
  const h = compact ? 24 : 34;
  const gid = 'mcSg' + Math.random().toString(36).slice(2, 9);
  const fid = 'mcSf' + Math.random().toString(36).slice(2, 9);
  el.innerHTML = `
    <svg class="mc-terms-shield" viewBox="0 0 80 96" width="${w}" height="${h}" aria-hidden="true">
      <defs>
        <linearGradient id="${gid}" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stop-color="#fff3c4"/>
          <stop offset="35%" stop-color="#ffd56a"/>
          <stop offset="70%" stop-color="#f0a93a"/>
          <stop offset="100%" stop-color="#d4881a"/>
        </linearGradient>
        <filter id="${fid}" x="-20%" y="-10%" width="140%" height="140%">
          <feDropShadow dx="0" dy="1.5" stdDeviation="1.2" flood-color="#000" flood-opacity="0.28"/>
        </filter>
      </defs>
      <path filter="url(#${fid})" fill="url(#${gid})" stroke="#b87510" stroke-width="2" stroke-linejoin="round"
        d="M40 4c3.5 0 7 1.4 7 3.8V10h12c2.8 0 5 2.2 5 5v28c0 18-10.5 31.5-24 39.5C26.5 74.5 16 61 16 43V15c0-2.8 2.2-5 5-5h12V7.8C33 5.4 36.5 4 40 4z"/>
      <path fill="#6d28d9" stroke="#4c1d95" stroke-width="0.8" stroke-linejoin="round"
        d="M40 22l4.2 3.2 5.1-.5 1.9 4.8 4.6 2.2-1.9 4.9 1.4 5-4.6 2.1-1.9 4.8-5.1-.6L40 51.5l-3.7-3.6-5.1.6-1.9-4.8-4.6-2.1 1.4-5-1.9-4.9 4.6-2.2 1.9-4.8 5.1.5L40 22z"/>
      <circle cx="40" cy="36" r="2.2" fill="#c4b5fd"/>
      <text x="40" y="70" text-anchor="middle" font-size="9.5" font-weight="800" fill="#4c1d95" font-family="system-ui,-apple-system,sans-serif" letter-spacing="0.5">TERMOS</text>
      <text x="40" y="81" text-anchor="middle" font-size="9.5" font-weight="800" fill="#4c1d95" font-family="system-ui,-apple-system,sans-serif" letter-spacing="0.5">ACEITOS</text>
    </svg>`;
  el.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    openTermsBadgePopover(el);
  });
  return el;
}

function openTermsBadgePopover(anchorEl) {
  const pop = document.getElementById('mc-terms-popover');
  if (!pop) return;
  pop.classList.remove('hidden');
  const r = anchorEl.getBoundingClientRect();
  const card = pop.querySelector('.mc-terms-popover-card');
  const pad = 10;
  let top = r.bottom + 8;
  let left = r.left + r.width / 2;
  pop.style.top = '0px';
  pop.style.left = '0px';
  const cw = card.offsetWidth || 260;
  const ch = card.offsetHeight || 120;
  left = Math.min(Math.max(pad + cw / 2, left), window.innerWidth - pad - cw / 2);
  if (top + ch + pad > window.innerHeight) {
    top = Math.max(pad, r.top - ch - 8);
  }
  card.style.position = 'fixed';
  card.style.top = top + 'px';
  card.style.left = left + 'px';
  card.style.transform = 'translateX(-50%)';
}

function closeTermsBadgePopover() {
  const pop = document.getElementById('mc-terms-popover');
  if (pop) pop.classList.add('hidden');
}

function updateProfileTermsBadge() {
  const badge = document.getElementById('profile-terms-badge');
  if (!badge) return;
  if (loadTermsAccepted()) badge.classList.remove('hidden');
  else badge.classList.add('hidden');
}

// Foto em memória (fallback quando localStorage estoura quota)
let _photoMemory = '';

function savePhoto(url) {
  let u = url || '';
  if (u && !isSafePhotoUrl(u)) u = '';
  _photoMemory = u;
  try {
    if (u) localStorage.setItem('sh_photo', u);
    else localStorage.removeItem('sh_photo');
  } catch (err) {
    // Quota cheia: mantém só em memória nesta sessão
    try {
      if (u && u.length < 4000 && /^https:\/\//i.test(u)) {
        localStorage.setItem('sh_photo', u);
      } else {
        // não remove se já tinha URL curta; só avisa se for data grande
        if (u.startsWith('data:') && u.length > 50000) {
          showToast('Foto grande: funciona nesta sessão. Para guardar, use link do Tenor/Giphy.', 'info');
        }
      }
    } catch (_) {}
  }
}
function loadPhoto() {
  try {
    const stored = localStorage.getItem('sh_photo') || '';
    if (stored && isSafePhotoUrl(stored)) return stored;
  } catch (_) {}
  if (_photoMemory && isSafePhotoUrl(_photoMemory)) return _photoMemory;
  return '';
}

// ==================== SOCKET ====================

function setServerStatus(state, text) {
  const pill = document.getElementById('server-status-pill');
  const label = document.getElementById('server-status-text');
  if (pill) {
    pill.classList.remove('online', 'connecting', 'offline');
    pill.classList.add(state);
  }
  if (label) label.textContent = text;
}

function connectSocket() {
  return new Promise(resolve => {
    if (socket && socket.connected) {
      setServerStatus('online', 'Servidor online');
      return resolve(true);
    }

    setServerStatus('connecting', 'Conectando...');
    if (!socket) {
      socket = io(window.SOCKET_URL || location.origin, {
        transports: ['websocket', 'polling'],
        reconnectionAttempts: 12,
        reconnectionDelay: 800,
        reconnectionDelayMax: 4000,
        timeout: 10000
      });
      setupSocketListeners();
      setupChatListeners();
    }

    const onOk = () => {
      myId = socket.id;
      setServerStatus('online', 'Servidor online');
      cleanup();
      resolve(true);
    };
    const onErr = (err) => {
      console.warn('Socket connect_error:', err && err.message);
      setServerStatus('offline', 'Servidor offline');
      cleanup();
      resolve(!!socket.connected);
    };
    const cleanup = () => {
      socket.off('connect', onOk);
      socket.off('connect_error', onErr);
    };
    socket.on('connect', onOk);
    socket.on('connect_error', onErr);
    if (socket.connected) onOk();
    setTimeout(() => { if (!socket.connected) { cleanup(); resolve(false); } }, 10000);
  });
}

// ==================== LISTENERS DO SOCKET ====================

function setupSocketListeners() {
  if (!socket || socketListenersBound) return;
  socketListenersBound = true;

  socket.on('user-joined', (data) => {
    if (!data || !data.id || data.id === myId) return;
    participants.set(data.id, {
      name: data.name, isOwner: data.isOwner,
      isBroadcasting: false, broadcastType: null, hasAudio: false,
      hasMic: false, micMuted: true,
      photoUrl: data.photoUrl || '',
      termsAccepted: !!data.termsAccepted
    });
    updateParticipantCount();
    renderParticipantsList();
    showToast(`${data.name} entrou na sala`, 'info');
    playSound('join');
    connectToPeer(data.id);
    if (isScreenSharing || isCameraOn) {
      socket.emit('stream-started', {
        type: isScreenSharing ? 'screen' : 'camera',
        hasAudio: !!getOutboundAudioTrack()
      });
    }
    if (micStream) {
      socket.emit('mic-update', { hasMic: true, micMuted: !isMicOn });
    }
  });

  socket.on('user-left', (data) => {
    participants.delete(data.id);
    closePeer(data.id);
    removeTilesByPeer(data.id);
    updateParticipantCount();
    renderParticipantsList();
    showToast(`${data.name} saiu da sala`, 'info');
    playSound('leave');
  });

  socket.on('stream-started', (data) => {
    if (!data || !data.id || data.id === myId) return;
    const p = participants.get(data.id);
    if (p) {
      p.isBroadcasting = true;
      p.broadcastType = data.type || 'screen';
      p.hasAudio = !!data.hasAudio;
    }
    renderParticipantsList();
    ensurePeerBroadcastTile(data.id);
  });

  socket.on('stream-stopped', (data) => {
    if (!data || !data.id) return;
    const p = participants.get(data.id);
    if (p) {
      p.isBroadcasting = false;
      p.broadcastType = null;
      p.hasAudio = false;
    }
    removeVideoTile(data.id);
    renderParticipantsList();
    // Se ainda tem mic ativo, restaura o tile de áudio puro
    const entry = peers.get(data.id);
    const audioStream = entry && entry.streams.get('audio');
    if (p && p.hasMic && audioStream && audioStream.getAudioTracks().some(t => t.readyState === 'live')) {
      upsertAudioTile(data.id, audioStream, p.name);
    }
  });

  socket.on('mic-update', (data) => {
    if (!data || !data.id) return;
    const p = participants.get(data.id);
    if (p) { p.hasMic = !!data.hasMic; p.micMuted = !!data.micMuted; }
    renderParticipantsList();
    if (!data.hasMic) removeMicTile(data.id);
  });

  socket.on('room-deleted', (data) => {
    showToast(data.message, 'error');
    setTimeout(() => leaveRoom(false), 1500);
  });

  // Receber foto de perfil de outro participante
  socket.on('photo-share', (data) => {
    const p = participants.get(data.id);
    if (p && data.photoUrl) {
      p.photoUrl = data.photoUrl;
      renderParticipantsList();
    }
  });

  // Atualização da lista de salas em tempo real (enviada pelo servidor)
  socket.on('room-list-update', (data) => {
    if (!currentRoomId) {
      renderRoomsList(data.rooms);
    }
  });

  socket.on('request-peer', ({ fromId }) => {
    if (fromId && fromId !== myId) connectToPeer(fromId);
  });

  socket.on('request-stream', async ({ fromId }) => {
    if (!fromId || fromId === myId) return;
    if (!(isScreenSharing || isCameraOn || getOutboundAudioTrack())) return;
    const pc = connectToPeer(fromId);
    if (!pc) return;
    await syncLocalTracksToPeer(fromId);
    if (pc.iceConnectionState === 'failed' || pc.connectionState === 'failed') {
      try { pc.restartIce(); } catch (_) {}
    }
    negotiatePeer(fromId);
  });

  socket.on('disconnect', (reason) => {
    setServerStatus('offline', 'Reconectando...');
    if (reason === 'io client disconnect') return;
    const warnTimer = setTimeout(() => {
      if (!socket.connected) showToast('Conexão perdida. Reconectando...', 'error');
    }, 3000);
    socket.once('connect', () => clearTimeout(warnTimer));
  });

  socket.on('connect', () => {
    const previousId = myId;
    myId = socket.id;
    setServerStatus('online', 'Servidor online');
    if (currentRoomId && previousId && previousId !== myId) {
      rejoinAfterReconnect(previousId);
    }
  });

  socket.on('offer',         async ({ fromId, sdp })       => handleOffer(fromId, sdp));
  socket.on('answer',        async ({ fromId, sdp })       => handleAnswer(fromId, sdp));
  socket.on('ice-candidate', async ({ fromId, candidate }) => handleIceCandidate(fromId, candidate));
}

// ==================== PEER CONNECTIONS ====================

function getPeerEntry(peerId) {
  if (!peers.has(peerId)) {
    peers.set(peerId, {
      pc: null,
      streams: new Map(),
      videoSender: null,
      audioSender: null,
      makingOffer: false,
      ignoreOffer: false,
      isSettingRemoteAnswerPending: false,
      needsNegotiation: false,
      disconnectTimer: null,
      iceFailTimer: null
    });
  }
  return peers.get(peerId);
}

function pcIsUsable(pc) {
  if (!pc) return false;
  const cs = pc.connectionState;
  return cs !== 'closed' && cs !== 'failed' && pc.signalingState !== 'closed';
}

function findTransceiverByKind(pc, kind) {
  if (!pc || typeof pc.getTransceivers !== 'function') return null;
  const list = pc.getTransceivers();
  for (const t of list) {
    if (t.stopped) continue;
    const sk = t.sender && t.sender.track && t.sender.track.kind;
    const rk = t.receiver && t.receiver.track && t.receiver.track.kind;
    if (sk === kind || rk === kind) return t;
  }
  return null;
}

function findSenderByKind(pc, entry, kind) {
  if (!pc) return null;
  const cached = kind === 'video' ? entry.videoSender : entry.audioSender;
  if (cached && pc.getSenders().includes(cached)) return cached;
  const byTrack = pc.getSenders().find(s => s.track && s.track.kind === kind);
  if (byTrack) return byTrack;
  const t = findTransceiverByKind(pc, kind);
  return t ? t.sender : null;
}

function connectToPeer(peerId) {
  if (!peerId || peerId === myId) return null;
  const entry = getPeerEntry(peerId);
  if (pcIsUsable(entry.pc)) {
    syncLocalTracksToPeer(peerId);
    return entry.pc;
  }
  return createPeerConnection(peerId);
}

function createPeerConnection(peerId) {
  const entry = getPeerEntry(peerId);
  if (entry.disconnectTimer) { clearTimeout(entry.disconnectTimer); entry.disconnectTimer = null; }
  if (entry.iceFailTimer) { clearTimeout(entry.iceFailTimer); entry.iceFailTimer = null; }
  if (entry.pc) { try { entry.pc.close(); } catch (_) {} }

  const pc = new RTCPeerConnection(iceConfig);
  entry.pc = pc;
  entry.videoSender = null;
  entry.audioSender = null;
  entry.makingOffer = false;
  entry.ignoreOffer = false;
  entry.isSettingRemoteAnswerPending = false;
  entry.needsNegotiation = false;

  pc.onicecandidate = (e) => {
    if (e.candidate && socket) {
      socket.emit('ice-candidate', { targetId: peerId, candidate: e.candidate });
    }
  };

  pc.onsignalingstatechange = () => {
    if (pc.signalingState === 'stable' && entry.needsNegotiation) {
      entry.needsNegotiation = false;
      setTimeout(() => {
        if (peers.get(peerId) === entry && entry.pc === pc) {
          negotiatePeer(peerId);
        }
      }, 30);
    }
  };

  pc.oniceconnectionstatechange = () => {
    const ics = pc.iceConnectionState;
    if (ics === 'connected' || ics === 'completed') {
      if (entry.disconnectTimer) { clearTimeout(entry.disconnectTimer); entry.disconnectTimer = null; }
      if (entry.iceFailTimer) { clearTimeout(entry.iceFailTimer); entry.iceFailTimer = null; }
      return;
    }
    if (ics === 'disconnected') {
      if (!entry.disconnectTimer) {
        entry.disconnectTimer = setTimeout(() => {
          entry.disconnectTimer = null;
          if (peers.get(peerId) === entry && entry.pc === pc &&
              (pc.iceConnectionState === 'disconnected' || pc.iceConnectionState === 'failed')) {
            try { pc.restartIce(); } catch (_) {}
            negotiatePeer(peerId);
          }
        }, 3000);
      }
    } else if (ics === 'failed') {
      try { pc.restartIce(); } catch (_) {}
      negotiatePeer(peerId);
    }
  };

  pc.onconnectionstatechange = () => {
    const state = pc.connectionState;
    if (state === 'connected') {
      if (entry.iceFailTimer) { clearTimeout(entry.iceFailTimer); entry.iceFailTimer = null; }
      const vs = findSenderByKind(pc, entry, 'video');
      if (vs && vs.track) optimizeVideoSender(vs);
      // Garante que tracks locais estejam sincronizadas após estabilizar
      setTimeout(() => {
        if (peers.get(peerId) === entry && entry.pc === pc) {
          syncLocalTracksToPeer(peerId);
        }
      }, 150);
    } else if (state === 'failed') {
      try { pc.restartIce(); } catch (_) {}
      if (!entry.iceFailTimer) {
        entry.iceFailTimer = setTimeout(() => {
          entry.iceFailTimer = null;
          if (peers.get(peerId) === entry && entry.pc === pc && pc.connectionState === 'failed') {
            createPeerConnection(peerId);
            const p = participants.get(peerId);
            if (p && p.isBroadcasting && socket) {
              socket.emit('request-stream', { targetId: peerId });
            }
          }
        }, 2000);
      }
    }
  };

  pc.onnegotiationneeded = () => {
    negotiatePeer(peerId);
  };

  pc.ontrack = (e) => handleRemoteTrack(peerId, e);

  syncLocalTracksToPeer(peerId);
  return pc;
}

async function negotiatePeer(peerId) {
  const entry = peers.get(peerId);
  if (!entry || !pcIsUsable(entry.pc)) return;
  const pc = entry.pc;

  if (entry.makingOffer || pc.signalingState !== 'stable') {
    entry.needsNegotiation = true;
    return;
  }

  try {
    entry.makingOffer = true;
    entry.needsNegotiation = false;
    const offer = await pc.createOffer();
    if (pc.signalingState !== 'stable') {
      entry.needsNegotiation = true;
      return;
    }
    await pc.setLocalDescription(offer);
    if (socket && pc.localDescription) {
      socket.emit('offer', { targetId: peerId, sdp: pc.localDescription });
    }
  } catch (err) {
    if (!String(err && err.message).includes('InvalidStateError')) {
      console.error('negotiatePeer:', err);
    }
  } finally {
    entry.makingOffer = false;
  }
}

async function syncLocalTracksToPeer(peerId, opts) {
  const entry = peers.get(peerId);
  if (!entry || !pcIsUsable(entry.pc)) return;
  const pc = entry.pc;
  const insideAnswer = !!(opts && opts.insideAnswer);

  const videoTrack = getCurrentVideoTrack();
  const audioTrack = getOutboundAudioTrack();

  // Vídeo
  let vs = findSenderByKind(pc, entry, 'video');
  if (videoTrack) {
    if (vs) {
      entry.videoSender = vs;
      const t = findTransceiverByKind(pc, 'video');
      if (t && (t.direction === 'recvonly' || t.direction === 'inactive')) {
        try { t.direction = 'sendrecv'; } catch (_) {}
      }
      if (vs.track !== videoTrack) {
        try {
          await vs.replaceTrack(videoTrack);
          await optimizeVideoSender(vs);
        } catch (err) {
          console.error('replaceVideoTrack:', err);
        }
      } else {
        optimizeVideoSender(vs);
      }
    } else if (!insideAnswer) {
      try {
        const s = pc.addTrack(videoTrack, new MediaStream([videoTrack]));
        entry.videoSender = s;
        optimizeVideoSender(s);
      } catch (err) {
        console.error('addVideoTrack:', err);
      }
    } else {
      // Adicionaremos e renegociaremos assim que a resposta terminar
      entry.needsNegotiation = true;
    }
  } else if (vs && vs.track) {
    try { await vs.replaceTrack(null); } catch (_) {}
  }

  // Áudio
  let as = findSenderByKind(pc, entry, 'audio');
  if (audioTrack) {
    if (as) {
      entry.audioSender = as;
      const t = findTransceiverByKind(pc, 'audio');
      if (t && (t.direction === 'recvonly' || t.direction === 'inactive')) {
        try { t.direction = 'sendrecv'; } catch (_) {}
      }
      if (as.track !== audioTrack) {
        try { await as.replaceTrack(audioTrack); } catch (err) { console.error('replaceAudioTrack:', err); }
      }
    } else if (!insideAnswer) {
      try {
        const s = pc.addTrack(audioTrack, new MediaStream([audioTrack]));
        entry.audioSender = s;
      } catch (err) {
        console.error('addAudioTrack:', err);
      }
    } else {
      entry.needsNegotiation = true;
    }
  } else if (as && as.track) {
    try { await as.replaceTrack(null); } catch (_) {}
  }
}

function addLocalTracksToPeer(pc) {
  for (const [pid, entry] of peers) {
    if (entry.pc === pc) { syncLocalTracksToPeer(pid); break; }
  }
}

function replaceVideoTrackInPeer(pc, newTrack) {
  for (const [pid, entry] of peers) {
    if (entry.pc === pc) {
      const vs = findSenderByKind(pc, entry, 'video');
      if (vs) {
        entry.videoSender = vs;
        const t = findTransceiverByKind(pc, 'video');
        if (t && (t.direction === 'recvonly' || t.direction === 'inactive')) {
          try { t.direction = 'sendrecv'; } catch (_) {}
        }
        vs.replaceTrack(newTrack).then(() => optimizeVideoSender(vs)).catch(err => console.error('replaceVideoTrack:', err));
      } else {
        try {
          const added = pc.addTrack(newTrack, new MediaStream([newTrack]));
          entry.videoSender = added;
          optimizeVideoSender(added);
        } catch (err) { console.error('addVideoTrack:', err); }
      }
      return;
    }
  }
}

function replaceAudioTrackInPeer(pc, newTrack) {
  for (const [pid, entry] of peers) {
    if (entry.pc === pc) {
      const as = findSenderByKind(pc, entry, 'audio');
      if (as) {
        entry.audioSender = as;
        const t = findTransceiverByKind(pc, 'audio');
        if (t && (t.direction === 'recvonly' || t.direction === 'inactive')) {
          try { t.direction = 'sendrecv'; } catch (_) {}
        }
        as.replaceTrack(newTrack).catch(err => console.error('replaceAudioTrack:', err));
      } else {
        try {
          const added = pc.addTrack(newTrack, new MediaStream([newTrack]));
          entry.audioSender = added;
        } catch (err) { console.error('addAudioTrack:', err); }
      }
      return;
    }
  }
}

async function optimizeVideoSender(sender) {
  const q = (typeof QUALITY_PRESETS !== 'undefined' && QUALITY_PRESETS[streamQuality])
    ? QUALITY_PRESETS[streamQuality]
    : QUALITY_PRESETS.high;
  return optimizeVideoSenderWithPreset(sender, q);
}

async function handleOffer(fromId, sdp) {
  if (!fromId || fromId === myId || !sdp) return;
  const pc = connectToPeer(fromId);
  if (!pc) return;
  const entry = getPeerEntry(fromId);
  const polite = !shouldOffer(fromId);

  try {
    const readyForOffer = !entry.makingOffer &&
      (pc.signalingState === 'stable' || entry.isSettingRemoteAnswerPending);
    const offerCollision = !readyForOffer;
    entry.ignoreOffer = !polite && offerCollision;
    if (entry.ignoreOffer) return;

    if (offerCollision && pc.signalingState === 'have-local-offer') {
      try { await pc.setLocalDescription({ type: 'rollback' }); } catch (_) {}
    }

    await pc.setRemoteDescription(new RTCSessionDescription(sdp));
    await flushIce(fromId, pc);
    await syncLocalTracksToPeer(fromId, { insideAnswer: true });
    await pc.setLocalDescription(await pc.createAnswer());
    if (socket && pc.localDescription) {
      socket.emit('answer', { targetId: fromId, sdp: pc.localDescription });
    }
    if (entry.needsNegotiation && pc.signalingState === 'stable') {
      entry.needsNegotiation = false;
      setTimeout(() => negotiatePeer(fromId), 40);
    }
  } catch (err) {
    console.error('handleOffer:', err);
  }
}

async function handleAnswer(fromId, sdp) {
  const entry = peers.get(fromId);
  if (!entry || !entry.pc || !sdp) return;
  if (entry.pc.signalingState !== 'have-local-offer') return;
  try {
    entry.isSettingRemoteAnswerPending = true;
    await entry.pc.setRemoteDescription(new RTCSessionDescription(sdp));
    await flushIce(fromId, entry.pc);
    const vs = findSenderByKind(entry.pc, entry, 'video');
    if (vs && vs.track) optimizeVideoSender(vs);
  } catch (err) {
    console.error('handleAnswer:', err);
  } finally {
    entry.isSettingRemoteAnswerPending = false;
  }
}

async function handleIceCandidate(fromId, candidate) {
  const entry = peers.get(fromId);
  if (entry && entry.pc && entry.pc.remoteDescription) {
    try { await entry.pc.addIceCandidate(new RTCIceCandidate(candidate)); } catch (_) {}
  } else {
    if (!pendingIce.has(fromId)) pendingIce.set(fromId, []);
    pendingIce.get(fromId).push(candidate);
  }
}

async function flushIce(peerId, pc) {
  const list = pendingIce.get(peerId);
  if (!list) return;
  pendingIce.delete(peerId);
  for (const c of list) {
    try { await pc.addIceCandidate(new RTCIceCandidate(c)); } catch (_) {}
  }
}

function closePeer(peerId) {
  const entry = peers.get(peerId);
  if (entry) {
    if (entry.disconnectTimer) clearTimeout(entry.disconnectTimer);
    if (entry.iceFailTimer) clearTimeout(entry.iceFailTimer);
    if (entry.pc) { try { entry.pc.close(); } catch (_) {} }
  }
  peers.delete(peerId);
  pendingIce.delete(peerId);
  removeRemoteAudioElement(peerId);
  peerVolumes.delete(peerId);
}

// ==================== TRACKS REMOTOS ====================

function getLiveVideoTrackFromPeer(peerId) {
  const entry = peers.get(peerId);
  if (!entry) return null;
  if (entry.pc && typeof entry.pc.getReceivers === 'function') {
    for (const r of entry.pc.getReceivers()) {
      if (r.track && r.track.kind === 'video' && r.track.readyState === 'live') {
        return r.track;
      }
    }
  }
  const vs = entry.streams.get('video');
  if (vs) {
    const t = vs.getVideoTracks().find(tr => tr.readyState === 'live');
    if (t) return t;
  }
  return null;
}

function ensurePeerBroadcastTile(peerId) {
  if (!peerId || peerId === myId) return;
  const p = participants.get(peerId);
  if (!p || !p.isBroadcasting) return;

  const liveVideoTrack = getLiveVideoTrackFromPeer(peerId);
  if (liveVideoTrack) {
    const entry = getPeerEntry(peerId);
    const vStream = new MediaStream([liveVideoTrack]);
    entry.streams.set('video', vStream);
    upsertVideoTile(peerId, vStream);
  } else {
    // Cria tile em estado "Conectando..." e solicita reenvio se demorar
    upsertVideoTile(peerId, null);
    setTimeout(() => {
      const pNow = participants.get(peerId);
      if (!pNow || !pNow.isBroadcasting) return;
      const tile = document.getElementById(`${peerId}-video`);
      const v = tile && tile.querySelector('video');
      if (!v || v.videoWidth === 0) {
        if (socket) socket.emit('request-stream', { targetId: peerId });
      }
    }, 1500);
  }
}

function handleRemoteTrack(peerId, event) {
  if (!event || !event.track) return;
  if (peerId === myId) return;

  const entry = getPeerEntry(peerId);
  const track = event.track;

  if (track.kind === 'video') {
    const vStream = new MediaStream([track]);
    entry.streams.set('video', vStream);

    track.addEventListener('unmute', () => {
      const p = participants.get(peerId);
      if (!p || p.isBroadcasting !== false) {
        const cur = new MediaStream([track]);
        entry.streams.set('video', cur);
        upsertVideoTile(peerId, cur);
      }
    });
    track.addEventListener('ended', () => {
      const stillLive = getLiveVideoTrackFromPeer(peerId);
      if (!stillLive) {
        removeVideoTile(peerId);
        const p = participants.get(peerId);
        const aStream = entry.streams.get('audio');
        if (p && p.hasMic && aStream && aStream.getAudioTracks().some(t => t.readyState === 'live')) {
          upsertAudioTile(peerId, aStream, p.name);
        }
      }
    });

    upsertVideoTile(peerId, vStream);
  } else if (track.kind === 'audio') {
    const aStream = new MediaStream([track]);
    entry.streams.set('audio', aStream);

    track.addEventListener('unmute', () => {
      ensureRemoteAudioElement(peerId, aStream);
    });
    track.addEventListener('ended', () => {
      const anyLive = entry.pc && entry.pc.getReceivers().some(r => r.track && r.track.kind === 'audio' && r.track.readyState === 'live');
      if (!anyLive) removeMicTile(peerId);
    });

    ensureRemoteAudioElement(peerId, aStream);

    const p = participants.get(peerId);
    const hasVideoTile = !!document.getElementById(`${peerId}-video`);
    if (!hasVideoTile && !(p && p.isBroadcasting)) {
      upsertAudioTile(peerId, aStream, p ? p.name : 'Remoto');
    }
  }
}

function showAudioUnlockBanner() {
  const b = document.getElementById('audio-unlock-banner');
  if (b && !isAudioMuted) b.classList.remove('hidden');
}

function hideAudioUnlockBanner() {
  const b = document.getElementById('audio-unlock-banner');
  if (b) b.classList.add('hidden');
}

function unlockAllRemoteAudio() {
  const ctx = getAudioCtx();
  if (ctx && ctx.state === 'suspended') ctx.resume().catch(() => {});
  let anyBlocked = false;
  const promises = [];
  document.querySelectorAll('audio[id^="remote-audio-"]').forEach(audio => {
    const pid = audio.id.replace('remote-audio-', '');
    const vol = getPeerVolume(pid);
    const muted = isAudioMuted || vol <= 0;
    audio.volume = isAudioMuted ? 0 : vol;
    audio.muted = muted;
    if (!muted) {
      const p = audio.play();
      if (p && p.catch) {
        promises.push(p.catch(() => { anyBlocked = true; }));
      }
    }
  });
  Promise.all(promises).then(() => {
    if (!anyBlocked) hideAudioUnlockBanner();
  });
}

/** Áudio remoto dedicado (único reprodutor por peer — evita som duplo e bloqueio de vídeo). */
function ensureRemoteAudioElement(peerId, stream) {
  if (!peerId || peerId === myId || !stream) return;
  let audio = document.getElementById(`remote-audio-${peerId}`);
  if (!audio) {
    audio = document.createElement('audio');
    audio.id = `remote-audio-${peerId}`;
    audio.autoplay = true;
    audio.playsInline = true;
    audio.setAttribute('playsinline', '');
    audio.style.display = 'none';
    document.body.appendChild(audio);
  }
  const audioTracks = stream.getAudioTracks().filter(t => t.readyState === 'live');
  const targetStream = audioTracks.length ? new MediaStream(audioTracks) : stream;
  const curTrack = audio.srcObject && audio.srcObject.getAudioTracks && audio.srcObject.getAudioTracks()[0];
  const nextTrack = targetStream.getAudioTracks()[0];
  if (!curTrack || curTrack !== nextTrack) {
    audio.srcObject = targetStream;
  }
  applyPeerVolume(peerId);
  if (!isAudioMuted && !isPeerMuted(peerId)) {
    const p = audio.play();
    if (p && p.then) {
      p.then(() => hideAudioUnlockBanner()).catch(() => {
        showAudioUnlockBanner();
      });
    }
  }
}

function removeRemoteAudioElement(peerId) {
  const audio = document.getElementById(`remote-audio-${peerId}`);
  if (audio) {
    try { audio.srcObject = null; } catch (_) {}
    audio.remove();
  }
}

function isPeerMuted(peerId) {
  const v = peerVolumes.get(peerId);
  return v !== undefined && v <= 0;
}

function getPeerVolume(peerId) {
  const v = peerVolumes.get(peerId);
  return v === undefined ? 1 : v;
}

function setPeerVolume(peerId, vol) {
  vol = Math.max(0, Math.min(1, Number(vol) || 0));
  peerVolumes.set(peerId, vol);
  applyPeerVolume(peerId);
}

function applyPeerVolume(peerId) {
  const vol = getPeerVolume(peerId);
  const mutedGlobally = isAudioMuted;
  const effectiveMuted = mutedGlobally || vol <= 0;
  const effectiveVol = mutedGlobally ? 0 : vol;

  // Vídeo sempre fica mudo para nunca ser bloqueado por autoplay; áudio vem do remote-audio
  const videoTile = document.getElementById(`${peerId}-video`);
  if (videoTile) {
    const video = videoTile.querySelector('video');
    if (video) video.muted = true;
  }

  const remoteAudio = document.getElementById(`remote-audio-${peerId}`);
  if (remoteAudio) {
    remoteAudio.volume = effectiveVol;
    remoteAudio.muted = effectiveMuted;
    if (!effectiveMuted) {
      const p = remoteAudio.play();
      if (p && p.catch) p.catch(() => showAudioUnlockBanner());
    }
  }
  updateVolumeIndicator(peerId, vol);
}

function updateVolumeIndicator(peerId, vol) {
  const tile = document.getElementById(`${peerId}-video`) || document.getElementById(`${peerId}-mic`);
  if (!tile) return;
  let badge = tile.querySelector('.tile-vol-badge');
  if (vol >= 0.99) {
    if (badge) badge.remove();
    return;
  }
  if (!badge) {
    badge = document.createElement('div');
    badge.className = 'tile-vol-badge';
    tile.appendChild(badge);
  }
  badge.textContent = vol <= 0 ? '🔇' : `🔊 ${Math.round(vol * 100)}%`;
}

// ==================== TILES ====================

function revealVideoEl(video) {
  if (!video) return;
  if (video.videoWidth === 0 && video.readyState < 2) return;
  video.style.opacity = '1';
  video.style.transition = 'opacity 0.25s ease';
  const tile = video.closest('.stream-tile');
  const loader = tile && tile.querySelector('.tile-loader');
  if (loader) loader.style.display = 'none';
}

function showTileLoader(tile, msg) {
  if (!tile) return;
  const loader = tile.querySelector('.tile-loader');
  const video = tile.querySelector('video');
  if (video) video.style.opacity = '0';
  if (loader) {
    loader.style.display = 'flex';
    const txt = loader.querySelector('.tile-loader-text');
    if (txt && msg) txt.textContent = msg;
  }
}

function bindVideoPlayback(video, stream, peerId) {
  video.autoplay = true;
  video.playsInline = true;
  video.muted = true; // Vídeo sempre mudo; áudio dedicado toca em remote-audio-${peerId}
  video.setAttribute('playsinline', '');
  video.setAttribute('webkit-playsinline', '');

  if (video._frameWaitTimer) { clearTimeout(video._frameWaitTimer); video._frameWaitTimer = null; }

  const tile = video.closest('.stream-tile');
  if (!stream) {
    video.srcObject = null;
    showTileLoader(tile, 'Conectando transmissão...');
    return;
  }

  video.srcObject = stream;

  const tryReveal = () => {
    if (video.videoWidth > 0 || video.readyState >= 2) {
      revealVideoEl(video);
      if (video._frameWaitTimer) { clearTimeout(video._frameWaitTimer); video._frameWaitTimer = null; }
    }
  };

  video.addEventListener('loadeddata', tryReveal);
  video.addEventListener('playing',    tryReveal);
  video.addEventListener('canplay',    tryReveal);
  video.addEventListener('resize',     tryReveal);

  video.play().then(tryReveal).catch(() => {});

  // Se após 4s ainda não chegaram frames (videoWidth === 0), solicita reenvio em vez de mostrar tela preta
  if (peerId !== myId) {
    video._frameWaitTimer = setTimeout(() => {
      if (!document.body.contains(video)) return;
      if (video.videoWidth === 0) {
        showTileLoader(tile, 'Aguardando vídeo...');
        if (socket) socket.emit('request-stream', { targetId: peerId });
      }
    }, 4000);
  }
}

function createTileActionsBar(tile, peerId, isSelf) {
  const bar = document.createElement('div');
  bar.className = 'tile-actions';

  // Toggle Ajustar (contain) vs Preencher (cover) — padrão contain (sem zoom)
  const fitBtn = document.createElement('button');
  fitBtn.type = 'button';
  fitBtn.className = 'tile-act-btn';
  fitBtn.title = 'Alternar ajuste/preenchimento (zoom)';
  fitBtn.textContent = '⛶';
  fitBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const isCover = tile.classList.toggle('fit-cover');
    fitBtn.title = isCover ? 'Ajustar sem cortar' : 'Preencher quadro';
    fitBtn.classList.toggle('active', isCover);
  });
  bar.appendChild(fitBtn);

  if (!isSelf) {
    const volBtn = document.createElement('button');
    volBtn.type = 'button';
    volBtn.className = 'tile-act-btn';
    volBtn.title = 'Volume desta transmissão';
    volBtn.textContent = '🔊';
    volBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const r = volBtn.getBoundingClientRect();
      showTileVolumeMenu(r.left, r.bottom + 6, peerId);
    });
    bar.appendChild(volBtn);
  }

  if (document.pictureInPictureEnabled) {
    const pipBtn = document.createElement('button');
    pipBtn.type = 'button';
    pipBtn.className = 'tile-act-btn';
    pipBtn.title = 'Janela flutuante (PiP)';
    pipBtn.textContent = '⧉';
    pipBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const v = tile.querySelector('video');
      if (!v) return;
      try {
        if (document.pictureInPictureElement === v) await document.exitPictureInPicture();
        else await v.requestPictureInPicture();
      } catch (_) {}
    });
    bar.appendChild(pipBtn);
  }

  const fsBtn = document.createElement('button');
  fsBtn.type = 'button';
  fsBtn.className = 'tile-act-btn';
  fsBtn.title = 'Tela cheia';
  fsBtn.textContent = '⤢';
  fsBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    makeTileFullscreen(tile);
  });
  bar.appendChild(fsBtn);

  return bar;
}

function upsertVideoTile(peerId, stream) {
  // Remove tile de mic se existir para não duplicar o mesmo usuário
  if (peerId !== myId) removeMicTile(peerId);

  const tileId = `${peerId}-video`;
  let tile = document.getElementById(tileId);

  if (!tile) {
    tile = document.createElement('div');
    tile.id = tileId;
    tile.className = 'stream-tile type-screen';
    tile.dataset.peerId = peerId;
    tile.addEventListener('click', () => makeTileFullscreen(tile));
    attachTileVolumeControls(tile, peerId);

    const loader = document.createElement('div');
    loader.className = 'tile-loader';
    loader.innerHTML = `
      <div class="tile-loader-spinner"></div>
      <span class="tile-loader-text">Conectando...</span>`;
    tile.appendChild(loader);

    const video = document.createElement('video');
    video.style.opacity = '0';
    tile.appendChild(video);

    tile.appendChild(createTileActionsBar(tile, peerId, peerId === myId));

    const label = document.createElement('div');
    label.className = 'stream-tile-label';
    tile.appendChild(label);

    document.getElementById('streams-grid').appendChild(tile);
    tiles.set(tileId, tile);
    hideNoStream();
    updateGridClass();
    bindVideoPlayback(video, stream, peerId);
  } else if (stream) {
    const video = tile.querySelector('video');
    const curTrack = video && video.srcObject && video.srcObject.getVideoTracks && video.srcObject.getVideoTracks()[0];
    const nextTrack = stream.getVideoTracks && stream.getVideoTracks()[0];
    if (video && (!video.srcObject || curTrack !== nextTrack)) {
      bindVideoPlayback(video, stream, peerId);
    } else if (video) {
      video.play().catch(() => {});
      if (video.videoWidth > 0) revealVideoEl(video);
    }
  }

  const p = participants.get(peerId);
  const name = peerId === myId ? myName + ' (você)' : (p ? p.name : 'Remoto');
  const type = (p && p.broadcastType) || 'screen';
  tile.classList.toggle('type-camera', type === 'camera');
  tile.classList.toggle('type-screen', type !== 'camera');
  updateTileLabel(tile, name, type);
  applyPeerVolume(peerId);
}

function upsertAudioTile(peerId, stream, name) {
  // Não cria tile de mic separado se já existe tile de vídeo
  if (document.getElementById(`${peerId}-video`)) {
    ensureRemoteAudioElement(peerId, stream);
    return;
  }

  const tileId = `${peerId}-mic`;
  if (document.getElementById(tileId)) {
    ensureRemoteAudioElement(peerId, stream);
    applyPeerVolume(peerId);
    return;
  }

  const col = nameColor(name);
  const tile = document.createElement('div');
  tile.id = tileId;
  tile.className = 'stream-tile audio-only';
  tile.dataset.peerId = peerId;
  const micAv = document.createElement('div');
  micAv.className = 'mic-avatar';
  micAv.style.background = `linear-gradient(135deg,${col},${col}88)`;
  micAv.textContent = '🎙️';
  const micName = document.createElement('div');
  micName.className = 'mic-name';
  micName.textContent = String(name || 'Remoto');
  tile.appendChild(micAv);
  tile.appendChild(micName);
  attachTileVolumeControls(tile, peerId);

  ensureRemoteAudioElement(peerId, stream);

  document.getElementById('streams-grid').appendChild(tile);
  tiles.set(tileId, tile);
  updateGridClass();
  hideNoStream();
  applyPeerVolume(peerId);
}

function updateTileLabel(tile, name, type) {
  const label = tile.querySelector('.stream-tile-label');
  if (!label) return;
  const col = nameColor(name);
  const icon = type === 'camera' ? '📹' : '🖥️';
  while (label.firstChild) label.removeChild(label.firstChild);
  const av = document.createElement('div');
  av.className = 'tile-avatar';
  av.style.background = `linear-gradient(135deg,${col},${col}88)`;
  av.textContent = nameInitial(name);
  const nm = document.createElement('span');
  nm.className = 'tile-name';
  nm.textContent = String(name || '');
  const badge = document.createElement('span');
  badge.className = 'tile-type-badge';
  badge.textContent = icon;
  label.appendChild(av);
  label.appendChild(nm);
  label.appendChild(badge);
}

function removeVideoTile(peerId) {
  const tile = document.getElementById(`${peerId}-video`);
  if (tile) { const v = tile.querySelector('video'); if (v) v.srcObject = null; tile.remove(); tiles.delete(`${peerId}-video`); }
  // Não remove o áudio remoto aqui — pode ainda haver mic; stream-stopped remove vídeo
  updateGridClass(); checkNoStream();
}

function removeMicTile(peerId) {
  const tile = document.getElementById(`${peerId}-mic`);
  if (tile) { const a = tile.querySelector('audio'); if (a) a.srcObject = null; tile.remove(); tiles.delete(`${peerId}-mic`); }
  updateGridClass(); checkNoStream();
}

function removeTilesByPeer(peerId) {
  removeVideoTile(peerId);
  removeMicTile(peerId);
  removeRemoteAudioElement(peerId);
  peerVolumes.delete(peerId);
}

function updateGridClass() {
  const grid = document.getElementById('streams-grid');
  const count = grid.querySelectorAll('.stream-tile').length;
  grid.className = 'streams-grid';
  if (count > 0) grid.classList.add(count <= 9 ? `count-${count}` : 'count-many');
}

function hideNoStream() { const el = document.getElementById('no-stream'); if (el) el.style.display = 'none'; }

function checkNoStream() {
  const grid = document.getElementById('streams-grid');
  const el = document.getElementById('no-stream');
  if (el) el.style.display = grid.querySelectorAll('.stream-tile').length ? 'none' : '';
}

function makeTileFullscreen(tile) {
  const isFs = document.fullscreenElement || document.webkitFullscreenElement;
  if (!isFs) {
    const video = tile.querySelector('video');
    if (video && video.webkitEnterFullscreen) { video.webkitEnterFullscreen(); return; }
    const req = tile.requestFullscreen || tile.webkitRequestFullscreen;
    if (req) req.call(tile).catch(() => {});
  } else {
    (document.exitFullscreen || document.webkitExitFullscreen || (() => {})).call(document);
  }
}

// ==================== CANVAS COMPOSITOR ====================

function ensureCompositeElements() {
  if (compositeCanvas) return;
  compositeCanvas = document.createElement('canvas');
  compositeCtx = compositeCanvas.getContext('2d');
  compScreenEl = Object.assign(document.createElement('video'), { autoplay: true, muted: true, playsInline: true });
  compCameraEl = Object.assign(document.createElement('video'), { autoplay: true, muted: true, playsInline: true });
}

function startComposite() {
  if (compositeStream) return compositeStream;
  if (!screenStream || !cameraStream) return null;
  ensureCompositeElements();
  if (!compositeCanvas.captureStream) return null;

  const q = QUALITY_PRESETS[streamQuality] || QUALITY_PRESETS.high;
  const settings = screenStream.getVideoTracks()[0].getSettings();
  const srcW = settings.width || 1280;
  const srcH = settings.height || 720;
  const ratio = srcW / Math.max(1, srcH);
  const targetH = Math.min(srcH, q.height);
  const targetW = Math.round(targetH * ratio);
  compositeCanvas.width = Math.max(320, targetW);
  compositeCanvas.height = Math.max(240, targetH);

  compScreenEl.srcObject = new MediaStream(screenStream.getVideoTracks());
  compCameraEl.srcObject = new MediaStream(cameraStream.getVideoTracks());
  compScreenEl.muted = true;
  compCameraEl.muted = true;
  compScreenEl.play().catch(() => {});
  compCameraEl.play().catch(() => {});

  compositeStream = compositeCanvas.captureStream(q.frameRate || 24);

  const kick = () => {
    if (!compRAF && !compTimer) {
      drawCompositeFrame();
      startCompositeLoop();
    }
  };
  if (compScreenEl.videoWidth > 0) kick();
  else {
    compScreenEl.addEventListener('loadeddata', kick, { once: true });
    compScreenEl.addEventListener('playing', kick, { once: true });
  }

  return compositeStream;
}

function drawCompositeFrame() {
  if (!compositeCtx || !isScreenSharing || !isCameraOn) return;
  const w = compositeCanvas.width, h = compositeCanvas.height;

  if (compScreenEl && compScreenEl.videoWidth > 0) {
    compositeCtx.drawImage(compScreenEl, 0, 0, w, h);
  }

  if (compCameraEl && compCameraEl.videoWidth > 0) {
    const camW = Math.round(w * 0.22);
    const camH = Math.round(camW * compCameraEl.videoHeight / compCameraEl.videoWidth);
    const margin = Math.round(w * 0.014);
    const cx = w - camW - margin, cy = h - camH - margin, r = 10;

    compositeCtx.save();
    rrPath(compositeCtx, cx, cy, camW, camH, r);
    compositeCtx.clip();
    compositeCtx.drawImage(compCameraEl, cx, cy, camW, camH);
    compositeCtx.restore();
    compositeCtx.save();
    compositeCtx.strokeStyle = 'rgba(255,255,255,0.22)';
    compositeCtx.lineWidth = 2;
    rrPath(compositeCtx, cx, cy, camW, camH, r);
    compositeCtx.stroke();
    compositeCtx.restore();
  }
}

function startCompositeLoop() {
  if (compRAF) { cancelAnimationFrame(compRAF); compRAF = null; }
  if (compTimer) { clearInterval(compTimer); compTimer = null; }
  if (!isScreenSharing || !isCameraOn) return;

  const q = QUALITY_PRESETS[streamQuality] || QUALITY_PRESETS.high;
  const intervalMs = Math.max(16, Math.round(1000 / (q.frameRate || 24)));

  // Híbrido: RAF quando aba visível; setInterval mantém stream viva em segundo plano (sem congelar/ficar preta)
  const tickRAF = () => {
    if (!isScreenSharing || !isCameraOn) { compRAF = null; return; }
    if (!document.hidden) drawCompositeFrame();
    compRAF = requestAnimationFrame(tickRAF);
  };
  compRAF = requestAnimationFrame(tickRAF);
  compTimer = setInterval(() => {
    if (!isScreenSharing || !isCameraOn) {
      clearInterval(compTimer);
      compTimer = null;
      return;
    }
    if (document.hidden) drawCompositeFrame();
  }, intervalMs);
}

function rrPath(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y); ctx.lineTo(x + w - r, y); ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r); ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h); ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r); ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

function stopComposite() {
  if (compRAF) { cancelAnimationFrame(compRAF); compRAF = null; }
  if (compTimer) { clearInterval(compTimer); compTimer = null; }
  if (compositeStream) { compositeStream.getTracks().forEach(t => t.stop()); compositeStream = null; }
  if (compScreenEl) compScreenEl.srcObject = null;
  if (compCameraEl) compCameraEl.srcObject = null;
}

function getCurrentVideoTrack() {
  if (isScreenSharing && isCameraOn && screenStream && cameraStream) {
    if (compositeStream) return compositeStream.getVideoTracks()[0];
    const cs = startComposite();
    if (cs) return cs.getVideoTracks()[0];
  }
  if (isScreenSharing && screenStream) return screenStream.getVideoTracks()[0];
  if (isCameraOn && cameraStream) return cameraStream.getVideoTracks()[0];
  return null;
}

function getMicAudioTrack() {
  return micStream && micStream.getAudioTracks().length ? micStream.getAudioTracks()[0] : null;
}

/** Áudio que deve ir para TODOS os peers (inclui som do sistema na tela). */
function getOutboundAudioTrack() {
  if (outboundAudioTrack && outboundAudioTrack.readyState === 'live') {
    return outboundAudioTrack;
  }
  if (isScreenSharing && screenStream) {
    const sa = screenStream.getAudioTracks().find(t => t.readyState === 'live');
    if (sa) return sa;
  }
  return getMicAudioTrack();
}

function setOutboundAudioTrack(track, keepStream) {
  outboundAudioTrack = track || null;
  if (keepStream) outboundAudioStream = keepStream;
  else if (!track) outboundAudioStream = null;
}

function pushOutboundAudioToAllPeers() {
  const track = getOutboundAudioTrack();
  if (!track) return;
  for (const [, entry] of peers) {
    if (entry.pc) replaceAudioTrackInPeer(entry.pc, track);
  }
}

// ==================== MÍDIA LOCAL ====================

// Constraints de microfone com cancelamento de eco e supressão de ruído nativos ativos
function getMicConstraints() {
  return {
    audio: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl:  true,
      channelCount:     1,
      sampleRate:       48000
    },
    video: false
  };
}

async function startMic() {
  if (micStream) return true;
  try {
    const raw = await navigator.mediaDevices.getUserMedia(getMicConstraints());
    micStream = raw;
    isMicOn = true;
    if (socket) socket.emit('mic-update', { hasMic: true, micMuted: false });

    const trackToSend = raw.getAudioTracks()[0];

    if (!isScreenSharing) {
      setOutboundAudioTrack(trackToSend, micStream);
      pushOutboundAudioToAllPeers();
    } else {
      // Se tela já tinha áudio do sistema e agora ligou mic, mescla os dois
      const screenAudioTrack = screenStream && screenStream.getAudioTracks().find(t => t.readyState === 'live');
      if (screenAudioTrack && trackToSend) {
        const merged = await mergeAudioTracks(screenAudioTrack, trackToSend);
        setOutboundAudioTrack(merged, window._mergeAudioStream || null);
      } else {
        setOutboundAudioTrack(getOutboundAudioTrack() || trackToSend, micStream);
      }
      pushOutboundAudioToAllPeers();
    }
    return true;
  } catch (err) {
    try {
      micStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      isMicOn = true;
      if (socket) socket.emit('mic-update', { hasMic: true, micMuted: false });
      const track = micStream.getAudioTracks()[0];
      if (!isScreenSharing) {
        setOutboundAudioTrack(track, micStream);
        pushOutboundAudioToAllPeers();
      } else {
        pushOutboundAudioToAllPeers();
      }
      return true;
    } catch (err2) {
      console.error('Mic error:', err2);
      showToast('Não foi possível acessar o microfone', 'error');
      return false;
    }
  }
}

async function stopMic() {
  if (!micStream) return;
  micStream.getTracks().forEach(t => t.stop());
  micStream = null;
  isMicOn = false;
  if (socket) socket.emit('mic-update', { hasMic: false, micMuted: true });
  if (!isScreenSharing) {
    setOutboundAudioTrack(null, null);
  } else if (screenStream) {
    const sa = screenStream.getAudioTracks().find(t => t.readyState === 'live');
    setOutboundAudioTrack(sa || null, sa ? screenStream : null);
    pushOutboundAudioToAllPeers();
  }
}

async function toggleMic() {
  if (!micStream) {
    const ok = await startMic();
    if (ok) showToast('Microfone ativado', 'success');
  } else {
    const track = micStream.getAudioTracks()[0];
    if (track) {
      track.enabled = !track.enabled;
      isMicOn = track.enabled;
      if (socket) socket.emit('mic-update', { hasMic: true, micMuted: !isMicOn });
      showToast(isMicOn ? 'Microfone ativado' : 'Microfone mutado', isMicOn ? 'success' : 'info');
    }
  }
  updateToolbarUI();
  renderParticipantsList();
}

/** Reseta zoom digital/óptico para o mínimo (sem zoom excessivo) quando suportado pela câmera. */
async function resetCameraZoom(track) {
  if (!track || typeof track.getCapabilities !== 'function') return;
  try {
    const caps = track.getCapabilities();
    if (caps && caps.zoom && typeof caps.zoom.min === 'number') {
      await track.applyConstraints({ advanced: [{ zoom: caps.zoom.min }] });
    }
  } catch (_) {}
}

function buildCameraConstraints(q) {
  const w = q.camWidth || q.width || 1280;
  const h = q.camHeight || q.height || 720;
  const fps = q.frameRate || 30;
  return {
    video: Object.assign(
      isMobile() ? { facingMode: currentFacingMode } : {},
      {
        width: { ideal: w },
        height: { ideal: h },
        frameRate: { ideal: fps, max: Math.max(30, fps) }
      }
    ),
    audio: false
  };
}

async function startCamera() {
  try {
    const q = QUALITY_PRESETS[streamQuality] || QUALITY_PRESETS.high;
    try {
      cameraStream = await navigator.mediaDevices.getUserMedia(buildCameraConstraints(q));
    } catch (_) {
      cameraStream = await navigator.mediaDevices.getUserMedia({
        video: isMobile() ? { facingMode: currentFacingMode } : true,
        audio: false
      });
    }
    isCameraOn = true;

    const camTrack = cameraStream.getVideoTracks()[0];
    if (camTrack) {
      try { camTrack.contentHint = 'motion'; } catch (_) {}
      await resetCameraZoom(camTrack);
      camTrack.onended = () => {
        if (isCameraOn) stopCamera();
      };
    }

    if (!micStream) await startMic();
    else pushOutboundAudioToAllPeers();

    const track = getCurrentVideoTrack();
    if (track) broadcastVideoTrack(track);

    if (socket) {
      socket.emit('stream-started', {
        type: isScreenSharing ? 'screen' : 'camera',
        hasAudio: !!getOutboundAudioTrack()
      });
    }
    updateSelfPreview();
    updateToolbarUI();
    renderParticipantsList();
    if (isMobile()) {
      document.getElementById('btn-flip-camera').classList.remove('hidden');
    }
    showToast('Câmera ligada', 'success');
  } catch (err) {
    isCameraOn = false;
    console.error('Camera error:', err);
    if (err.name === 'NotAllowedError') {
      showToast('Permissão negada para câmera', 'error');
    } else if (err.name === 'NotFoundError') {
      showToast('Câmera não encontrada neste dispositivo', 'error');
    } else {
      showToast('Não foi possível acessar a câmera', 'error');
    }
  }
}

async function stopCamera() {
  if (cameraStream) {
    cameraStream.getTracks().forEach(t => { t.onended = null; t.stop(); });
    cameraStream = null;
  }
  isCameraOn = false;
  stopComposite();

  if (isScreenSharing && screenStream) {
    const track = screenStream.getVideoTracks()[0];
    replaceVideoInAllPeers(track);
    if (socket) socket.emit('stream-started', { type: 'screen', hasAudio: !!getOutboundAudioTrack() });
  } else {
    clearVideoInAllPeers();
    if (socket) socket.emit('stream-stopped');
  }

  updateSelfPreview();
  updateToolbarUI();
  renderParticipantsList();
  document.getElementById('btn-flip-camera').classList.add('hidden');
  showToast('Câmera desligada', 'info');
}

async function acquireDisplayMedia() {
  const q = QUALITY_PRESETS[streamQuality] || QUALITY_PRESETS.high;
  const attempts = [
    {
      video: {
        frameRate: { ideal: q.frameRate, max: Math.max(30, q.frameRate) },
        width: { ideal: q.width, max: q.width },
        height: { ideal: q.height, max: q.height }
      },
      audio: true,
      systemAudio: 'include',
      selfBrowserSurface: 'exclude',
      surfaceSwitching: 'include',
      monitorTypeSurfaces: 'include'
    },
    { video: { frameRate: { ideal: q.frameRate } }, audio: true },
    { video: true, audio: false }
  ];
  let lastErr;
  for (const constraints of attempts) {
    try {
      return await navigator.mediaDevices.getDisplayMedia(constraints);
    } catch (err) {
      lastErr = err;
      if (err && err.name === 'NotAllowedError') throw err;
    }
  }
  throw lastErr || new Error('getDisplayMedia failed');
}

async function startScreenShare() {
  if (!supportsScreenShare()) {
    showToast('No celular use a Câmera para transmitir 📹', 'info');
    return;
  }
  if (screenShareBusy || isScreenSharing) return;
  screenShareBusy = true;
  try {
    screenStream = await acquireDisplayMedia();
    isScreenSharing = true;

    const videoTrack = screenStream.getVideoTracks()[0];
    if (videoTrack) {
      try { videoTrack.contentHint = 'detail'; } catch (_) {}
      videoTrack.onended = () => {
        if (isScreenSharing) stopScreenShare();
      };
    }

    const screenAudioTrack = screenStream.getAudioTracks()[0] || null;
    if (!micStream) await startMic();

    broadcastVideoTrack(getCurrentVideoTrack());

    let audioTrackToSend = getMicAudioTrack();
    let keepStream = micStream;
    if (screenAudioTrack && audioTrackToSend) {
      const merged = await mergeAudioTracks(screenAudioTrack, audioTrackToSend);
      audioTrackToSend = merged;
      keepStream = window._mergeAudioStream || null;
    } else if (screenAudioTrack) {
      audioTrackToSend = screenAudioTrack;
      keepStream = screenStream;
    }

    setOutboundAudioTrack(audioTrackToSend, keepStream);
    pushOutboundAudioToAllPeers();

    if (socket) socket.emit('stream-started', { type: 'screen', hasAudio: !!audioTrackToSend });
    updateSelfPreview();
    updateToolbarUI();
    renderParticipantsList();
    showToast('Compartilhamento de tela iniciado', 'success');
  } catch (err) {
    isScreenSharing = false;
    console.error('Screen share error:', err);
    if (err && err.name === 'NotAllowedError') {
      showToast('Permissão negada para compartilhar a tela', 'error');
    } else {
      showToast('Não foi possível compartilhar a tela', 'error');
    }
  } finally {
    screenShareBusy = false;
  }
}

// Mescla dois AudioTracks em um único usando AudioContext
async function mergeAudioTracks(track1, track2) {
  try {
    if (window._mergeAudioCtx) {
      try { await window._mergeAudioCtx.close(); } catch (_) {}
    }
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    if (ctx.state === 'suspended') {
      await ctx.resume().catch(() => {});
    }
    const dest = ctx.createMediaStreamDestination();

    const src1 = ctx.createMediaStreamSource(new MediaStream([track1]));
    const src2 = ctx.createMediaStreamSource(new MediaStream([track2]));

    const gain1 = ctx.createGain(); gain1.gain.value = 1.0;  // áudio do sistema
    const gain2 = ctx.createGain(); gain2.gain.value = 0.85; // microfone

    src1.connect(gain1); gain1.connect(dest);
    src2.connect(gain2); gain2.connect(dest);

    window._mergeAudioCtx = ctx;
    window._mergeAudioStream = dest.stream;

    return dest.stream.getAudioTracks()[0];
  } catch (err) {
    console.warn('mergeAudioTracks falhou, usando só mic:', err);
    return track2;
  }
}

async function stopScreenShare() {
  isScreenSharing = false;

  if (window._mergeAudioCtx) {
    try { window._mergeAudioCtx.close(); } catch (_) {}
    window._mergeAudioCtx = null;
  }
  window._mergeAudioStream = null;

  if (screenStream) {
    screenStream.getVideoTracks().forEach(t => { t.onended = null; t.stop(); });
    screenStream.getAudioTracks().forEach(t => t.stop());
    screenStream = null;
  }

  stopComposite();

  if (isCameraOn && cameraStream) {
    const track = cameraStream.getVideoTracks()[0];
    replaceVideoInAllPeers(track);
    const micTrack = getMicAudioTrack();
    setOutboundAudioTrack(micTrack, micStream);
    pushOutboundAudioToAllPeers();
    if (socket) socket.emit('stream-started', { type: 'camera', hasAudio: !!micStream });
  } else {
    clearVideoInAllPeers();
    const micTrack = getMicAudioTrack();
    setOutboundAudioTrack(micTrack, micStream);
    if (micTrack) pushOutboundAudioToAllPeers();
    else setOutboundAudioTrack(null, null);
    if (socket) socket.emit('stream-stopped');
  }

  updateSelfPreview();
  updateToolbarUI();
  renderParticipantsList();
  showToast('Compartilhamento de tela encerrado', 'info');
}

function toggleAudio() {
  isAudioMuted = !isAudioMuted;
  for (const [pid] of participants) {
    if (pid === myId) continue;
    applyPeerVolume(pid);
  }
  document.querySelectorAll('audio[id^="remote-audio-"]').forEach(a => {
    const pid = a.id.replace('remote-audio-', '');
    applyPeerVolume(pid);
  });
  if (isAudioMuted) hideAudioUnlockBanner();
  updateToolbarUI();
  showToast(isAudioMuted ? 'Áudio silenciado' : 'Áudio ativado', isAudioMuted ? 'info' : 'success');
}

// ==================== HELPERS DE BROADCAST ====================

function broadcastVideoTrack(videoTrack) {
  if (!videoTrack) return;
  try { videoTrack.contentHint = videoTrack.contentHint || (isScreenSharing ? 'detail' : 'motion'); } catch (_) {}
  for (const [, entry] of peers) {
    if (entry.pc) replaceVideoTrackInPeer(entry.pc, videoTrack);
  }
}

function replaceVideoInAllPeers(newTrack) {
  if (!newTrack) return;
  for (const [, entry] of peers) {
    if (entry.pc) replaceVideoTrackInPeer(entry.pc, newTrack);
  }
}

function clearVideoInAllPeers() {
  for (const [pid, entry] of peers) {
    if (!entry.pc) continue;
    const vs = findSenderByKind(entry.pc, entry, 'video');
    if (vs && vs.track) vs.replaceTrack(null).catch(() => {});
  }
}

// ==================== SELF PREVIEW ====================

function updateSelfPreview() {
  const tileId = `${myId}-video`;
  const hasMedia = isCameraOn || isScreenSharing;

  if (!hasMedia) {
    const tile = document.getElementById(tileId);
    if (tile) { const v = tile.querySelector('video'); if (v) v.srcObject = null; tile.remove(); tiles.delete(tileId); updateGridClass(); checkNoStream(); }
    return;
  }

  let tile = document.getElementById(tileId);
  if (!tile) {
    tile = document.createElement('div');
    tile.id = tileId;
    tile.className = 'stream-tile type-camera';
    tile.dataset.peerId = myId;
    tile.addEventListener('click', () => makeTileFullscreen(tile));

    const video = document.createElement('video');
    video.autoplay = true;
    video.playsInline = true;
    video.muted = true;
    tile.appendChild(video);

    tile.appendChild(createTileActionsBar(tile, myId, true));

    const label = document.createElement('div');
    label.className = 'stream-tile-label';
    tile.appendChild(label);

    document.getElementById('streams-grid').appendChild(tile);
    tiles.set(tileId, tile);
    hideNoStream();
    updateGridClass();
  }

  const video = tile.querySelector('video');
  video.muted = true;
  video.autoplay = true;
  video.playsInline = true;
  video.style.opacity = '1';

  const activeTrack = getCurrentVideoTrack();
  if (isScreenSharing && isCameraOn && compositeStream) {
    video.srcObject = compositeStream;
    video.classList.remove('self-cam-mirror');
    tile.classList.remove('type-camera');
    tile.classList.add('type-screen');
    updateTileLabel(tile, myName + ' (você)', 'screen');
  } else if (isScreenSharing && screenStream) {
    video.srcObject = screenStream;
    video.classList.remove('self-cam-mirror');
    tile.classList.remove('type-camera');
    tile.classList.add('type-screen');
    updateTileLabel(tile, myName + ' (você)', 'screen');
  } else if (isCameraOn && cameraStream) {
    video.srcObject = cameraStream;
    video.classList.toggle('self-cam-mirror', currentFacingMode === 'user');
    tile.classList.remove('type-screen');
    tile.classList.add('type-camera');
    updateTileLabel(tile, myName + ' (você)', 'camera');
  } else if (activeTrack) {
    video.srcObject = new MediaStream([activeTrack]);
  }
  video.play().catch(() => {});
}

function stopAllMedia() {
  // Fechar AudioContext de mesclagem se existia
  if (window._mergeAudioCtx) {
    try { window._mergeAudioCtx.close(); } catch (_) {}
    window._mergeAudioCtx = null;
  }
  window._mergeAudioStream = null;
  setOutboundAudioTrack(null, null);
  stopComposite();

  const stopStream = (stream) => {
    if (!stream) return;
    try {
      stream.getTracks().forEach(t => {
        try { t.onended = null; } catch (_) {}
        try { t.stop(); } catch (_) {}
      });
    } catch (_) {}
  };
  stopStream(screenStream); screenStream = null;
  stopStream(cameraStream); cameraStream = null;
  stopStream(micStream); micStream = null;
  stopStream(outboundAudioStream); outboundAudioStream = null;
  outboundAudioTrack = null;

  // Garante liberação de tracks órfãs em peers locais
  for (const [, entry] of peers) {
    if (!entry || !entry.pc) continue;
    try {
      entry.pc.getSenders().forEach(s => {
        if (s.track) {
          try { s.track.stop(); } catch (_) {}
          try { s.replaceTrack(null); } catch (_) {}
        }
      });
    } catch (_) {}
  }

  isScreenSharing = false; isCameraOn = false; isMicOn = false;
  screenShareBusy = false;
}

// ==================== GESTÃO DE SALAS ====================

function validateName() {
  // Tentar usar nome salvo no perfil ou o que estiver no input
  const fromInput = document.getElementById('global-username');
  const n = sanitizeUserText((fromInput ? fromInput.value : '') || loadName(), 20);
  if (!n) { showToast('Digite seu apelido antes de continuar', 'error'); enterEditMode(); return null; }
  return n;
}

async function createRoom() {
  const name = validateName(); if (!name) return;
  const roomId   = sanitizeUserText(document.getElementById('create-room-id').value, 12).toUpperCase() || generateRoomId();
  const rName    = sanitizeUserText(document.getElementById('create-room-name').value, 30);
  const password = sanitizeUserText(document.getElementById('create-password').value, 60);

  if (!rName) {
    showToast('Digite o nome da sala antes de criar', 'error');
    document.getElementById('create-room-name').focus();
    return;
  }

  if (!(await connectSocket())) return;
  myName = name; saveName(name);
  lastJoinPassword = password || '';

  socket.emit('create-room', {
    roomId, roomName: rName, password, userName: name,
    photoUrl: loadPhoto(), termsAccepted: loadTermsAccepted()
  }, (res) => {
    if (res.success) {
      isOwner = true;
      participants.clear();
      enterRoom(res.roomId, rName, true, !!res.hasPassword);
    } else showToast(res.message, 'error');
  });
}

async function joinRoom(roomId, password) {
  const name = validateName(); if (!name) return;
  roomId   = roomId   !== undefined ? roomId   : document.getElementById('join-room-id').value.trim().toUpperCase();
  password = password !== undefined ? password : document.getElementById('join-password').value.trim();
  if (!roomId) { showToast('Digite o ID da sala', 'error'); return; }

  if (!(await connectSocket())) return;
  myName = name; saveName(name);
  lastJoinPassword = password || '';

  socket.emit('join-room', {
    roomId, password, userName: name,
    photoUrl: loadPhoto(), termsAccepted: loadTermsAccepted()
  }, (res) => {
    if (res.success) {
      isOwner = res.isOwner;
      participants.clear();
      res.participants.forEach(p => participants.set(p.id, {
        name: p.name, isOwner: p.isOwner,
        isBroadcasting: p.isBroadcasting, broadcastType: p.broadcastType,
        hasAudio: !!p.hasAudio,
        hasMic: p.hasMic, micMuted: p.micMuted,
        photoUrl: p.photoUrl || '',
        termsAccepted: !!p.termsAccepted
      }));
      enterRoom(res.roomId, res.roomName, res.isOwner, !!res.hasPassword);
    } else {
      if (res.message && res.message.toLowerCase().includes('não encontrada')) {
        showToast('Sala não encontrada. O criador precisa recriar a sala.', 'error');
        loadRoomsList();
      } else {
        showToast(res.message, 'error');
      }
      if (res.message && res.message.toLowerCase().includes('senha')) {
        document.getElementById('btn-forgot-password').classList.remove('hidden');
      }
    }
  });
}

function enterRoom(roomId, rName, owner, hasPassword) {
  currentRoomId = roomId; roomName = rName; isOwner = owner;
  roomHasPassword = !!hasPassword || !!lastJoinPassword;

  document.getElementById('room-name-display').textContent = rName || roomId;
  document.getElementById('room-id-badge').textContent = roomId;

  const lockBadge = document.getElementById('lock-badge');
  if (lockBadge) lockBadge.classList.toggle('hidden', !roomHasPassword);

  const delBtn = document.getElementById('btn-delete-room');
  if (delBtn) {
    delBtn.classList.toggle('hidden', !owner);
    delBtn.classList.toggle('flex', !!owner);
  }

  document.getElementById('lobby-view').classList.add('hidden');
  document.getElementById('room-view').classList.remove('hidden');

  updateParticipantCount();
  renderParticipantsList();
  updateToolbarUI();

  for (const [pid, p] of participants) {
    if (pid === myId) continue;
    connectToPeer(pid);
    socket.emit('request-peer', { targetId: pid });
    if (p.isBroadcasting) {
      ensurePeerBroadcastTile(pid);
    }
  }

  showToast(`Você entrou em ${rName || roomId}`, 'success');
}

function rejoinAfterReconnect(previousId) {
  if (!currentRoomId || !socket) return;
  for (const [, e] of peers) { if (e.pc) try { e.pc.close(); } catch (_) {} }
  peers.clear();
  pendingIce.clear();

  // Atualiza tile próprio caso socket.id tenha mudado
  if (previousId && previousId !== myId) {
    const oldSelfTile = document.getElementById(`${previousId}-video`);
    if (oldSelfTile) {
      oldSelfTile.id = `${myId}-video`;
      oldSelfTile.dataset.peerId = myId;
      tiles.delete(`${previousId}-video`);
      tiles.set(`${myId}-video`, oldSelfTile);
    }
  }

  socket.emit('join-room', {
    roomId: currentRoomId,
    password: lastJoinPassword,
    userName: myName,
    photoUrl: loadPhoto(),
    termsAccepted: loadTermsAccepted()
  }, (res) => {
    if (!res || !res.success) {
      showToast('Não foi possível voltar à sala', 'error');
      leaveRoom(false);
      return;
    }
    isOwner = res.isOwner;
    participants.clear();
    (res.participants || []).forEach(p => participants.set(p.id, {
      name: p.name, isOwner: p.isOwner,
      isBroadcasting: p.isBroadcasting, broadcastType: p.broadcastType,
      hasAudio: !!p.hasAudio,
      hasMic: p.hasMic, micMuted: p.micMuted,
      photoUrl: p.photoUrl || '',
      termsAccepted: !!p.termsAccepted
    }));
    updateParticipantCount();
    renderParticipantsList();
    for (const [pid, p] of participants) {
      if (pid === myId) continue;
      connectToPeer(pid);
      socket.emit('request-peer', { targetId: pid });
      if (p.isBroadcasting) ensurePeerBroadcastTile(pid);
    }
    const vt = getCurrentVideoTrack();
    if (vt) broadcastVideoTrack(vt);
    pushOutboundAudioToAllPeers();
    if (isScreenSharing || isCameraOn) {
      socket.emit('stream-started', {
        type: isScreenSharing ? 'screen' : 'camera',
        hasAudio: !!getOutboundAudioTrack()
      });
    }
    if (micStream) socket.emit('mic-update', { hasMic: true, micMuted: !isMicOn });
    showToast('Reconectado à sala', 'success');
  });
}

function leaveRoom(notify = true) {
  stopAllMedia();
  for (const [pid, e] of peers) {
    if (e.pc) try { e.pc.close(); } catch (_) {}
    removeRemoteAudioElement(pid);
  }
  peers.clear(); pendingIce.clear(); participants.clear(); tiles.clear();
  peerVolumes.clear();
  hideTileVolumeMenu();
  hideAudioUnlockBanner();
  document.querySelectorAll('audio[id^="remote-audio-"]').forEach(a => a.remove());

  if (notify && socket) socket.emit('leave-room');

  isOwner = false; currentRoomId = null; roomName = ''; roomHasPassword = false;
  isAudioMuted = false;
  lastJoinPassword = '';
  screenShareBusy = false;

  const grid = document.getElementById('streams-grid');
  grid.innerHTML = `<div id="no-stream" class="no-stream-placeholder">
    <div class="no-stream-icon">
      <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8M12 17v4"/></svg>
    </div>
    <p class="no-stream-title">Nenhuma transmissão ativa</p>
    <p class="no-stream-hint">Compartilhe sua tela ou ligue a câmera</p>
  </div>`;
  grid.className = 'streams-grid';

  document.getElementById('participants-list').innerHTML = '';
  document.getElementById('chat-messages').innerHTML = '';
  chatUnread = 0; chatOpen = false;
  document.getElementById('chat-badge').classList.add('hidden');
  document.getElementById('chat-panel').classList.add('hidden');
  document.getElementById('btn-flip-camera').classList.add('hidden');
  document.getElementById('lock-badge').classList.add('hidden');
  document.getElementById('room-view').classList.add('hidden');
  document.getElementById('lobby-view').classList.remove('hidden');
  document.getElementById('btn-delete-room').classList.add('hidden');
  document.getElementById('btn-delete-room').classList.remove('flex');
  document.getElementById('participants-panel').classList.add('hidden');

  updateToolbarUI();
  loadRoomsList();
  showToast('Você saiu da sala', 'info');
}

async function deleteRoom() {
  if (!confirm('Deletar a sala? Todos os participantes serão removidos.')) return;
  socket.emit('delete-room', (res) => {
    if (!res.success) showToast(res.message || 'Erro ao deletar sala', 'error');
  });
}

// ==================== UI ====================

function updateParticipantCount() {
  document.getElementById('participant-count').textContent = participants.size + 1;
}

function renderParticipantsList() {
  const list = document.getElementById('participants-list');
  list.innerHTML = '';

  const renderItem = (id, name, owner, broadcasting, broadType, hasMic, micMuted, isMe, photoUrl, termsOk) => {
    const micIcon = hasMic ? (micMuted ? '🔇' : '🎙️') : '';
    const vidIcon = broadcasting ? (broadType === 'screen' ? '🖥️' : '📹') : '';
    const div = document.createElement('div');
    div.className = 'participant-item';

    const av = document.createElement('div');
    av.className = 'avatar avatar-sm';
    applyAvatarTo(av, name, photoUrl || '');

    const nameWrap = document.createElement('div');
    nameWrap.className = 'p-name-wrap';
    const nameSpan = document.createElement('span');
    nameSpan.className = 'p-name';
    nameSpan.textContent = name + (isMe ? ' ' : '');
    if (isMe) {
      const you = document.createElement('span');
      you.style.cssText = 'font-size:10px;color:var(--accent-text)';
      you.textContent = '(você)';
      nameSpan.appendChild(you);
    }
    nameWrap.appendChild(nameSpan);
    if (termsOk) {
      const badgeRow = document.createElement('div');
      badgeRow.className = 'p-terms-row';
      badgeRow.appendChild(createTermsBadgeEl(true));
      nameWrap.appendChild(badgeRow);
    }

    const badges = document.createElement('div');
    badges.className = 'p-badges';
    if (owner) { const s = document.createElement('span'); s.className = 'p-badge'; s.textContent = '👑'; badges.appendChild(s); }
    if (vidIcon) { const s = document.createElement('span'); s.className = 'p-badge'; s.textContent = vidIcon; badges.appendChild(s); }
    if (micIcon) { const s = document.createElement('span'); s.className = 'p-badge'; s.textContent = micIcon; badges.appendChild(s); }
    div.appendChild(av);
    div.appendChild(nameWrap);
    div.appendChild(badges);
    list.appendChild(div);
  };

  const myBroad = isCameraOn || isScreenSharing;
  const myType  = isScreenSharing ? 'screen' : (isCameraOn ? 'camera' : null);
  renderItem(myId, myName, isOwner, myBroad, myType, !!micStream, !isMicOn, true, loadPhoto(), loadTermsAccepted());

  for (const [pid, p] of participants) {
    if (pid === myId) continue;
    renderItem(pid, p.name, p.isOwner, p.isBroadcasting, p.broadcastType, p.hasMic, p.micMuted, false, p.photoUrl || '', !!p.termsAccepted);
  }
}

function updateToolbarUI() {
  const btnScreen = document.getElementById('btn-share-screen');
  const btnCamera = document.getElementById('btn-camera');
  const btnMic    = document.getElementById('btn-mic');
  const btnAudio  = document.getElementById('btn-audio');

  // Esconder botão de tela em dispositivos sem suporte (mobile)
  if (!supportsScreenShare()) {
    btnScreen.style.display = 'none';
  } else {
    btnScreen.style.display = '';
    btnScreen.className = `toolbar-btn${isScreenSharing ? ' active-screen' : ''}`;
    btnScreen.querySelector('.btn-label').textContent = isScreenSharing ? 'Parar Tela' : 'Tela';
  }

  btnCamera.className = `toolbar-btn${isCameraOn ? ' active-camera' : ''}`;
  btnCamera.querySelector('.btn-label').textContent = isCameraOn ? 'Desligar' : 'Câmera';

  if (isMicOn) {
    btnMic.className = 'toolbar-btn active-mic';
    btnMic.querySelector('.btn-label').textContent = 'Mutar Mic';
  } else if (micStream) {
    btnMic.className = 'toolbar-btn muted-mic';
    btnMic.querySelector('.btn-label').textContent = 'Mic Off';
  } else {
    btnMic.className = 'toolbar-btn';
    btnMic.querySelector('.btn-label').textContent = 'Mic';
  }

  btnAudio.className = `toolbar-btn ${isAudioMuted ? 'muted-audio' : 'active-audio'}`;
  btnAudio.querySelector('.btn-label').textContent = isAudioMuted ? 'Mudo' : 'Áudio';

  // Qualidade sempre visível (se aplica a tela e câmera)
  const qualityWrap = document.getElementById('quality-select-wrap');
  if (qualityWrap) {
    qualityWrap.classList.remove('hidden');
    qualityWrap.classList.toggle('broadcasting', !!(isScreenSharing || isCameraOn));
  }
}

// ==================== LISTA DE SALAS ====================

function loadRoomsList() {
  if (!socket || !socket.connected) { connectSocket().then(() => fetchRooms()); return; }
  fetchRooms();
}

function renderRoomsList(roomsArr) {
  const c = document.getElementById('rooms-list');
  if (!c) return;
  while (c.firstChild) c.removeChild(c.firstChild);
  if (!roomsArr || !roomsArr.length) {
    const empty = document.createElement('p');
    empty.className = 'rooms-empty';
    empty.textContent = 'Nenhuma sala disponível no momento.';
    c.appendChild(empty);
    return;
  }
  roomsArr.forEach(room => {
    const safeId = sanitizeUserText(String(room.id || ''), 12).toUpperCase();
    const safeName = sanitizeUserText(String(room.name || safeId), 50);
    const safeOwner = sanitizeUserText(String(room.ownerName || ''), 20);
    const count = Number(room.participantCount) || 0;
    const item = document.createElement('div');
    item.className = 'room-list-item';
    const info = document.createElement('div');
    info.className = 'room-info';
    const title = document.createElement('div');
    title.className = 'room-title';
    title.textContent = safeName || safeId;
    const meta = document.createElement('div');
    meta.className = 'room-meta';
    meta.textContent = `${room.hasPassword ? '🔒 ' : ''}${count} participante${count !== 1 ? 's' : ''} · ${safeOwner}`;
    info.appendChild(title);
    info.appendChild(meta);
    const joinBtn = document.createElement('div');
    joinBtn.className = 'room-join-btn';
    joinBtn.textContent = 'Entrar';
    item.appendChild(info);
    item.appendChild(joinBtn);
    item.addEventListener('click', () => {
      document.getElementById('join-room-id').value = safeId;
      checkShowForgotButton();
      if (room.hasPassword) { document.getElementById('join-password').focus(); showToast('Esta sala tem senha.', 'info'); }
      else joinRoom(safeId, '');
    });
    c.appendChild(item);
  });
}

function fetchRooms() {
  socket.emit('list-rooms', (res) => {
    const rooms = (res && res.rooms) || [];
    renderRoomsList(rooms);
    const stat = document.getElementById('arena-stat-rooms');
    if (stat) stat.textContent = String(rooms.length);
  });
}

// ==================== MODAL: ESQUECI A SENHA ====================

function openForgotModal(roomId) {
  document.getElementById('forgot-room-id').value = roomId || document.getElementById('join-room-id').value.trim().toUpperCase();
  document.getElementById('forgot-owner-name').value = document.getElementById('global-username').value.trim();
  document.getElementById('forgot-new-password').value = '';
  document.getElementById('forgot-confirm-password').value = '';
  document.getElementById('forgot-error').classList.add('hidden');
  document.getElementById('forgot-error').textContent = '';
  document.getElementById('modal-forgot').classList.remove('hidden');
  setTimeout(() => document.getElementById('forgot-owner-name').focus(), 50);
}

function closeForgotModal() {
  document.getElementById('modal-forgot').classList.add('hidden');
}

async function submitForgotPassword() {
  const roomId      = document.getElementById('forgot-room-id').value.trim();
  const ownerName   = document.getElementById('forgot-owner-name').value.trim();
  const newPassword = document.getElementById('forgot-new-password').value;
  const confirmPass = document.getElementById('forgot-confirm-password').value;
  const errorEl     = document.getElementById('forgot-error');

  errorEl.classList.add('hidden');

  if (!ownerName) {
    errorEl.textContent = 'Digite o apelido que foi usado ao criar a sala.';
    errorEl.classList.remove('hidden'); return;
  }

  if (newPassword !== confirmPass) {
    errorEl.textContent = 'As senhas não coincidem.';
    errorEl.classList.remove('hidden'); return;
  }

  if (!(await connectSocket())) return;

  const btn = document.getElementById('btn-forgot-confirm');
  btn.textContent = 'Aguarde...';
  btn.disabled = true;

  socket.emit('reset-password', { roomId, ownerName, newPassword: newPassword.trim() }, (res) => {
    btn.textContent = 'Redefinir Senha';
    btn.disabled = false;

    if (res.success) {
      closeForgotModal();
      showToast('Senha redefinida! Agora pode entrar na sala.', 'success');
      // Preencher o campo de senha com a nova
      document.getElementById('join-password').value = newPassword.trim();
      document.getElementById('join-room-id').value = roomId;
    } else {
      errorEl.textContent = res.message || 'Erro ao redefinir a senha.';
      errorEl.classList.remove('hidden');
    }
  });
}

// Mostrar botão "Esqueci a senha" quando digitar ID de sala com senha
function checkShowForgotButton() {
  const roomId = document.getElementById('join-room-id').value.trim().toUpperCase();
  const btn    = document.getElementById('btn-forgot-password');
  if (!roomId || !socket || !socket.connected) { btn.classList.add('hidden'); return; }

  socket.emit('check-room', { roomId }, (res) => {
    if (res.exists && res.hasPassword) {
      btn.classList.remove('hidden');
    } else {
      btn.classList.add('hidden');
    }
  });
}

// ==================== PERFIL ====================

function applyAvatarTo(el, name, photoUrl) {
  if (!el) return;
  const safeInit = nameInitial(name);
  const safeColor = nameColor(name);
  const url = (photoUrl || '').trim();
  while (el.firstChild) el.removeChild(el.firstChild);
  if (url && isSafePhotoUrl(url)) {
    el.style.background = 'transparent';
    el.style.padding = '0';
    el.classList.add('has-photo');
    const img = document.createElement('img');
    img.alt = safeInit;
    img.decoding = 'async';
    img.loading = 'eager';
    img.referrerPolicy = 'no-referrer';
    // ajuda a carregar GIFs/imagens de CDNs (Giphy/Tenor)
    if (/^https?:\/\//i.test(url)) {
      try { img.crossOrigin = 'anonymous'; } catch (_) {}
    }
    img.style.cssText = 'width:100%;height:100%;object-fit:cover;border-radius:inherit;display:block;';
    img.onerror = () => {
      // se crossOrigin falhar, tenta de novo sem CORS
      if (img.crossOrigin) {
        img.crossOrigin = null;
        img.src = url;
        return;
      }
      while (el.firstChild) el.removeChild(el.firstChild);
      el.classList.remove('has-photo');
      el.textContent = safeInit;
      el.style.background = `linear-gradient(135deg, ${safeColor}, ${safeColor}88)`;
    };
    img.src = url;
    el.appendChild(img);
  } else {
    el.classList.remove('has-photo');
    el.textContent = safeInit;
    el.style.background = `linear-gradient(135deg, ${safeColor}, ${safeColor}88)`;
    el.style.padding = '';
  }
}

function updateAvatarPreview() {
  const name     = (document.getElementById('global-username') || {}).value || '';
  const photoUrl = (document.getElementById('profile-photo-url') || {}).value || '';
  const av       = document.getElementById('avatar-preview');
  if (av) applyAvatarTo(av, name.trim() || '?', photoUrl.trim());
}

function showProfileView() {
  const name  = loadName();
  const photo = loadPhoto();
  const viewEl = document.getElementById('profile-view');
  const editEl = document.getElementById('profile-edit');
  const nameEl = document.getElementById('profile-name-display');
  const dispAv = document.getElementById('profile-avatar-display');

  if (nameEl) nameEl.textContent = name || '—';
  if (dispAv) applyAvatarTo(dispAv, name || '?', photo);
  updateProfileTermsBadge();

  if (!viewEl || !editEl) return;

  const card = document.getElementById('profile-card');
  // Com apelido: só sidebar; esconde formulário
  if (name) {
    viewEl.classList.add('hidden');
    editEl.classList.add('hidden');
    if (card) card.classList.add('hidden');
  } else {
    viewEl.classList.add('hidden');
    editEl.classList.remove('hidden');
    if (card) card.classList.remove('hidden');
    updateAvatarPreview();
  }
}

function updateTermsUI() {
  const row = document.getElementById('terms-check-row');
  const termsEl = document.getElementById('accept-terms');
  const accepted = loadTermsAccepted();
  if (row) {
    if (accepted) row.classList.add('hidden');
    else row.classList.remove('hidden');
  }
  if (termsEl) {
    termsEl.checked = accepted;
    // Só pode marcar via modal após ler tudo — não pelo clique direto
    termsEl.disabled = true;
  }
  updateProfileTermsBadge();
}

function enterEditMode() {
  const name  = loadName();
  const photo = loadPhoto();
  const usernameEl = document.getElementById('global-username');
  const photoEl    = document.getElementById('profile-photo-url');
  const editEl     = document.getElementById('profile-edit');
  if (usernameEl) usernameEl.value = name;
  if (photoEl)    photoEl.value    = photo;
  updateTermsUI();
  if (editEl) editEl.classList.remove('hidden');
  const viewEl = document.getElementById('profile-view');
  if (viewEl) viewEl.classList.add('hidden');
  const card = document.getElementById('profile-card');
  if (card) {
    card.classList.remove('hidden');
    card.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
  updateAvatarPreview();
  setTimeout(() => usernameEl && usernameEl.focus(), 50);
}

function saveProfile() {
  const nameEl  = document.getElementById('global-username');
  const photoEl = document.getElementById('profile-photo-url');
  const name    = sanitizeUserText(nameEl ? nameEl.value : '', 20);
  let photo     = photoEl ? photoEl.value.trim() : '';
  if (photo && !isSafePhotoUrl(photo)) photo = '';

  if (!name) {
    showToast('Digite seu apelido', 'error');
    if (nameEl) nameEl.focus();
    return;
  }
  if (!loadTermsAccepted()) {
    showToast('Leia e aceite a Política de Privacidade e os Termos de Uso para criar o perfil', 'error');
    openPrivacyModal();
    return;
  }
  if (nameEl) nameEl.value = name;
  if (photoEl) photoEl.value = photo;
  saveName(name);
  savePhoto(photo);
  // Garante que o aceite fica vinculado ao apelido do perfil
  saveTermsAccepted(name);
  updateTermsUI();
  showProfileView();
  showToast('Perfil salvo!', 'success');
}

function setPrivacyAcceptEnabled(enabled) {
  // Se já aceitou, nunca reexibe o botão de confirmar
  if (loadTermsAccepted()) {
    applyPrivacyAlreadyAcceptedUI();
    return;
  }
  const btn = document.getElementById('btn-privacy-accept');
  const hint = document.getElementById('privacy-scroll-hint');
  const done = document.getElementById('privacy-already-accepted');
  if (done) done.classList.add('hidden');
  if (btn) {
    btn.classList.remove('hidden');
    btn.disabled = !enabled;
    btn.classList.toggle('is-disabled', !enabled);
  }
  if (hint) {
    if (enabled) hint.classList.add('hidden');
    else hint.classList.remove('hidden');
  }
}

function applyPrivacyAlreadyAcceptedUI() {
  const btn = document.getElementById('btn-privacy-accept');
  const hint = document.getElementById('privacy-scroll-hint');
  const done = document.getElementById('privacy-already-accepted');
  if (btn) {
    btn.classList.add('hidden');
    btn.disabled = true;
    btn.classList.add('is-disabled');
  }
  if (hint) hint.classList.add('hidden');
  if (done) {
    const meta = loadTermsMeta();
    const when = formatTermsDate(meta && meta.at);
    const who = (meta && meta.name) || loadName() || '';
    let msg = 'Você já aceitou a Política de Privacidade e os Termos de Uso.';
    if (who && when) msg = `Perfil “${who}” já aceitou os termos em ${when}.`;
    else if (when) msg = `Você já aceitou os termos em ${when}.`;
    else if (who) msg = `Perfil “${who}” já aceitou os termos.`;
    done.textContent = msg;
    done.classList.remove('hidden');
  }
}

function onPrivacyScroll() {
  if (loadTermsAccepted()) {
    applyPrivacyAlreadyAcceptedUI();
    return;
  }
  const content = document.getElementById('privacy-content');
  if (!content) return;
  const atBottom = content.scrollTop + content.clientHeight >= content.scrollHeight - 12;
  setPrivacyAcceptEnabled(atBottom);
}

function openPrivacyModal() {
  const modal = document.getElementById('modal-privacy');
  if (!modal) return;
  modal.classList.remove('hidden');
  const content = document.getElementById('privacy-content');
  if (content) content.scrollTop = 0;

  // Já aceitou: só leitura — sem botão de confirmar
  if (loadTermsAccepted()) {
    applyPrivacyAlreadyAcceptedUI();
    return;
  }

  if (content) {
    requestAnimationFrame(() => {
      const needsScroll = content.scrollHeight > content.clientHeight + 8;
      setPrivacyAcceptEnabled(!needsScroll);
      if (needsScroll) setPrivacyAcceptEnabled(false);
    });
  } else {
    setPrivacyAcceptEnabled(false);
  }
}

function closePrivacyModal() {
  const modal = document.getElementById('modal-privacy');
  if (modal) modal.classList.add('hidden');
}

function acceptPrivacyFromModal() {
  if (loadTermsAccepted()) {
    applyPrivacyAlreadyAcceptedUI();
    closePrivacyModal();
    return;
  }
  const content = document.getElementById('privacy-content');
  if (content) {
    const atBottom = content.scrollTop + content.clientHeight >= content.scrollHeight - 12;
    const needsScroll = content.scrollHeight > content.clientHeight + 8;
    if (needsScroll && !atBottom) {
      showToast('Leia com atenção nossos termos de uso e política de privacidade até o fim', 'error');
      return;
    }
  }
  const nameEl = document.getElementById('global-username');
  const profileName = sanitizeUserText((nameEl && nameEl.value) || loadName() || '', 20);
  saveTermsAccepted(profileName);
  updateTermsUI();
  applyPrivacyAlreadyAcceptedUI();
  closePrivacyModal();
  showToast('Termos aceitos e salvos no seu perfil', 'success');
}

function handlePhotoUpload(file) {
  if (!file) return;
  // Limite generoso: 8MB. Acima disso, oriente a usar URL.
  if (file.size > 8 * 1024 * 1024) {
    showToast('Arquivo acima de 8MB. Cole um link do Tenor/Giphy ou use uma imagem menor.', 'error');
    return;
  }
  const isGif = /image\/gif/i.test(file.type) || /\.gif$/i.test(file.name);
  // GIF: mantém animação. Até ~1.5MB cabe bem no socket; acima disso ainda funciona na sessão.
  if (isGif) {
    const reader = new FileReader();
    reader.onload = (e) => {
      const dataUrl = e.target.result;
      const photoEl = document.getElementById('profile-photo-url');
      if (photoEl) photoEl.value = dataUrl;
      updateAvatarPreview();
      if (file.size > 1.5 * 1024 * 1024) {
        showToast('GIF grande: ok nesta sessão. Para guardar permanentemente, use link Tenor/Giphy.', 'info');
      }
    };
    reader.onerror = () => showToast('Não foi possível ler o GIF', 'error');
    reader.readAsDataURL(file);
    return;
  }
  // Imagem estática: redimensiona e comprime (melhor qualidade, até 256px)
  const reader = new FileReader();
  reader.onload = (e) => {
    const img = new Image();
    img.onload = () => {
      const max = 256;
      let w = img.width, h = img.height;
      if (w > max || h > max) {
        if (w > h) { h = Math.round(h * max / w); w = max; }
        else { w = Math.round(w * max / h); h = max; }
      }
      const c = document.createElement('canvas');
      c.width = w; c.height = h;
      const ctx = c.getContext('2d');
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(img, 0, 0, w, h);
      // tenta webp; se não, jpeg de boa qualidade
      let dataUrl = c.toDataURL('image/webp', 0.85);
      if (!dataUrl.startsWith('data:image/webp')) {
        dataUrl = c.toDataURL('image/jpeg', 0.88);
      }
      const photoEl = document.getElementById('profile-photo-url');
      if (photoEl) photoEl.value = dataUrl;
      updateAvatarPreview();
    };
    img.onerror = () => showToast('Não foi possível ler a imagem', 'error');
    img.src = e.target.result;
  };
  reader.onerror = () => showToast('Não foi possível ler o arquivo', 'error');
  reader.readAsDataURL(file);
}

// ==================== EVENT LISTENERS ====================

document.getElementById('global-username').addEventListener('input', updateAvatarPreview);
document.getElementById('generate-room-id').addEventListener('click', () => {
  document.getElementById('create-room-id').value = generateRoomId();
});

// Perfil
document.getElementById('btn-edit-profile').addEventListener('click', enterEditMode);
document.getElementById('btn-save-profile').addEventListener('click', saveProfile);

// Privacidade / Termos
const btnPrivacy = document.getElementById('btn-privacy');
if (btnPrivacy) btnPrivacy.addEventListener('click', openPrivacyModal);
const linkOpenPrivacy = document.getElementById('link-open-privacy');
if (linkOpenPrivacy) {
  linkOpenPrivacy.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    openPrivacyModal();
  });
}
const termsCheckRow = document.getElementById('terms-check-row');
if (termsCheckRow) {
  termsCheckRow.addEventListener('click', (e) => {
    // Clique na linha abre o modal para ler (não marca a caixa direto)
    if (e.target && e.target.id === 'link-open-privacy') return;
    e.preventDefault();
    openPrivacyModal();
  });
}
const btnPrivacyClose = document.getElementById('btn-privacy-close');
if (btnPrivacyClose) btnPrivacyClose.addEventListener('click', closePrivacyModal);
const btnPrivacyAccept = document.getElementById('btn-privacy-accept');
if (btnPrivacyAccept) btnPrivacyAccept.addEventListener('click', acceptPrivacyFromModal);
const privacyContent = document.getElementById('privacy-content');
if (privacyContent) privacyContent.addEventListener('scroll', onPrivacyScroll, { passive: true });

// Badge de termos: clique abre painel interno (não tooltip do navegador)
(function setupTermsBadgePopover() {
  const profileBadge = document.getElementById('profile-terms-badge');
  if (profileBadge) {
    profileBadge.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      openTermsBadgePopover(profileBadge);
    });
  }
  const closeBtn = document.getElementById('mc-terms-popover-close');
  if (closeBtn) closeBtn.addEventListener('click', closeTermsBadgePopover);
  const pop = document.getElementById('mc-terms-popover');
  if (pop) {
    pop.addEventListener('click', (e) => {
      if (e.target === pop) closeTermsBadgePopover();
    });
  }
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeTermsBadgePopover();
  });
  document.addEventListener('click', (e) => {
    const pop = document.getElementById('mc-terms-popover');
    if (!pop || pop.classList.contains('hidden')) return;
    if (e.target.closest('.mc-terms-badge') || e.target.closest('.mc-terms-popover-card')) return;
    closeTermsBadgePopover();
  });
})();

const modalPrivacy = document.getElementById('modal-privacy');
if (modalPrivacy) {
  modalPrivacy.addEventListener('click', (e) => {
    if (e.target === modalPrivacy) closePrivacyModal();
  });
}
document.getElementById('global-username').addEventListener('keypress', e => {
  if (e.key === 'Enter') document.getElementById('profile-photo-url').focus();
});
document.getElementById('profile-photo-url').addEventListener('input', updateAvatarPreview);
document.getElementById('profile-photo-url').addEventListener('keypress', e => {
  if (e.key === 'Enter') saveProfile();
});

// Upload de arquivo
document.getElementById('btn-upload-photo').addEventListener('click', () => {
  document.getElementById('profile-photo-file').click();
});
document.getElementById('profile-photo-file').addEventListener('change', e => {
  handlePhotoUpload(e.target.files[0]);
});

// Drag and drop de imagem no avatar
document.getElementById('profile-edit-avatar-wrap').addEventListener('click', () => {
  document.getElementById('profile-photo-file').click();
});
document.getElementById('profile-edit-avatar-wrap').addEventListener('dragover', e => {
  e.preventDefault();
  e.currentTarget.style.opacity = '0.7';
});
document.getElementById('profile-edit-avatar-wrap').addEventListener('dragleave', e => {
  e.currentTarget.style.opacity = '1';
});
document.getElementById('profile-edit-avatar-wrap').addEventListener('drop', e => {
  e.preventDefault();
  e.currentTarget.style.opacity = '1';
  const file = e.dataTransfer.files[0];
  if (file && file.type.startsWith('image/')) handlePhotoUpload(file);
});
document.getElementById('btn-create-room').addEventListener('click', createRoom);
document.getElementById('btn-join-room').addEventListener('click', () => joinRoom());

document.getElementById('btn-refresh-rooms').addEventListener('click', loadRoomsList);
document.getElementById('create-password').addEventListener('keypress', e => { if (e.key === 'Enter') createRoom(); });
document.getElementById('join-password').addEventListener('keypress', e => { if (e.key === 'Enter') joinRoom(); });

// Toggle mostrar/ocultar senha
document.querySelectorAll('.password-toggle').forEach(btn => {
  btn.addEventListener('click', () => {
    const inp = document.getElementById(btn.dataset.target);
    if (!inp) return;
    const isPass = inp.type === 'password';
    inp.type = isPass ? 'text' : 'password';
    btn.classList.toggle('active', isPass);
  });
});

// Copiar link de convite da sala
const btnCopyLink = document.getElementById('btn-copy-link');
if (btnCopyLink) {
  btnCopyLink.addEventListener('click', async () => {
    if (!currentRoomId) return;
    const url = `${location.origin}/?room=${encodeURIComponent(currentRoomId)}`;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(url);
      } else {
        const tmp = document.createElement('input');
        tmp.value = url;
        document.body.appendChild(tmp);
        tmp.select();
        document.execCommand('copy');
        tmp.remove();
      }
      showToast('Link da sala copiado!', 'success');
    } catch (_) {
      showToast(`ID da sala: ${currentRoomId}`, 'info');
    }
  });
}

// Banner de desbloqueio de áudio remoto
const audioUnlockBanner = document.getElementById('audio-unlock-banner');
if (audioUnlockBanner) {
  audioUnlockBanner.addEventListener('click', unlockAllRemoteAudio);
}

// Verificar se sala tem senha ao digitar ID (para mostrar botão de recuperação)
document.getElementById('join-room-id').addEventListener('input', checkShowForgotButton);
document.getElementById('join-room-id').addEventListener('blur', checkShowForgotButton);

// Modal Esqueci a Senha
document.getElementById('btn-forgot-password').addEventListener('click', () => openForgotModal());
document.getElementById('btn-forgot-cancel').addEventListener('click', closeForgotModal);
document.getElementById('btn-forgot-confirm').addEventListener('click', submitForgotPassword);
document.getElementById('modal-forgot').addEventListener('click', (e) => {
  if (e.target === document.getElementById('modal-forgot')) closeForgotModal();
});
document.getElementById('forgot-confirm-password').addEventListener('keypress', e => { if (e.key === 'Enter') submitForgotPassword(); });
document.getElementById('forgot-new-password').addEventListener('keypress', e => { if (e.key === 'Enter') document.getElementById('forgot-confirm-password').focus(); });

document.getElementById('btn-share-screen').addEventListener('click', () => {
  if (!supportsScreenShare()) {
    showToast('No celular use a Câmera para transmitir 📹', 'info');
    return;
  }
  if (isScreenSharing) {
    stopScreenShare();
  } else {
    startScreenShare();
  }
});
document.getElementById('btn-camera').addEventListener('click', () => {
  if (isCameraOn) {
    stopCamera();
  } else {
    startCamera();
  }
});
document.getElementById('btn-mic').addEventListener('click', toggleMic);
document.getElementById('btn-audio').addEventListener('click', toggleAudio);
document.getElementById('btn-leave').addEventListener('click', () => leaveRoom(true));
document.getElementById('btn-delete-room').addEventListener('click', deleteRoom);
document.getElementById('btn-toggle-participants').addEventListener('click', () => {
  document.getElementById('participants-panel').classList.toggle('hidden');
});

// Fechar painel pelo botão X interno
const btnClosePanel = document.getElementById('btn-close-participants');
if (btnClosePanel) {
  btnClosePanel.addEventListener('click', () => {
    document.getElementById('participants-panel').classList.add('hidden');
  });
}

// Botão X do modal de senha
const btnForgotCancelX = document.getElementById('btn-forgot-cancel-x');
if (btnForgotCancelX) btnForgotCancelX.addEventListener('click', closeForgotModal);

// Clique direito em vídeo = menu de volume (não o menu nativo do browser)
document.addEventListener('contextmenu', e => {
  const tile = e.target.closest && e.target.closest('.stream-tile');
  if (tile && tile.dataset.peerId && tile.dataset.peerId !== myId) {
    e.preventDefault();
    showTileVolumeMenu(e.clientX, e.clientY, tile.dataset.peerId);
  } else if (e.target.tagName === 'VIDEO') {
    e.preventDefault();
  }
});

// ==================== MENU DE VOLUME (clique direito / long-press) ====================

function attachTileVolumeControls(tile, peerId) {
  if (!tile || !peerId || peerId === myId) return;
  if (tile.dataset.volBound) return;
  tile.dataset.volBound = '1';

  // Long-press no mobile (~450ms)
  let pressTimer = null;
  let startX = 0, startY = 0;
  const startPress = (x, y) => {
    startX = x; startY = y;
    pressTimer = setTimeout(() => {
      pressTimer = null;
      showTileVolumeMenu(x, y, peerId);
    }, 450);
  };
  const cancelPress = () => {
    if (pressTimer) { clearTimeout(pressTimer); pressTimer = null; }
  };

  tile.addEventListener('touchstart', e => {
    if (e.touches.length !== 1) return;
    const t = e.touches[0];
    startPress(t.clientX, t.clientY);
  }, { passive: true });
  tile.addEventListener('touchmove', e => {
    if (!pressTimer || !e.touches[0]) return;
    const t = e.touches[0];
    if (Math.abs(t.clientX - startX) > 12 || Math.abs(t.clientY - startY) > 12) cancelPress();
  }, { passive: true });
  tile.addEventListener('touchend', cancelPress);
  tile.addEventListener('touchcancel', cancelPress);
}

function hideTileVolumeMenu() {
  if (tileContextMenuEl) {
    tileContextMenuEl.remove();
    tileContextMenuEl = null;
  }
}

function showTileVolumeMenu(x, y, peerId) {
  hideTileVolumeMenu();
  if (!peerId || peerId === myId) return;

  const p = participants.get(peerId);
  const name = (p && p.name) || 'Transmissão';
  const vol = getPeerVolume(peerId);
  const pct = Math.round(vol * 100);

  const menu = document.createElement('div');
  menu.className = 'tile-volume-menu';
  menu.innerHTML = `
    <div class="tvm-title">🔊 ${escapeHtml(name)}</div>
    <div class="tvm-row">
      <button type="button" class="tvm-btn" data-act="mute">${vol <= 0 ? '🔊 Ativar som' : '🔇 Silenciar'}</button>
    </div>
    <div class="tvm-slider-row">
      <span class="tvm-label">Volume</span>
      <input type="range" class="tvm-slider" min="0" max="100" value="${pct}" aria-label="Volume">
      <span class="tvm-pct">${pct}%</span>
    </div>
    <div class="tvm-row tvm-presets">
      <button type="button" class="tvm-btn tvm-sm" data-vol="25">25%</button>
      <button type="button" class="tvm-btn tvm-sm" data-vol="50">50%</button>
      <button type="button" class="tvm-btn tvm-sm" data-vol="75">75%</button>
      <button type="button" class="tvm-btn tvm-sm" data-vol="100">100%</button>
    </div>
    <div class="tvm-hint">Clique direito ou segure no tile</div>
  `;

  document.body.appendChild(menu);
  tileContextMenuEl = menu;

  // Posicionar dentro da viewport
  const rect = menu.getBoundingClientRect();
  let left = x;
  let top = y;
  if (left + rect.width > window.innerWidth - 8) left = window.innerWidth - rect.width - 8;
  if (top + rect.height > window.innerHeight - 8) top = window.innerHeight - rect.height - 8;
  if (left < 8) left = 8;
  if (top < 8) top = 8;
  menu.style.left = left + 'px';
  menu.style.top = top + 'px';

  const slider = menu.querySelector('.tvm-slider');
  const pctEl = menu.querySelector('.tvm-pct');
  const muteBtn = menu.querySelector('[data-act="mute"]');

  const updateUI = (v) => {
    const p2 = Math.round(v * 100);
    slider.value = String(p2);
    pctEl.textContent = p2 + '%';
    muteBtn.textContent = v <= 0 ? '🔊 Ativar som' : '🔇 Silenciar';
  };

  slider.addEventListener('input', () => {
    const v = Number(slider.value) / 100;
    setPeerVolume(peerId, v);
    updateUI(v);
  });

  muteBtn.addEventListener('click', () => {
    const next = getPeerVolume(peerId) <= 0 ? 1 : 0;
    setPeerVolume(peerId, next);
    updateUI(next);
    showToast(next <= 0 ? `Som de ${name} silenciado` : `Som de ${name} ativado`, 'info');
  });

  menu.querySelectorAll('[data-vol]').forEach(btn => {
    btn.addEventListener('click', () => {
      const v = Number(btn.dataset.vol) / 100;
      setPeerVolume(peerId, v);
      updateUI(v);
    });
  });

  // Fechar ao clicar fora
  const onDoc = (ev) => {
    if (menu.contains(ev.target)) return;
    hideTileVolumeMenu();
    document.removeEventListener('pointerdown', onDoc, true);
  };
  setTimeout(() => document.addEventListener('pointerdown', onDoc, true), 0);
}

// ==================== SAIR AO FECHAR / RECARREGAR ====================

// beforeunload: sair ao fechar aba/janela
window.addEventListener('beforeunload', () => {
  if (currentRoomId && socket) {
    stopAllMedia();
    socket.emit('leave-room');
  }
});

// pagehide: fallback para iOS — só sair se NÃO for cache (persisted=false)
// persisted=true = apenas minimizou/trocou de app → NÃO sair da sala
window.addEventListener('pagehide', (e) => {
  if (e.persisted) return; // Minimizou — manter na sala
  if (currentRoomId && socket) {
    stopAllMedia();
    socket.emit('leave-room');
  }
});

// visibilitychange: NÃO sair ao minimizar/background — apenas reconectar se preciso
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && currentRoomId && socket && !socket.connected) {
    // Voltou ao app e perdeu conexão — tentar reconectar
    connectSocket();
  }
});

// ==================== SISTEMA DE TEMAS ====================

const THEMES = [
  { id: 'dark',      name: 'Dark'      },
  { id: 'amoled',    name: 'AMOLED'    },
  { id: 'light',     name: 'Light'     },
  { id: 'cyberpunk', name: 'Cyberpunk' },
  { id: 'ocean',     name: 'Ocean'     },
  { id: 'forest',    name: 'Forest'    },
  { id: 'ruby',      name: 'Ruby'      },
  { id: 'synthwave', name: 'Synthwave' }
];

let currentTheme = 'dark';

function applyTheme(themeId) {
  const valid = THEMES.find(t => t.id === themeId);
  if (!valid) themeId = 'dark';
  currentTheme = themeId;

  // Aplicar data-theme no html para as variáveis CSS funcionarem
  document.documentElement.setAttribute('data-theme', themeId);

  // Atualizar meta theme-color conforme o tema
  const themeColors = {
    dark:      '#0d0d14', amoled:    '#000000',
    light:     '#f1f5f9', cyberpunk: '#0a0010',
    ocean:     '#030d1a', forest:    '#060f08',
    ruby:      '#0f0508', synthwave: '#0d0521'
  };
  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) metaTheme.setAttribute('content', themeColors[themeId] || '#0d0d14');

  // Salvar preferência
  try { localStorage.setItem('mc_theme', themeId); } catch (_) {}

  // Marcar card ativo no modal
  document.querySelectorAll('.theme-card').forEach(card => {
    card.classList.toggle('active', card.dataset.themeId === themeId);
  });
}

function loadTheme() {
  try {
    const saved = localStorage.getItem('mc_theme');
    return saved || 'dark';
  } catch (_) { return 'dark'; }
}

function openThemeModal() {
  // Atualizar estado ativo dos cards antes de abrir
  document.querySelectorAll('.theme-card').forEach(card => {
    card.classList.toggle('active', card.dataset.themeId === currentTheme);
  });
  document.getElementById('modal-themes').classList.remove('hidden');
}

function closeThemeModal() {
  document.getElementById('modal-themes').classList.add('hidden');
}

// Event listeners para cards de tema
document.querySelectorAll('.theme-card').forEach(card => {
  card.addEventListener('click', () => {
    applyTheme(card.dataset.themeId);
  });
});

// Botões para abrir o modal (lobby e sala)
document.getElementById('btn-theme-lobby').addEventListener('click', openThemeModal);
document.getElementById('btn-theme-room').addEventListener('click', openThemeModal);
document.getElementById('btn-themes-close').addEventListener('click', closeThemeModal);

// Fechar ao clicar fora
document.getElementById('modal-themes').addEventListener('click', e => {
  if (e.target === document.getElementById('modal-themes')) closeThemeModal();
});

// ==================== CHAT ====================

function setupChatListeners() {
  socket.on('chat-message', (msg) => {
    addChatMessage(msg);
    // Som de mensagem (não toca para a própria msg se quiser — toca para todas)
    if (msg.id !== myId) playSound('message');
    if (!chatOpen) {
      chatUnread++;
      const badge = document.getElementById('chat-badge');
      badge.textContent = chatUnread > 99 ? '99+' : chatUnread;
      badge.classList.remove('hidden');
      showToast(`💬 ${msg.name}: ${msg.text.slice(0, 40)}${msg.text.length > 40 ? '...' : ''}`, 'info');
    }
  });
}

function addChatMessage(msg) {
  const container = document.getElementById('chat-messages');
  if (!container) return;
  const isMe = msg.id === myId;
  const col  = nameColor(msg.name);
  const time = new Date(msg.time).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
  const init = nameInitial(msg.name);
  // Preferir foto da msg; se for eu, fallback para loadPhoto()
  let photo = msg.photoUrl || '';
  if (isMe && !photo) photo = loadPhoto() || '';
  if (!isMe && !photo) {
    const p = participants.get(msg.id);
    if (p && p.photoUrl) photo = p.photoUrl;
  }

  const div = document.createElement('div');
  div.className = `chat-msg${isMe ? ' own' : ''}`;

  const body = document.createElement('div');
  body.className = 'chat-msg-body';
  body.innerHTML = `
      <div class="chat-msg-header">
        <span class="chat-msg-name"></span>
        <span class="chat-msg-time">${time}</span>
      </div>
      <div class="chat-msg-text"></div>`;
  body.querySelector('.chat-msg-name').textContent = msg.name || '';
  body.querySelector('.chat-msg-text').textContent = msg.text || '';

  const av = document.createElement('div');
  av.className = 'chat-msg-avatar';
  applyAvatarTo(av, msg.name || '?', photo);

  div.appendChild(av);
  div.appendChild(body);
  container.appendChild(div);
  container.scrollTop = container.scrollHeight;
}

function sendChatMessage() {
  const input = document.getElementById('chat-input');
  const text  = sanitizeUserText(input.value, 500);
  if (!text || !socket || !currentRoomId) return;
  socket.emit('chat-message', { text });
  input.value = '';
  input.focus();
}

function toggleChat() {
  const panel = document.getElementById('chat-panel');
  chatOpen = !chatOpen;
  panel.classList.toggle('hidden', !chatOpen);

  if (chatOpen) {
    // Zerar badge
    chatUnread = 0;
    document.getElementById('chat-badge').classList.add('hidden');
    // Focar input
    setTimeout(() => document.getElementById('chat-input').focus(), 100);
    // Scroll para baixo
    const msgs = document.getElementById('chat-messages');
    msgs.scrollTop = msgs.scrollHeight;
  }
}

document.getElementById('btn-chat').addEventListener('click', toggleChat);
document.getElementById('btn-close-chat').addEventListener('click', () => {
  chatOpen = false;
  document.getElementById('chat-panel').classList.add('hidden');
});
document.getElementById('btn-chat-send').addEventListener('click', sendChatMessage);
document.getElementById('chat-input').addEventListener('keypress', e => {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendChatMessage(); }
});

// ==================== FLIP CÂMERA (mobile) ====================

async function flipCamera() {
  if (!isCameraOn || !cameraStream) return;
  currentFacingMode = currentFacingMode === 'user' ? 'environment' : 'user';

  try {
    cameraStream.getTracks().forEach(t => { t.onended = null; t.stop(); });

    const q = QUALITY_PRESETS[streamQuality] || QUALITY_PRESETS.high;
    cameraStream = await navigator.mediaDevices.getUserMedia(buildCameraConstraints(q));
    const newVideoTrack = cameraStream.getVideoTracks()[0];
    if (newVideoTrack) {
      try { newVideoTrack.contentHint = 'motion'; } catch (_) {}
      await resetCameraZoom(newVideoTrack);
      newVideoTrack.onended = () => { if (isCameraOn) stopCamera(); };
    }

    replaceVideoInAllPeers(getCurrentVideoTrack() || newVideoTrack);
    updateSelfPreview();
    showToast(`Câmera ${currentFacingMode === 'user' ? 'frontal' : 'traseira'} ativada`, 'success');
  } catch (err) {
    console.error('flipCamera:', err);
    showToast('Não foi possível virar a câmera', 'error');
    currentFacingMode = currentFacingMode === 'user' ? 'environment' : 'user';
  }
}

document.getElementById('btn-flip-camera').addEventListener('click', flipCamera);

// ==================== QUALIDADE DE TRANSMISSÃO ====================

const QUALITY_PRESETS = {
  ultra:  { width: 1920, height: 1080, camWidth: 1920, camHeight: 1080, frameRate: 60, bitrate: 5000000, scale: 1,    degradation: 'maintain-resolution' },
  high:   { width: 1920, height: 1080, camWidth: 1280, camHeight: 720,  frameRate: 30, bitrate: 3000000, scale: 1,    degradation: 'maintain-resolution' },
  medium: { width: 1280, height: 720,  camWidth: 960,  camHeight: 540,  frameRate: 24, bitrate: 1200000, scale: 1.5,  degradation: 'balanced' },
  low:    { width: 854,  height: 480,  camWidth: 640,  camHeight: 360,  frameRate: 15, bitrate:  380000, scale: 2,    degradation: 'maintain-framerate' }
};

async function applyQualityToActiveStreams(qualityKey) {
  const q = QUALITY_PRESETS[qualityKey];
  if (!q) return;

  // 1) Ajustar captura da TELA diretamente (resolução + FPS reais)
  if (isScreenSharing && screenStream) {
    const vt = screenStream.getVideoTracks()[0];
    if (vt && typeof vt.applyConstraints === 'function') {
      try {
        await vt.applyConstraints({
          width: { ideal: q.width, max: q.width },
          height: { ideal: q.height, max: q.height },
          frameRate: { ideal: q.frameRate, max: q.frameRate }
        });
      } catch (_) {
        try {
          await vt.applyConstraints({ frameRate: { ideal: q.frameRate, max: q.frameRate } });
        } catch (__) {}
      }
    }
    // Redimensionar compositor se tela + câmera ativos
    if (isCameraOn && compositeCanvas && compositeStream) {
      const settings = vt ? vt.getSettings() : {};
      const srcW = settings.width || q.width;
      const srcH = settings.height || q.height;
      const ratio = srcW / Math.max(1, srcH);
      const targetH = Math.min(srcH, q.height);
      compositeCanvas.height = Math.max(240, targetH);
      compositeCanvas.width = Math.max(320, Math.round(targetH * ratio));
      startCompositeLoop();
    }
  }

  // 2) Ajustar captura da CÂMERA diretamente
  if (isCameraOn && cameraStream) {
    const ct = cameraStream.getVideoTracks()[0];
    if (ct && typeof ct.applyConstraints === 'function') {
      try {
        await ct.applyConstraints({
          width: { ideal: q.camWidth },
          height: { ideal: q.camHeight },
          frameRate: { ideal: q.frameRate }
        });
        await resetCameraZoom(ct);
      } catch (_) {}
    }
  }

  // 3) Atualizar parâmetros WebRTC (bitrate + fps + scale) para todos os peers
  for (const [, entry] of peers) {
    if (!entry.pc) continue;
    const vs = findSenderByKind(entry.pc, entry, 'video');
    if (vs && vs.track) {
      await optimizeVideoSenderWithPreset(vs, q);
    }
  }
}

document.getElementById('quality-select').addEventListener('change', async (e) => {
  streamQuality = e.target.value;
  try { localStorage.setItem('mc_quality', streamQuality); } catch (_) {}

  await applyQualityToActiveStreams(streamQuality);
  const label = e.target.options[e.target.selectedIndex] ? e.target.options[e.target.selectedIndex].text : streamQuality;
  if (isScreenSharing || isCameraOn) {
    showToast(`Qualidade alterada: ${label}`, 'success');
  } else {
    showToast(`Qualidade padrão: ${label}`, 'info');
  }
});

async function optimizeVideoSenderWithPreset(sender, q) {
  if (!sender || typeof sender.getParameters !== 'function') return;
  const n = Math.max(1, peers.size);
  let br = q.bitrate || 2500000;
  if (n > 2) br = Math.round(br / Math.sqrt(n / 2));

  const trySet = async (mutateFn) => {
    const params = sender.getParameters();
    if (!params.encodings || !params.encodings.length) params.encodings = [{}];
    mutateFn(params);
    await sender.setParameters(params);
  };

  try {
    await trySet((params) => {
      params.encodings[0].maxBitrate = br;
      params.encodings[0].maxFramerate = q.frameRate || 30;
      params.encodings[0].scaleResolutionDownBy = (q.scale && q.scale > 1) ? q.scale : 1;
      params.degradationPreference = isScreenSharing ? (q.degradation || 'maintain-resolution') : 'balanced';
    });
  } catch (_) {
    // Fallback sem degradationPreference e com scale inteiro (evita rejeição silenciosa em alguns browsers)
    try {
      await trySet((params) => {
        params.encodings[0].maxBitrate = br;
        params.encodings[0].maxFramerate = q.frameRate || 30;
        params.encodings[0].scaleResolutionDownBy = (q.scale && q.scale >= 2) ? 2 : 1;
      });
    } catch (__) {
      try {
        await trySet((params) => {
          params.encodings[0].maxBitrate = br;
        });
      } catch (___) {}
    }
  }
}

// ==================== INIT ====================

(function init() {
  // Aplicar tema salvo ANTES de tudo (evita flash de tema errado)
  applyTheme(loadTheme());

  // Restaurar qualidade salva
  try {
    const savedQ = localStorage.getItem('mc_quality');
    if (savedQ && QUALITY_PRESETS[savedQ]) {
      streamQuality = savedQ;
      const sel = document.getElementById('quality-select');
      if (sel) sel.value = savedQ;
    }
  } catch (_) {}

  const saved = loadName();
  if (saved) {
    const el = document.getElementById('global-username');
    if (el) el.value = saved;
  }
  updateTermsUI();
  showProfileView();

  // Carregar servidores ICE/TURN atualizados em paralelo
  loadIceConfig();

  // Verificar link direto ?room=ABC123
  let roomFromUrl = '';
  try {
    const params = new URLSearchParams(location.search);
    roomFromUrl = sanitizeUserText((params.get('room') || '').toUpperCase(), 12);
    if (roomFromUrl) {
      const joinInput = document.getElementById('join-room-id');
      if (joinInput) joinInput.value = roomFromUrl;
    }
  } catch (_) {}

  connectSocket().then((ok) => {
    if (ok) {
      fetchRooms();
      if (roomFromUrl) {
        checkShowForgotButton();
        const joinSec = document.getElementById('section-join');
        if (joinSec) joinSec.scrollIntoView({ behavior: 'smooth', block: 'center' });
        showToast(`Sala ${roomFromUrl} preenchida. Clique em Entrar!`, 'info');
      }
    }
  });

  // Navegação lateral do lobby arena
  document.querySelectorAll('.arena-nav-item[data-scroll]').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.arena-nav-item[data-scroll]').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      const id = btn.getAttribute('data-scroll');
      const el = document.getElementById(id);
      if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  });

  // Service worker (PWA)
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }
})();
