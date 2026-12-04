import { extractMessageContent, normalizeMessageContent } from '@whiskeysockets/baileys';

/**
 * Detector passivo para identificar mensagens enviadas pela automação da Azul (Bruna IA SDR).
 * Não envia nenhuma resposta automática; apenas filtra e extrai o texto elegível.
 */

export function stripInvisibleChars(text) {
  return String(text || '')
    .replace(/[\u200e\u200f\u202a-\u202e\ufeff]/g, '')
    .replace(/\r\n?/g, '\n');
}

export function getUnwrappedMessageContent(msg) {
  const raw = msg?.message || {};
  const normalized = normalizeMessageContent(raw) || raw;
  const extracted = extractMessageContent(normalized) || normalized;
  if (extracted?.deviceSentMessage?.message) {
    return extractMessageContent(normalizeMessageContent(extracted.deviceSentMessage.message)) || extracted.deviceSentMessage.message;
  }
  return extracted;
}

function joinNonEmpty(parts) {
  return parts.map((p) => String(p || '').trim()).filter(Boolean).join('\n');
}

export function extractMessageText(msg) {
  const raw = msg?.message;
  if (!raw || typeof raw !== 'object') return '';

  const mc = getUnwrappedMessageContent(msg);
  if (!mc || typeof mc !== 'object') return '';

  if (typeof mc.conversation === 'string' && mc.conversation.trim()) {
    return mc.conversation;
  }
  if (typeof mc.extendedTextMessage?.text === 'string' && mc.extendedTextMessage.text.trim()) {
    return mc.extendedTextMessage.text;
  }
  if (typeof mc.hydratedContentText === 'string' && mc.hydratedContentText.trim()) {
    return mc.hydratedContentText;
  }
  if (typeof mc.buttonsMessage?.contentText === 'string' && mc.buttonsMessage.contentText.trim()) {
    return mc.buttonsMessage.contentText;
  }
  if (mc.interactiveMessage) {
    const im = mc.interactiveMessage;
    const text = joinNonEmpty([im.header?.title, im.header?.subtitle, im.body?.text, im.footer?.text]);
    if (text) return text;
  }
  if (mc.templateMessage) {
    const tpl =
      mc.templateMessage.hydratedFourRowTemplate ||
      mc.templateMessage.hydratedTemplate ||
      mc.templateMessage.fourRowTemplate;
    if (tpl) {
      const text = joinNonEmpty([
        tpl.hydratedTitleText,
        tpl.hydratedContentText,
        tpl.content,
        tpl.hydratedFooterText,
      ]);
      if (text) return text;
    }
  }
  if (mc.listMessage?.description) {
    return joinNonEmpty([mc.listMessage.title, mc.listMessage.description, mc.listMessage.footerText]);
  }
  if (typeof mc.imageMessage?.caption === 'string' && mc.imageMessage.caption.trim()) {
    return mc.imageMessage.caption;
  }
  if (typeof mc.videoMessage?.caption === 'string' && mc.videoMessage.caption.trim()) {
    return mc.videoMessage.caption;
  }
  if (typeof mc.documentMessage?.caption === 'string' && mc.documentMessage.caption.trim()) {
    return mc.documentMessage.caption;
  }

  // Fallback para envelopes futuros da Meta Cloud API (ex.: highlyStructuredMessage / interactive)
  const fallbackTexts = [];
  const visit = (node, depth = 0) => {
    if (!node || typeof node !== 'object' || depth > 5) return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item, depth + 1);
      return;
    }
    for (const [k, v] of Object.entries(node)) {
      if (
        typeof v === 'string' &&
        v.trim() &&
        ['text', 'body', 'contentText', 'hydratedContentText', 'conversation', 'caption', 'title'].includes(k)
      ) {
        fallbackTexts.push(v.trim());
      } else if (v && typeof v === 'object' && k !== 'contextInfo') {
        visit(v, depth + 1);
      }
    }
  };
  visit(raw);
  return fallbackTexts.join('\n');
}

export function describeMessageShape(msg) {
  if (!msg?.message || typeof msg.message !== 'object') {
    return {
      keys: [],
      stubType: msg?.messageStubType ?? null,
      stubParams: msg?.messageStubParameters || [],
    };
  }
  const normalized = normalizeMessageContent(msg.message) || msg.message;
  return {
    keys: Object.keys(normalized).filter((k) => k !== 'messageContextInfo'),
    stubType: msg?.messageStubType ?? null,
    stubParams: msg?.messageStubParameters || [],
  };
}

export function isAzulLeadCandidate(rawText) {
  const clean = stripInvisibleChars(rawText).trim();
  if (!clean) return false;

  const hasName = /(?:^|\n)\*?Nome\*?:\*?\s*\S+/i.test(clean);
  const phoneMatch = clean.match(/(?:^|\n)\*?Telefone\*?:\*?\s*(.+)/i);
  const phoneDigits = phoneMatch ? phoneMatch[1].replace(/\D/g, '') : '';
  if (!hasName || phoneDigits.length < 8) return false;

  const hasAzulSignature =
    /bruna|azul empreendimentos|\*?Empreendimento\*?:\*?|\*?Resumo\*?:\*?|\*?Mensagem del[ea]\*?:/i.test(
      clean
    );

  return hasAzulSignature;
}

