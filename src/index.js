import 'dotenv/config';
import express from 'express';
import pino from 'pino';
import { Boom } from '@hapi/boom';
import makeWASocket, {
  DisconnectReason,
  fetchLatestBaileysVersion,
  useMultiFileAuthState,
} from '@whiskeysockets/baileys';
import QRCode from 'qrcode';
import qrcodeTerminal from 'qrcode-terminal';
import { rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';

import { Writable } from 'node:stream';

const require = createRequire(import.meta.url);
const BAILEYS_VERSION = require('@whiskeysockets/baileys/package.json').version;

import {
  describeMessageShape,
  extractMessageText,
  inspectRawMessageStanza,
  isAzulLeadCandidate,
  shouldProcessWaMessage,
} from './azulDetector.js';
import {
  buildKnownPhoneIndex,
  evaluateConversationMessage,
  prepareHistoryConversationEvents,
} from './conversationClassifier.js';
import { CrmClient } from './crmClient.js';
import { usePostgresAuthState } from './postgresAuthState.js';

const PORT = Number(process.env.PORT || 3000);
const VT_LEADS_WEBHOOK_URL =
  process.env.VT_LEADS_WEBHOOK_URL || 'https://backend-mu-opal-62.vercel.app/api/webhooks/azul-sdr';
const VT_LEADS_EVENTS_WEBHOOK_URL = process.env.VT_LEADS_EVENTS_WEBHOOK_URL || '';
const VT_LEADS_KNOWN_PHONES_URL = process.env.VT_LEADS_KNOWN_PHONES_URL || '';
const AZUL_WEBHOOK_SECRET = process.env.AZUL_WEBHOOK_SECRET || '';
const AUTH_STORAGE = (
  process.env.AUTH_STORAGE || (process.env.DATABASE_URL ? 'postgres' : 'file')
).toLowerCase();
const AUTH_SESSION_DIR = path.resolve(process.env.AUTH_SESSION_DIR || './auth_session');
const WA_SESSION_ID = process.env.WA_SESSION_ID || 'vagner-azul-listener';
const DATABASE_URL = process.env.DATABASE_URL || '';
const BRUNA_PHONE = process.env.BRUNA_PHONE || '';
const QR_ACCESS_TOKEN = process.env.QR_ACCESS_TOKEN || '';
const MAX_MESSAGE_AGE_DAYS = Number(process.env.MAX_MESSAGE_AGE_DAYS || 7);
const KNOWN_PHONES_TTL_MS = Math.max(10000, Number(process.env.KNOWN_PHONES_TTL_MS || 60000));
const HISTORY_EVENT_BATCH_SIZE = Math.max(1, Math.min(100, Number(process.env.HISTORY_EVENT_BATCH_SIZE || 25)));

const crmClient = new CrmClient({
  webhookUrl: VT_LEADS_WEBHOOK_URL,
  eventsWebhookUrl: VT_LEADS_EVENTS_WEBHOOK_URL,
  knownPhonesUrl: VT_LEADS_KNOWN_PHONES_URL,
  webhookSecret: AZUL_WEBHOOK_SECRET,
});

const state = {
  connectionState: 'starting',
  qrDataUrl: null,
  lastQrAt: null,
  lastConnectedAt: null,
  lastUpsertAt: null,
  lastCredsUpdateAt: null,
  user: null,
  lastError: null,
  startedAt: new Date(),
  stats: {
    reconnects: 0,
    dmEvents: 0,
    rawDmStanzas: 0,
    statusStanzas: 0,
    receivedCandidates: 0,
    created: 0,
    updated: 0,
    unchanged: 0,
    errors: 0,
    placeholderRequests: 0,
    knownPhonesCount: 0,
    conversationEventsSent: 0,
    conversationDeduped: 0,
    conversationErrors: 0,
    historyBatchesSent: 0,
    historyEventsSent: 0,
  },
  recentEvents: [],
  recentDiagnostics: [],
  recentDisconnects: [],
};

function pushBounded(arr, item, limit = 15) {
  arr.unshift({
    at: new Date().toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' }),
    ...item,
  });
  if (arr.length > limit) arr.pop();
}

function maskJid(jid) {
  const s = String(jid || '');
  const atIdx = s.indexOf('@');
  if (atIdx <= 4) return s;
  const user = s.slice(0, atIdx);
  const server = s.slice(atIdx);
  return `${user.slice(0, 4)}***${user.slice(-4)}${server}`;
}

const logStream = new Writable({
  write(chunk, encoding, callback) {
    process.stdout.write(chunk, encoding);
    try {
      const line = chunk.toString('utf8').trim();
      if (line.startsWith('{')) {
        const parsed = JSON.parse(line);
        const msgText = String(parsed.msg || '');
        if (
          /decrypt|pre-key|stream errored|connection failure|placeholder|retry/i.test(msgText) ||
          parsed.level >= 50
        ) {
          const errDetail = parsed.err?.message || parsed.error?.message || '';
          pushBounded(state.recentDiagnostics, {
            type: 'baileys_log',
            fromMe: false,
            keys: maskJid(parsed.key?.remoteJid || parsed.from || parsed.author || '-'),
            stub: parsed.messageType || null,
            reason: errDetail ? `${msgText}: ${errDetail}` : msgText,
          });
        }
      }
    } catch {
      // ignora linha não-JSON
    }
    callback();
  },
});

const logger = pino({ level: process.env.LOG_LEVEL || 'warn' }, logStream);

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function initAuthStore() {
  if (AUTH_STORAGE === 'postgres') {
    console.log(`🗄️  Usando sessão WhatsApp no PostgreSQL/Supabase (session_id=${WA_SESSION_ID})`);
    return usePostgresAuthState({
      connectionString: DATABASE_URL,
      sessionId: WA_SESSION_ID,
    });
  }

  console.log(`📁 Usando sessão WhatsApp em arquivo local (${AUTH_SESSION_DIR})`);
  const fileAuth = await useMultiFileAuthState(AUTH_SESSION_DIR);
  return {
    ...fileAuth,
    clearSession: async () => {
      await rm(AUTH_SESSION_DIR, { recursive: true, force: true });
    },
    close: async () => {},
  };
}

let activeSock = null;
let authStore = null;
let reconnectTimer = null;
let isStarting = false;
let cachedWaVersion = null;
let lastStateChangeMs = Date.now();
const requestedPlaceholders = new Set();

function rememberPlaceholderId(id) {
  if (!id) return;
  requestedPlaceholders.add(id);
  if (requestedPlaceholders.size > 500) {
    const oldest = requestedPlaceholders.values().next().value;
    requestedPlaceholders.delete(oldest);
  }
}

function scheduleReconnect(delayMs) {
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(() => {
    startWhatsApp().catch((err) => {
      console.error('Falha ao reconectar:', err.message);
      state.lastError = err.message;
      scheduleReconnect(5000);
    });
  }, delayMs);
}

let knownPhoneCache = {
  index: buildKnownPhoneIndex([]),
  fetchedAtMs: 0,
  inFlight: null,
};

function maskPhoneLabel(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  if (digits.length < 8) return '***';
  return `(${digits.slice(0, 2)}) ****-${digits.slice(-4)}`;
}

async function ensureKnownPhoneIndex(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && knownPhoneCache.fetchedAtMs > 0 && now - knownPhoneCache.fetchedAtMs < KNOWN_PHONES_TTL_MS) {
    return knownPhoneCache.index;
  }
  if (knownPhoneCache.inFlight) {
    return knownPhoneCache.inFlight;
  }

  knownPhoneCache.inFlight = (async () => {
    try {
      const data = await crmClient.fetchKnownPhones();
      const index = buildKnownPhoneIndex(Array.isArray(data?.phones) ? data.phones : []);
      knownPhoneCache.index = index;
      knownPhoneCache.fetchedAtMs = Date.now();
      state.stats.knownPhonesCount = index.size;
      return index;
    } catch (err) {
      console.warn('⚠️ Falha ao atualizar cache de telefones conhecidos:', err.message);
      return knownPhoneCache.index;
    } finally {
      knownPhoneCache.inFlight = null;
    }
  })();

  return knownPhoneCache.inFlight;
}

