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
  const content = msg?.message || {};
  if (content.ephemeralMessage?.message) return content.ephemeralMessage.message;
  if (content.viewOnceMessage?.message) return content.viewOnceMessage.message;
  if (content.viewOnceMessageV2?.message) return content.viewOnceMessageV2.message;
  if (content.documentWithCaptionMessage?.message) return content.documentWithCaptionMessage.message;
  if (content.templateMessage?.hydratedTemplate) return content.templateMessage.hydratedTemplate;
  return content;
}

export function extractMessageText(msg) {
  const mc = getUnwrappedMessageContent(msg);
  if (!mc || typeof mc !== 'object') return '';

  if (typeof mc.conversation === 'string') return mc.conversation;
  if (typeof mc.extendedTextMessage?.text === 'string') return mc.extendedTextMessage.text;
  if (typeof mc.hydratedContentText === 'string') return mc.hydratedContentText;
  if (typeof mc.buttonsMessage?.contentText === 'string') return mc.buttonsMessage.contentText;
  if (typeof mc.listMessage?.description === 'string') return mc.listMessage.description;
  if (typeof mc.imageMessage?.caption === 'string') return mc.imageMessage.caption;
  if (typeof mc.documentMessage?.caption === 'string') return mc.documentMessage.caption;

  return '';
}

export function isAzulLeadCandidate(rawText) {
  const clean = stripInvisibleChars(rawText).trim();
  if (!clean) return false;

  const hasName = /(?:^|\n)\*?Nome:\*?\s*\S+/i.test(clean);
  const phoneMatch = clean.match(/(?:^|\n)\*?Telefone:\*?\s*(.+)/i);
  const phoneDigits = phoneMatch ? phoneMatch[1].replace(/\D/g, '') : '';
  if (!hasName || phoneDigits.length < 8) return false;

  const hasAzulSignature =
    /bruna|azul empreendimentos|\*?Empreendimento:\*?|\*?Resumo:\*?|\*?Mensagem del[ea]:\*?/i.test(
      clean
    );

  return hasAzulSignature;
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
    const chatDigits = jidUserPart(chatId);
    const isSelfChat =
      (ownNumber && chatDigits === jidUserPart(ownNumber)) ||
      (ownLid && chatDigits === jidUserPart(ownLid));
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