/**
 * Inspeciona uma stanza XML/binária bruta `CB:message` do Baileys (sem conteúdo descriptografado)
 * para identificar mensagens descartadas antes de `messages.upsert` (ex.: `msmsg` ou `hosted_unavailable_fanout`).
 */
export function inspectRawMessageStanza(node) {
  const attrs = node?.attrs || {};
  const from = String(attrs.from || '');
  if (!from || from === 'status@broadcast' || from.includes('broadcast') || from.endsWith('@g.us')) {
    return null;
  }

  const children = Array.isArray(node?.content) ? node.content : [];
  const encNode = children.find((c) => c?.tag === 'enc');
  const unavailableNode = children.find((c) => c?.tag === 'unavailable');

  const encType = encNode?.attrs?.type || null;
  const unavailableType = unavailableNode?.attrs?.type || null;
  const shouldRequestPlaceholder =
    unavailableType === 'hosted_unavailable_fanout' ||
    unavailableType === 'bot_unavailable_fanout' ||
    encType === 'msmsg';

  return {
    id: attrs.id || '',
    from,
    participant: attrs.participant || undefined,
    offline: Boolean(attrs.offline),
    encType,
    unavailableType,
    hasUnavailable: Boolean(unavailableNode),
    shouldRequestPlaceholder,
  };
}

function jidUserPart(jid) {
  return String(jid || '').replace(/:.*@/, '@').replace(/@.*/, '').replace(/\D/g, '');
}

function matchesExpectedPhone(msg, expectedPhone) {
  const cleanExpected = String(expectedPhone || '').replace(/\D/g, '');
  if (!cleanExpected) return true;

  const candidateJids = [
    msg?.key?.remoteJid,
    msg?.key?.remoteJidAlt,
    msg?.key?.participant,
    msg?.key?.participantAlt,
  ].filter(Boolean);

  return candidateJids.some((jid) => {
    const digits = jidUserPart(jid);
    if (!digits) return false;
    if (digits.length >= 8 && cleanExpected.length >= 8) {
      return digits.slice(-8) === cleanExpected.slice(-8);
    }
    return digits === cleanExpected;
  });
}

export function normalizeUnixSeconds(ts) {
  if (ts == null) return null;
  if (typeof ts === 'number') return ts;
  if (typeof ts === 'bigint') return Number(ts);
  if (typeof ts === 'object' && typeof ts.toNumber === 'function') return ts.toNumber();
  const parsed = Number(ts);
  return Number.isFinite(parsed) ? parsed : null;
}

export function shouldProcessWaMessage(msg, options = {}) {
  if (!msg?.message || !msg?.key?.remoteJid) {
    return { eligible: false, reason: 'empty_message' };
  }

  const chatId = msg.key.remoteJid;
  if (chatId === 'status@broadcast' || chatId.includes('broadcast')) {
    return { eligible: false, reason: 'broadcast' };
  }
  if (chatId.endsWith('@g.us')) {
    return { eligible: false, reason: 'group_chat' };
  }

  const {
    ownNumber = '',
    ownLid = '',
    brunaPhone = '',
    allowSelfChat = true,
    maxMessageAgeDays = 7,
    nowMs = Date.now(),
  } = options;

  if (msg.key.fromMe) {
    const candidateDigits = [chatId, msg?.key?.remoteJidAlt].filter(Boolean).map(jidUserPart);
    const ownNums = [ownNumber, ownLid].filter(Boolean).map(jidUserPart);
    const isSelfChat = candidateDigits.some((d) => d && ownNums.includes(d));
    if (!allowSelfChat || !isSelfChat) {
      return { eligible: false, reason: 'from_me' };
    }
  } else if (brunaPhone && !matchesExpectedPhone(msg, brunaPhone)) {
    return { eligible: false, reason: 'sender_mismatch' };
  }

  const unixSec = normalizeUnixSeconds(msg.messageTimestamp);
  if (unixSec && maxMessageAgeDays > 0) {
    const ageSeconds = nowMs / 1000 - unixSec;
    if (ageSeconds > maxMessageAgeDays * 86400) {
      return { eligible: false, reason: 'too_old' };
    }
  }

  const body = extractMessageText(msg);
  if (!isAzulLeadCandidate(body)) {
    return { eligible: false, reason: 'not_azul_lead_format' };
  }

  return {
    eligible: true,
    body,
    chatId,
    messageId: msg.key.id || `${chatId}_${unixSec || nowMs}`,
    senderName: msg.pushName || jidUserPart(chatId),
    timestamp: unixSec ? new Date(unixSec * 1000).toISOString() : new Date(nowMs).toISOString(),
  };
}