async function resolveLidToPnJid(lidJid) {
  if (!lidJid) return null;
  try {
    return (await activeSock?.signalRepository?.lidMapping?.getPNForLID?.(lidJid)) || null;
  } catch {
    return null;
  }
}

let historySyncChain = Promise.resolve();

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function processHistorySyncMessages(messages, syncType) {
  if (!Array.isArray(messages) || messages.length === 0) return;

  const ownNumber = activeSock?.user?.id || authStore?.state?.creds?.me?.id || '';
  const ownLid = activeSock?.user?.lid || authStore?.state?.creds?.me?.lid || '';
  const knownPhoneIndex = await ensureKnownPhoneIndex(true);
  if (!knownPhoneIndex || knownPhoneIndex.size === 0) {
    return;
  }

  const prepared = await prepareHistoryConversationEvents(messages, {
    ownNumber,
    ownLid,
    brunaPhone: BRUNA_PHONE,
    knownPhoneIndex,
    resolveLidFn: resolveLidToPnJid,
    batchSize: HISTORY_EVENT_BATCH_SIZE,
  });

  if (prepared.batches.length === 0) return;

  console.log(
    `📚 Histórico WA [${syncType ?? 'sync'}]: ${prepared.totalEvents} evento(s) em ${prepared.conversationsCount} conversa(s) conhecida(s), enviando em ${prepared.batches.length} lote(s) (mais recentes primeiro)...`
  );

  for (const batch of prepared.batches) {
    try {
      const res = await crmClient.sendConversationEventsBatch(batch);
      state.stats.historyBatchesSent += 1;
      state.stats.historyEventsSent += Number(res?.createdCount || 0);
      state.stats.conversationDeduped += Number(res?.dedupedCount || 0);
    } catch (err) {
      state.stats.conversationErrors += 1;
      state.lastError = err.message;
      console.error('❌ Erro ao enviar lote de histórico WhatsApp para VT Leads:', err.message);
    }
    await sleepMs(100);
  }
}

async function handleConversationMonitoring(msg, upsertType, { ownNumber, ownLid, shape }) {
  const knownPhoneIndex = await ensureKnownPhoneIndex(false);
  const evaluation = await evaluateConversationMessage(msg, {
    ownNumber,
    ownLid,
    brunaPhone: BRUNA_PHONE,
    maxMessageAgeDays: 0,
    knownPhoneIndex,
    resolveLidFn: resolveLidToPnJid,
  });

  if (!evaluation.eligible) {
    return evaluation;
  }

  const { payload } = evaluation;
  try {
    const result = await crmClient.sendConversationEvent(payload);
    const resultAction = result?.action || 'ok';
    if (resultAction === 'deduped_local' || String(resultAction).startsWith('deduped')) {
      state.stats.conversationDeduped += 1;
    } else {
      state.stats.conversationEventsSent += 1;
    }

    const maskedPhone = maskPhoneLabel(payload.phone);
    console.log(
      `💬 Evento WA [${payload.direction}] ${payload.eventType} (${maskedPhone}) -> ${resultAction}`
    );
    pushBounded(state.recentEvents, {
      action: `wa:${payload.eventType}`,
      name: maskedPhone,
      project: payload.direction,
      detail: resultAction === 'deduped_local' ? '' : resultAction,
    });
    pushBounded(state.recentDiagnostics, {
      type: upsertType,
      fromMe: Boolean(msg.key.fromMe),
      keys: shape.keys.join(', ') || 'text',
      stub: shape.stubType,
      reason: `wa_evento:${payload.eventType}:${resultAction}`,
    });
  } catch (err) {
    state.stats.conversationErrors += 1;
    state.lastError = err.message;
    console.error('❌ Erro ao enviar evento de conversa para VT Leads:', err.message);
  }

  return evaluation;
}

async function handleIncomingMessage(msg, upsertType, { skipNonEligibleDiag = false } = {}) {
  if (!msg?.key?.remoteJid) return;
  const chatId = msg.key.remoteJid;
  if (chatId === 'status@broadcast' || chatId.includes('broadcast') || chatId.endsWith('@g.us')) {
    return;
  }

  const ownNumber = activeSock?.user?.id || authStore?.state?.creds?.me?.id || '';
  const ownLid = activeSock?.user?.lid || authStore?.state?.creds?.me?.lid || '';

  const check = shouldProcessWaMessage(msg, {
    ownNumber,
    ownLid,
    brunaPhone: BRUNA_PHONE,
    allowSelfChat: true,
    maxMessageAgeDays: MAX_MESSAGE_AGE_DAYS,
  });

  if (!skipNonEligibleDiag || check.eligible) {
    state.lastUpsertAt = new Date().toISOString();
    state.stats.dmEvents += 1;
  }

  const shape = describeMessageShape(msg);

  if (!check.eligible) {
    if (skipNonEligibleDiag) return;

    if (!['too_old', 'broadcast', 'group_chat', 'empty_message'].includes(check.reason)) {
      const convResult = await handleConversationMonitoring(msg, upsertType, {
        ownNumber,
        ownLid,
        shape,
      });
      if (convResult?.eligible) {
        return;
      }
    }

    const isForwardedAzulFromMe =
      check.reason === 'from_me' && isAzulLeadCandidate(extractMessageText(msg));
    if (check.reason !== 'from_me' || isForwardedAzulFromMe) {
      const diagReason = isForwardedAzulFromMe ? 'from_me_nao_self_chat' : check.reason;
      const stubDetail = shape.stubParams?.length ? ` [${shape.stubParams.join(', ')}]` : '';
      console.log(
        `[WA DM ignorada] type=${upsertType} reason=${diagReason} keys=${shape.keys.join(',') || 'none'} stub=${shape.stubType ?? '-'}${stubDetail}`
      );
      pushBounded(state.recentDiagnostics, {
        type: upsertType,
        fromMe: Boolean(msg.key.fromMe),
        keys: shape.keys.join(', ') || 'sem_conteudo',
        stub: shape.stubType != null ? `${shape.stubType}${stubDetail}` : null,
        reason: diagReason,
      });
    }
    return;
  }

  state.stats.receivedCandidates += 1;
  console.log(`📩 Ficha Azul SDR detectada (${check.senderName}, type=${upsertType}, keys=${shape.keys.join(',')}): enviando para VT Leads...`);

  try {
    const result = await crmClient.sendAzulMessage({
      message: check.body,
      senderName: check.senderName,
      timestamp: check.timestamp,
      messageId: check.messageId,
    });

    const action = result?.action || 'ok';
    if (action === 'created') {
      state.stats.created += 1;
      ensureKnownPhoneIndex(true).catch(() => {});
    } else if (action === 'updated') {
      state.stats.updated += 1;
    } else if (action === 'unchanged' || action === 'deduped_local') {
      state.stats.unchanged += 1;
    }

    const leadName = result?.lead?.name || check.senderName;
    const leadProject = result?.lead?.project || '-';
    console.log(`✅ VT Leads [${action}]: ${leadName} (${leadProject})`);
    pushBounded(state.recentEvents, { action, name: leadName, project: leadProject });
    pushBounded(state.recentDiagnostics, {
      type: upsertType,
      fromMe: Boolean(msg.key.fromMe),
      keys: shape.keys.join(', ') || 'text',
      stub: shape.stubType,
      reason: `enviado:${action}`,
    });
  } catch (err) {
    state.stats.errors += 1;
    state.lastError = err.message;
    console.error('❌ Erro ao enviar lead para VT Leads:', err.message);
    pushBounded(state.recentEvents, { action: 'error', name: check.senderName, detail: err.message });
  }
}

async function startWhatsApp() {
  if (isStarting) return;
  isStarting = true;

  try {
    if (activeSock) {
      try {
        activeSock.ev.removeAllListeners();
        activeSock.ws?.removeAllListeners?.('CB:message');
        activeSock.ws?.removeAllListeners?.('CB:status');
        await activeSock.end?.();
      } catch {}
      activeSock = null;
    }

    if (!authStore) {
      authStore = await initAuthStore();
    }

    if (!cachedWaVersion) {
      try {
        const latest = await fetchLatestBaileysVersion();
        cachedWaVersion = latest.version;
      } catch (err) {
        console.warn('⚠️ Falha ao buscar versão Baileys, usando padrão:', err.message);
      }
    }

    state.connectionState = 'connecting';
    lastStateChangeMs = Date.now();

    const sock = makeWASocket({
      ...(cachedWaVersion ? { version: cachedWaVersion } : {}),
      auth: authStore.state,
      logger,
      printQRInTerminal: false,
      browser: ['VTLeads Listener', 'Chrome', '120.0'],
      syncFullHistory: false,
      markOnlineOnConnect: false,
      keepAliveIntervalMs: 20000,
      getMessage: async () => undefined,
    });

    activeSock = sock;

    sock.ev.on('creds.update', async (update) => {
      try {
        state.lastCredsUpdateAt = new Date().toISOString();
        const keys = update && typeof update === 'object' ? Object.keys(update) : [];
        if (keys.length > 0) {
          console.log(`[WA creds.update] campos=${keys.join(',')}`);
        }
        await authStore.saveCreds();
      } catch (err) {
        console.error('Erro ao salvar creds do WhatsApp:', err.message);
      }
    });

    sock.ws?.on('CB:status', () => {
      state.stats.statusStanzas += 1;
    });

    sock.ws?.on('CB:message', (node) => {
      try {
        const info = inspectRawMessageStanza(node);
        if (!info) return;
        state.stats.rawDmStanzas += 1;
        if (!info.shouldRequestPlaceholder) return;

        const tagReason =
          info.encType === 'msmsg'
            ? 'raw_msmsg'
            : `raw_unavailable:${info.unavailableType || 'unknown'}`;
        console.warn(
          `[WA stanza ignorável] id=${info.id} from=${maskJid(info.from)} reason=${tagReason} offline=${info.offline}`
        );
        pushBounded(state.recentDiagnostics, {
          type: info.offline ? 'raw_append' : 'raw_notify',
          fromMe: false,
          keys: maskJid(info.from),
          stub: info.encType || info.unavailableType,
          reason: tagReason,
        });

        if (
          info.id &&
          !requestedPlaceholders.has(info.id) &&
          typeof sock.requestPlaceholderResend === 'function'
        ) {
          rememberPlaceholderId(info.id);
          state.stats.placeholderRequests += 1;
          sock
            .requestPlaceholderResend({
              remoteJid: info.from,
              fromMe: false,
              id: info.id,
              ...(info.participant ? { participant: info.participant } : {}),
            })
            .catch((err) => {
              console.warn('Falha ao solicitar placeholder resend manual:', err.message);
            });
        }
      } catch (err) {
        console.warn('Erro ao inspecionar CB:message:', err.message);
      }
    });

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        state.connectionState = 'qr_required';
        lastStateChangeMs = Date.now();
        state.lastQrAt = new Date().toISOString();
        try {
          state.qrDataUrl = await QRCode.toDataURL(qr, { margin: 2, width: 320 });
        } catch (err) {
          console.error('Erro ao gerar imagem QR:', err.message);
        }

        console.log('\n======================================================');
        console.log(' ESCANEIE O QR CODE ABAIXO NO WHATSAPP (Dispositivos conectados)');
        console.log(` Ou abra no navegador: http://localhost:${PORT}/qr`);
        console.log('======================================================\n');
        qrcodeTerminal.generate(qr, { small: true });
      }

      if (connection === 'open') {
        state.connectionState = 'connected';
        lastStateChangeMs = Date.now();
        state.lastConnectedAt = new Date().toISOString();
        state.qrDataUrl = null;
        state.lastError = null;
        state.user = {
          id: sock.user?.id || null,
          lid: sock.user?.lid || authStore?.state?.creds?.me?.lid || null,
          name: sock.user?.name || null,
        };
        console.log(`✅ WhatsApp conectado (somente leitura: Bruna IA SDR + Follow-up)! Usuário: ${sock.user?.id || 'desconhecido'}`);
        ensureKnownPhoneIndex(true).catch(() => {});
      }

      if (connection === 'close') {
        const statusCode = new Boom(lastDisconnect?.error)?.output?.statusCode;
        state.connectionState = 'disconnected';
        lastStateChangeMs = Date.now();
        state.stats.reconnects += 1;
        state.lastError = lastDisconnect?.error?.message || `code ${statusCode || 'unknown'}`;
        pushBounded(state.recentDisconnects, {
          code: statusCode ?? '?',
          reason: state.lastError,
        });

        if (statusCode === DisconnectReason.loggedOut) {
          console.warn('⚠️ Sessão desconectada pelo celular (loggedOut). Limpando sessão para gerar novo QR Code...');
          state.qrDataUrl = null;
          state.user = null;
          try {
            await authStore.clearSession();
          } catch (err) {
            console.error('Erro ao limpar sessão:', err.message);
          }
          authStore = null;
        } else {
          console.log(`↻ Conexão WhatsApp fechada (código ${statusCode || '?'}, motivo: ${state.lastError}). Reconectando...`);
        }

        scheduleReconnect(statusCode === 515 ? 1000 : 4000);
      }
    });

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify' && type !== 'append') return;
      for (const msg of messages) {
        await handleIncomingMessage(msg, type);
      }
    });

    sock.ev.on('messages.update', async (updates) => {
      for (const item of updates) {
        if (item?.update?.message) {
          await handleIncomingMessage({ key: item.key, message: item.update.message }, 'update');
        }
      }
    });

    sock.ev.on('messaging-history.set', async ({ messages, syncType }) => {
      if (!Array.isArray(messages) || messages.length === 0) return;
      for (const msg of messages) {
        await handleIncomingMessage(msg, `history_${syncType ?? 'sync'}`, {
          skipNonEligibleDiag: true,
        });
      }
      historySyncChain = historySyncChain
        .then(() => processHistorySyncMessages(messages, syncType))
        .catch((err) => {
          state.stats.conversationErrors += 1;
          console.error('❌ Falha na fila de histórico WhatsApp:', err.message);
        });
    });
  } catch (err) {
    console.error('❌ Erro ao iniciar conexão WhatsApp:', err.message);
    state.connectionState = 'disconnected';
    state.lastError = err.message;
    scheduleReconnect(5000);
  } finally {
    isStarting = false;
  }
}

// Watchdog: garante que o conector nunca fique preso em connecting/disconnected sem timer ativo
setInterval(() => {
  if (
    ['connecting', 'disconnected'].includes(state.connectionState) &&
    Date.now() - lastStateChangeMs > 120000 &&
    !isStarting
  ) {
    console.warn('⏱️ Watchdog detectou conexão parada; reiniciando socket WhatsApp...');
    scheduleReconnect(500);
  }
}, 60000);

// --- Servidor HTTP para Render /health, UptimeRobot e leitura do QR Code em /qr ---
const app = express();

app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    whatsapp: state.connectionState,
    baileysVersion: BAILEYS_VERSION,
    user: state.user,
    authStorage: AUTH_STORAGE,
    webhookUrl: VT_LEADS_WEBHOOK_URL,
    lastConnectedAt: state.lastConnectedAt,
    lastUpsertAt: state.lastUpsertAt,
    lastCredsUpdateAt: state.lastCredsUpdateAt,
    lastError: state.lastError,
    uptimeSeconds: Math.round((Date.now() - state.startedAt.getTime()) / 1000),
    stats: state.stats,
    recentDisconnects: state.recentDisconnects,
  });
});

function hasValidQrAccess(req) {
  if (!QR_ACCESS_TOKEN) return true;
  const provided = req.query.token || req.headers['x-access-token'];
  return provided === QR_ACCESS_TOKEN;
}

function renderStatusPage(_req, res) {
  if (!hasValidQrAccess(_req)) {
    return res.status(401).send('<h2>Acesso protegido. Informe ?token=... na URL.</h2>');
  }

  const isWaitingQr = state.connectionState === 'qr_required' && state.qrDataUrl;
  const statusBadge =
    state.connectionState === 'connected'
      ? '<span style="color:#059669;font-weight:700;">✅ Conectado (somente leitura: Bruna IA SDR + Follow-up)</span>'
      : isWaitingQr
        ? '<span style="color:#d97706;font-weight:700;">📱 Aguardando leitura do QR Code</span>'
        : `<span style="color:#475569;font-weight:700;">⏳ ${escapeHtml(state.connectionState)}</span>`;

  const eventsHtml = state.recentEvents.length
    ? state.recentEvents
        .map(
          (e) =>
            `<li><code>${escapeHtml(e.at)}</code> — <strong>${escapeHtml(e.action)}</strong>: ${escapeHtml(
              e.name || ''
            )} ${e.project ? `(${escapeHtml(e.project)})` : ''} ${
              e.detail ? `<span style="color:#dc2626">${escapeHtml(e.detail)}</span>` : ''
            }</li>`
        )
        .join('')
    : '<li style="color:#64748b">Nenhum lead capturado desde a última inicialização.</li>';

  const diagnosticsHtml = state.recentDiagnostics.length
    ? state.recentDiagnostics
        .map(
          (d) =>
            `<li><code>${escapeHtml(d.at)}</code> — [${escapeHtml(d.type)}]${
              d.fromMe ? ' [self]' : ''
            } keys=<code>${escapeHtml(
              d.keys
            )}</code> → <strong>${escapeHtml(d.reason)}</strong>${
              d.stub != null ? ` (stub=${escapeHtml(d.stub)})` : ''
            }</li>`
        )
        .join('')
    : '<li style="color:#64748b">Nenhum evento DM recebido ainda após este deploy.</li>';

  const disconnectsHtml = state.recentDisconnects.length
    ? state.recentDisconnects
        .map(
          (dc) =>
            `<li><code>${escapeHtml(dc.at)}</code> — código <strong>${escapeHtml(dc.code)}</strong>: ${escapeHtml(
              dc.reason
            )}</li>`
        )
        .join('')
    : '<li style="color:#64748b">Nenhuma desconexão registrada desde o boot.</li>';

  const autoRefresh = state.connectionState !== 'connected' ? '<meta http-equiv="refresh" content="5">' : '';

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(`<!doctype html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  ${autoRefresh}
  <title>VT Leads — Conector WhatsApp Azul SDR</title>
  <style>
    body { font-family: system-ui, sans-serif; background: #f8fafc; color: #0f172a; margin: 0; padding: 24px; }
    .card { max-width: 620px; margin: 0 auto; background: #fff; border: 1px solid #e2e8f0; border-radius: 16px; padding: 24px; box-shadow: 0 4px 16px rgba(0,0,0,.04); }
    .qr { display: block; margin: 20px auto; border: 8px solid #f1f5f9; border-radius: 12px; }
    ul { padding-left: 18px; font-size: 13px; line-height: 1.6; }
    .meta { font-size: 13px; color: #475569; margin-top: 8px; }
  </style>
</head>
<body>
  <div class="card">
    <h1 style="margin-top:0;font-size:20px;">🤖 VT Leads — Conector Azul SDR</h1>
    <p>Status: ${statusBadge}</p>
    <p class="meta">Armazenamento da sessão: <strong>${escapeHtml(AUTH_STORAGE)}</strong> | Baileys: <strong>v${escapeHtml(BAILEYS_VERSION)}</strong> | Reconexões: <strong>${state.stats.reconnects}</strong> | PDO Resends: <strong>${state.stats.placeholderRequests}</strong><br/>
    Destino CRM: <code>${escapeHtml(VT_LEADS_WEBHOOK_URL)}</code><br/>
    DMs recebidas: <strong>${state.stats.dmEvents}</strong> (stanzas DM: <strong>${state.stats.rawDmStanzas}</strong>, status: <strong>${state.stats.statusStanzas}</strong>) | Criados: <strong>${state.stats.created}</strong> | Atualizados: <strong>${state.stats.updated}</strong> | Ignorados/dup: <strong>${state.stats.unchanged}</strong> | Erros: <strong>${state.stats.errors}</strong></p>
    ${
      isWaitingQr
        ? `<p style="text-align:center;font-weight:600;">Abra o WhatsApp no iPhone → Configurações → Dispositivos conectados → Conectar dispositivo:</p><img class="qr" src="${state.qrDataUrl}" alt="QR Code WhatsApp" />`
        : ''
    }
    ${state.lastError ? `<p style="color:#dc2626;font-size:13px;">Último aviso: ${escapeHtml(state.lastError)}</p>` : ''}
    <h2 style="font-size:15px;margin-top:24px;">Últimos leads processados</h2>
    <ul>${eventsHtml}</ul>
    <h2 style="font-size:15px;margin-top:20px;">Diagnóstico técnico (últimas DMs recebidas)</h2>
    <ul>${diagnosticsHtml}</ul>
    <h2 style="font-size:15px;margin-top:20px;">Histórico de desconexões</h2>
    <ul>${disconnectsHtml}</ul>
  </div>
</body>
</html>`);
}

app.get('/', renderStatusPage);
app.get('/qr', renderStatusPage);

app.listen(PORT, '0.0.0.0', () => {
  console.log(`🌐 Servidor HTTP rodando na porta ${PORT} (/health e /qr)`);
  startWhatsApp().catch((err) => {
    console.error('❌ Erro fatal ao iniciar WhatsApp listener:', err);
    state.lastError = err.message;
  });
});

process.on('SIGINT', async () => {
  clearTimeout(reconnectTimer);
  try {
    activeSock?.end?.();
    await authStore?.close?.();
  } finally {
    process.exit(0);
  }
});
