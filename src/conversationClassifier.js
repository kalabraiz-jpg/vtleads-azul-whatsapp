import {
  extractMessageText,
  getUnwrappedMessageContent,
  isAzulLeadCandidate,
  normalizeUnixSeconds,
  stripInvisibleChars,
} from './azulDetector.js';

const MAX_EXCERPT_LENGTH = 220;

export const CONVERSATION_EVENTS = Object.freeze({
  LEAD_RESPONDEU: 'lead_respondeu',
  CONTATO_VAGNER: 'contato_vagner',
  PEDIU_SIMULACAO: 'pediu_simulacao',
  INTERESSE_VISITA: 'interesse_visita',
  VISITA_CANCELADA_REMARCADA: 'visita_cancelada_remarcada',
  ENVIOU_DOCUMENTOS_PRE_ANALISE: 'enviou_documentos_pre_analise',
  COMPROU_FECHOU: 'comprou_fechou',
  NUMERO_ERRADO_NAO_E_LEAD: 'numero_errado_nao_e_lead',
  PEDIU_RETORNO_DATA_CERTA: 'pediu_retorno_data_certa',
  PEDIU_PARA_PENSAR: 'pediu_para_pensar',
  NAO_CONTATAR: 'nao_contatar',
  CONVERSA_ENCERRADA_SEM_AVANCO: 'conversa_encerrada_sem_avanco',
  INDEFINIDO: 'indefinido',
});

const MONTH_MAP = {
  janeiro: 1,
  fevereiro: 2,
  marco: 3,
  março: 3,
  abril: 4,
  maio: 5,
  junho: 6,
  julho: 7,
  agosto: 8,
  setembro: 9,
  outubro: 10,
  novembro: 11,
  dezembro: 12,
};

export function normalizeAuditText(value) {
  try {
    return stripInvisibleChars(value)
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
  } catch {
    return stripInvisibleChars(value).replace(/\s+/g, ' ').trim().toLowerCase();
  }
}

/**
 * Mesma normalização de telefone brasileiro do simulador/webhook (DDI 55, DDD 11-99 e 8/9 dígitos).
 */
export function normalizeBrazilianPhone(rawPhone) {
  if (typeof rawPhone !== 'string' && typeof rawPhone !== 'number') return null;
  const raw = String(rawPhone).trim();
  if (!raw || raw.length > 40) return null;

  let digits = raw.replace(/\D/g, '');
  if (digits.startsWith('55') && (digits.length === 12 || digits.length === 13)) {
    digits = digits.slice(2);
  }

  if (digits.length !== 10 && digits.length !== 11) return null;
  if (/^(\d)\1+$/.test(digits)) return null;

  const dddNum = Number(digits.slice(0, 2));
  if (!Number.isInteger(dddNum) || dddNum < 11 || dddNum > 99) return null;

  if (digits.length === 11 && digits[2] !== '9') return null;

  const ddd = digits.slice(0, 2);
  const local = digits.slice(2);
  const formatted =
    local.length === 9
      ? `${ddd} ${local.slice(0, 5)}-${local.slice(5)}`
      : `${ddd} ${local.slice(0, 4)}-${local.slice(4)}`;

  return {
    national: digits,
    e164Digits: `55${digits}`,
    formatted,
    ddd,
    last8: digits.slice(-8),
  };
}

function jidDigits(jid) {
  return String(jid || '').replace(/:.*@/, '@').replace(/@.*/, '').replace(/\D/g, '');
}

function isPhoneJid(jid) {
  const s = String(jid || '').toLowerCase();
  return s.endsWith('@s.whatsapp.net') || s.endsWith('@c.us');
}

export function buildKnownPhoneIndex(phones = []) {
  const nationals = new Set();
  const dddLast8Set = new Set();

  for (const item of Array.isArray(phones) ? phones : []) {
    const info =
      typeof item === 'string'
        ? normalizeBrazilianPhone(item)
        : normalizeBrazilianPhone(item?.national || item?.phone || item?.e164Digits);
    if (!info) continue;
    nationals.add(info.national);
    dddLast8Set.add(`${info.ddd}:${info.last8}`);
  }

  return { nationals, dddLast8Set, size: nationals.size };
}

export function isKnownLeadPhone(phoneInfo, knownIndex) {
  if (!phoneInfo || !knownIndex) return false;
  if (knownIndex.nationals.has(phoneInfo.national)) return true;
  return knownIndex.dddLast8Set.has(`${phoneInfo.ddd}:${phoneInfo.last8}`);
}

/**
 * Extrai telefone real normalizado a partir dos JIDs do WhatsApp (ou fallback LID -> PN).
 */
export async function extractNormalizedPhoneFromWaMsg(msg, { resolveLidFn } = {}) {
  const candidateJids = [
    msg?.key?.remoteJid,
    msg?.key?.remoteJidAlt,
    msg?.key?.participant,
    msg?.key?.participantAlt,
  ].filter(Boolean);

  for (const jid of candidateJids) {
    if (!isPhoneJid(jid)) continue;
    const normalized = normalizeBrazilianPhone(jidDigits(jid));
    if (normalized) return normalized;
  }

  if (typeof resolveLidFn === 'function') {
    for (const jid of candidateJids) {
      if (!String(jid).toLowerCase().endsWith('@lid')) continue;
      try {
        const pnJid = await resolveLidFn(jid);
        if (pnJid) {
          const normalized = normalizeBrazilianPhone(jidDigits(pnJid));
          if (normalized) return normalized;
        }
      } catch {
        // ignora erro de mapeamento LID e segue seguro
      }
    }
  }

  return null;
}

export function truncateExcerpt(rawText, maxLen = MAX_EXCERPT_LENGTH) {
  const collapsed = stripInvisibleChars(rawText).replace(/\s+/g, ' ').trim();
  if (!collapsed) return '';
  if (collapsed.length <= maxLen) return collapsed;
  return `${collapsed.slice(0, maxLen - 3).trimEnd()}...`;
}

export function inspectMessageMediaAndExcerpt(msg) {
  const mc = getUnwrappedMessageContent(msg);
  if (!mc || typeof mc !== 'object') {
    return { kind: 'empty', excerpt: '', isMediaWithoutText: false, ignoreNoise: true };
  }

  if (mc.protocolMessage || mc.senderKeyDistributionMessage || mc.reactionMessage) {
    return { kind: 'protocol', excerpt: '', isMediaWithoutText: false, ignoreNoise: true };
  }

  const text = extractMessageText(msg);
  const excerpt = truncateExcerpt(text);
  if (excerpt) {
    return { kind: 'text', excerpt, isMediaWithoutText: false, ignoreNoise: false };
  }

  const isFromMe = Boolean(msg?.key?.fromMe);
  if (
    mc.audioMessage ||
    mc.imageMessage ||
    mc.videoMessage ||
    mc.documentMessage ||
    mc.stickerMessage ||
    mc.locationMessage ||
    mc.contactMessage
  ) {
    return {
      kind: mc.audioMessage ? 'audio' : mc.stickerMessage ? 'sticker' : 'media',
      excerpt: isFromMe ? 'vagner enviou (áudio/mídia)' : 'lead respondeu (áudio/mídia)',
      isMediaWithoutText: true,
      ignoreNoise: false,
    };
  }

  return { kind: 'empty_unknown', excerpt: '', isMediaWithoutText: false, ignoreNoise: true };
}

function toBrazilDateParts(dateInput) {
  const date =
    dateInput instanceof Date && !Number.isNaN(dateInput.getTime())
      ? dateInput
      : new Date(dateInput || Date.now());
  const valid = Number.isNaN(date.getTime()) ? new Date() : date;

  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(valid);

  const pick = (t) => parts.find((p) => p.type === t)?.value;
  return {
    year: Number(pick('year')),
    month: Number(pick('month')),
    day: Number(pick('day')),
    date: valid,
  };
}

/**
 * Extrai somente data (e hora opcional) explícita e válida em America/Sao_Paulo.
 * Nunca converte termos relativos ("amanhã", "semana que vem", dia da semana) em data chutada.
 */
export function extractExplicitDateFromText(rawText, referenceIso) {
  const norm = normalizeAuditText(rawText);
  if (!norm) return null;

  const ref = toBrazilDateParts(referenceIso);
  let targetYear = null;
  let targetMonth = null;
  let targetDay = null;
  let hasExplicitYear = false;

  const numericMatch = norm.match(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/);
  if (numericMatch) {
    targetDay = Number(numericMatch[1]);
    targetMonth = Number(numericMatch[2]);
    if (numericMatch[3]) {
      const y = Number(numericMatch[3]);
      targetYear = y < 100 ? 2000 + y : y;
      hasExplicitYear = true;
    } else {
      targetYear = ref.year;
    }
  } else {
    const monthNameMatch = norm.match(
      /\b(\d{1,2})\s+de\s+(janeiro|fevereiro|mar[cç]o|abril|maio|junho|julho|agosto|setembro|outubro|novembro|dezembro)(?:\s+de\s+(\d{4}))?\b/
    );
    if (!monthNameMatch) return null;
    targetDay = Number(monthNameMatch[1]);
    targetMonth = MONTH_MAP[monthNameMatch[2]] || null;
    if (monthNameMatch[3]) {
      targetYear = Number(monthNameMatch[3]);
      hasExplicitYear = true;
    } else {
      targetYear = ref.year;
    }
  }

  if (!targetMonth || targetMonth < 1 || targetMonth > 12 || targetDay < 1 || targetDay > 31) {
    return null;
  }

  if (!hasExplicitYear) {
    const refOrdinal = ref.month * 31 + ref.day;
    const tgtOrdinal = targetMonth * 31 + targetDay;
    if (tgtOrdinal < refOrdinal - 60) {
      targetYear = ref.year + 1;
    }
  }

  const checkUtc = new Date(Date.UTC(targetYear, targetMonth - 1, targetDay));
  if (
    checkUtc.getUTCFullYear() !== targetYear ||
    checkUtc.getUTCMonth() + 1 !== targetMonth ||
    checkUtc.getUTCDate() !== targetDay
  ) {
    return null;
  }

  const pad = (n) => String(n).padStart(2, '0');
  const dateOnly = `${targetYear}-${pad(targetMonth)}-${pad(targetDay)}`;

  let dateTime = null;
  const timeMatch = norm.match(/\b(?:[aà]s?\s*)?(\d{1,2})\s*(?:h|:)\s*(\d{2})?\b/);
  if (timeMatch) {
    const hour = Number(timeMatch[1]);
    const minute = timeMatch[2] ? Number(timeMatch[2]) : 0;
    if (Number.isInteger(hour) && hour >= 7 && hour <= 21 && minute >= 0 && minute <= 59) {
      dateTime = `${dateOnly}T${pad(hour)}:${pad(minute)}`;
    }
  }

  return { dateOnly, dateTime };
}

export function extractExplicitScheduleDate(rawText, referenceIso) {
  return extractExplicitDateFromText(rawText, referenceIso)?.dateTime || null;
}

const RULE_RELATIVE_DATE =
  /\b(?:amanh[aã]|hoje|depois\s+de\s+amanh[aã]|semana\s+que\s+vem|pr[oó]xima\s+semana|m[eê]s\s+que\s+vem|pr[oó]ximo\s+m[eê]s|daqui\s+(?:a\s+)?\d+\s+dias?|segunda(?:-feira)?|ter[cç]a(?:-feira)?|quarta(?:-feira)?|quinta(?:-feira)?|sexta(?:-feira)?|s[aá]bado|domingo)\b/;

const RULE_OPT_OUT =
  /\b(?:n[aã]o\s+(?:me\s+)?mand[ae]|par[ae]\s+de\s+(?:mandar|chamar|enviar)|n[aã]o\s+quero\s+mais\s+(?:contato|mensagem|mensagens)|tir[ae]\s+meu\s+n[uú]mero|remov[ae]\s+(?:meu\s+)?(?:contato|n[uú]mero)|sair\s+da\s+lista|me\s+esquec[ae]|vou\s+bloquear)\b/;

const RULE_WRONG_NUMBER =
  /\b(?:n[uú]mero\s+errado|telefone\s+errado|foi\s+engano|pessoa\s+errada|n[aã]o\s+sou\s+(?:essa|esse|o|a)\s+|n[aã]o\s+cadastrei|nunca\s+pedi|n[aã]o\s+pedi\s+(?:informa[cç][aã]o|contato|nada)|n[aã]o\s+tenho\s+cadastro|n[aã]o\s+fui\s+eu)\b/;

const RULE_BOUGHT_ELSEWHERE =
  /\b(?:comprei\s+(?:outro|outra|em\s+outro|com\s+outro)|fechei\s+(?:outro|outra|com\s+outro)|fui\s+para\s+outro|outro\s+(?:loteamento|terreno|empreendimento|corretor)|outra\s+(?:construtora|imobili[aá]ria))\b/;

const RULE_COMPROU_FECHOU =
  /\b(?:assinei\s+(?:o\s+)?contrato|assinamos\s+(?:o\s+)?contrato|contrato\s+assinado|fechei\s+(?:o\s+lote|a\s+compra|com\s+voc[eê]|hoje|o\s+terreno)|fechamos\s+(?:o\s+lote|a\s+compra|com\s+voc[eê]|o\s+terreno)|paguei\s+(?:a\s+entrada|o\s+sinal)|entrada\s+paga|sinal\s+pago|boleto\s+(?:da\s+entrada|do\s+sinal)\s+pago|compramos\s+(?:o\s+lote|com\s+voc[eê]))\b/;

const RULE_CLOSED_NO_ADVANCE =
  /\b(?:desisti(?:mos)?|n[aã]o\s+vou\s+querer|n[aã]o\s+(?:tenho|temos)\s+(?:mais\s+)?interesse|sem\s+interesse|n[aã]o\s+procuro\s+mais|n[aã]o\s+estou\s+(?:mais\s+)?procurando)\b/;

const RULE_DOCS_PRE_ANALYSIS =
  /\b(?:mandei\s+(?:os\s+|a\s+)?(?:documentos?|docs?|rg|cpf|comprovante|holerite)|enviei\s+(?:os\s+|a\s+)?(?:documentos?|docs?|rg|cpf|comprovante|holerite|ficha)|segue(?:m)?\s+(?:os\s+)?(?:documentos?|rg|cpf|holerite|comprovante)|pr[eé]-?an[aá]lise|an[aá]lise\s+de\s+cr[eé]dito|documenta[cç][aã]o\s+(?:enviada|completa|pronta)|holerite|comprovante\s+de\s+(?:renda|resid[eê]ncia|endere[cç]o)|certid[aã]o\s+de\s+casamento)\b/;

const RULE_VISIT_CANCEL_RESCHEDULE =
  /\b(?:cancelar\s+(?:a\s+)?visita|desmarcar(?:\s+a\s+visita)?|remarcar(?:\s+(?:a\s+)?visita)?|reagendar(?:\s+(?:a\s+)?visita)?|adiar\s+(?:a\s+)?visita|trocar\s+(?:o\s+dia|a\s+data|o\s+hor[aá]rio)\s+da\s+visita|n[aã]o\s+(?:vou|posso|consigo|d[aá]\s+para)\s+(?:ir\s+)?(?:na\s+visita|visitar|hoje|amanh[aã]))\b/;

const RULE_VISIT =
  /\b(?:visit(?:a|ar|amos)|conhecer\s+(?:o\s+)?(?:loteamento|terreno|plant[aã]o|pessoalmente)|agendar|marcar\s+(?:um\s+)?hor[aá]rio|podemos\s+ir|ir\s+a[ií]|ver\s+(?:o\s+)?lote|loteamento\s+pessoalmente)\b/;

const RULE_VISIT_CONFIRM_WITH_TIME =
  /\b(?:confirmo|combinado|fechado\s+(?:pra|para)|pode\s+ser)\b.*\b(?:amanh[aã]|hoje|s[aá]bado|domingo|segunda|ter[cç]a|quarta|quinta|sexta|\d{1,2}\/\d{1,2}|\d{1,2}h|\d{1,2}:\d{2})\b/;

const RULE_SIMULATION =
  /\b(?:simula[cç][aã]o|simular|simulado|pre[cç]o|valor(?:es)?|quanto\s+custa|quanto\s+fica|parcela(?:s|mento)?|entrada|sinal|condi[cç][oõ]es|financiamento|tabela|metragem|m2|mensa(?:l|is))\b/;

const RULE_EXPLICIT_CALLBACK =
  /\b(?:me\s+(?:chama|chame|retorna|retorne|liga|ligue|manda|mande)|volta\s+a\s+falar|pode\s+(?:me\s+)?chamar|falar\s+comigo|retornar|te\s+falo|te\s+aviso|retorno\s+(?:dia|em))\b/;

const RULE_THINK_OBJECTION =
  /\b(?:vou\s+pensar|preciso\s+pensar|pensar\s+(?:um\s+pouco|melhor)|analisar|conversar\s+com\s+(?:a\s+)?(?:esposa|marido|mulher|fam[ií]lia|s[oó]cio)|falar\s+com\s+(?:minha|meu)|m[eê]s\s+que\s+vem|semana\s+que\s+vem|mais\s+(?:pra|para)\s+frente|por\s+enquanto\s+(?:n[aã]o|est[aá]\s+dif[ií]cil)|est[aá]\s+(?:apertado|caro|puxado)|agora\s+n[aã]o\s+d[aá]|depois\s+te\s+(?:aviso|retorno|chamo))\b/;

/**
 * Classifica o evento da mensagem de forma determinística e auditável.
 */
export function classifyConversationMessage({
  text = '',
  direction = 'lead',
  isMediaWithoutText = false,
  timestamp = new Date().toISOString(),
} = {}) {
  const norm = normalizeAuditText(text);

  if (isMediaWithoutText || !norm) {
    return {
      eventType: CONVERSATION_EVENTS.INDEFINIDO,
      confidence: 'low',
      matchedRule: isMediaWithoutText ? 'media_without_transcription' : 'empty_text',
      suggestedScheduleDate: null,
      suggestedReturnDate: null,
    };
  }

  const lettersCount = (norm.match(/[a-z]/g) || []).length;
  if (lettersCount < 2) {
    return {
      eventType: CONVERSATION_EVENTS.INDEFINIDO,
      confidence: 'low',
      matchedRule: 'ambiguous_symbol_or_short',
      suggestedScheduleDate: null,
      suggestedReturnDate: null,
    };
  }

  if (direction === 'vagner') {
    return {
      eventType: CONVERSATION_EVENTS.CONTATO_VAGNER,
      confidence: 'high',
      matchedRule: 'outbound_vagner_message',
      suggestedScheduleDate: null,
      suggestedReturnDate: null,
    };
  }

  const hasOptOut = RULE_OPT_OUT.test(norm);
  const hasWrongNumber = RULE_WRONG_NUMBER.test(norm);
  const hasBoughtElsewhere = RULE_BOUGHT_ELSEWHERE.test(norm);
  const hasClosedNoAdvance = hasBoughtElsewhere || RULE_CLOSED_NO_ADVANCE.test(norm);
  const hasClosedWon = !hasBoughtElsewhere && RULE_COMPROU_FECHOU.test(norm);
  const hasDocs = RULE_DOCS_PRE_ANALYSIS.test(norm);
  const hasVisitCancelReschedule = RULE_VISIT_CANCEL_RESCHEDULE.test(norm);
  const hasVisitInterest =
    !hasVisitCancelReschedule &&
    (RULE_VISIT.test(norm) || RULE_VISIT_CONFIRM_WITH_TIME.test(norm)) &&
    !/\bn[aã]o\s+(?:quero|posso|vou|consigo)\s+(?:ir\s+)?(?:visit|agendar|conhecer)\b/.test(norm);
  const hasSimulation = RULE_SIMULATION.test(norm);
  const hasThink = RULE_THINK_OBJECTION.test(norm);
  const hasCallback = RULE_EXPLICIT_CALLBACK.test(norm);

  const hasNegative = hasOptOut || hasWrongNumber || hasClosedNoAdvance;
  const hasPositiveAdvance = hasClosedWon || hasDocs || hasVisitInterest || hasSimulation;

  if (hasNegative && hasPositiveAdvance) {
    return {
      eventType: CONVERSATION_EVENTS.INDEFINIDO,
      confidence: 'low',
      matchedRule: 'conflicting_positive_negative_signals',
      suggestedScheduleDate: null,
      suggestedReturnDate: null,
    };
  }

  if (hasOptOut) {
    return {
      eventType: CONVERSATION_EVENTS.NAO_CONTATAR,
      confidence: 'high',
      matchedRule: 'lead_opt_out',
      suggestedScheduleDate: null,
      suggestedReturnDate: null,
    };
  }

  if (hasWrongNumber) {
    return {
      eventType: CONVERSATION_EVENTS.NUMERO_ERRADO_NAO_E_LEAD,
      confidence: 'high',
      matchedRule: 'wrong_number_or_not_lead',
      suggestedScheduleDate: null,
      suggestedReturnDate: null,
    };
  }

  if (hasClosedWon) {
    return {
      eventType: CONVERSATION_EVENTS.COMPROU_FECHOU,
      confidence: 'high',
      matchedRule: 'deal_closed_or_signed',
      suggestedScheduleDate: null,
      suggestedReturnDate: null,
    };
  }

  if (hasClosedNoAdvance) {
    return {
      eventType: CONVERSATION_EVENTS.CONVERSA_ENCERRADA_SEM_AVANCO,
      confidence: 'high',
      matchedRule: hasBoughtElsewhere ? 'bought_elsewhere' : 'lead_closed_no_advance',
      suggestedScheduleDate: null,
      suggestedReturnDate: null,
    };
  }

  if (hasDocs) {
    return {
      eventType: CONVERSATION_EVENTS.ENVIOU_DOCUMENTOS_PRE_ANALISE,
      confidence: 'high',
      matchedRule: 'sent_documents_or_pre_analysis',
      suggestedScheduleDate: null,
      suggestedReturnDate: null,
    };
  }

  const explicitDt = extractExplicitDateFromText(text, timestamp);
  const hasRelativeHint = RULE_RELATIVE_DATE.test(norm);

  if (hasVisitCancelReschedule) {
    return {
      eventType: CONVERSATION_EVENTS.VISITA_CANCELADA_REMARCADA,
      confidence: !explicitDt && hasRelativeHint ? 'low' : 'high',
      matchedRule: explicitDt?.dateTime
        ? 'visit_rescheduled_explicit_datetime'
        : hasRelativeHint
          ? 'visit_reschedule_relative_date_needs_review'
          : 'visit_canceled_or_rescheduled',
      suggestedScheduleDate: explicitDt?.dateTime || null,
      suggestedReturnDate: explicitDt?.dateTime ? null : explicitDt?.dateOnly || null,
    };
  }

  if (hasVisitInterest) {
    return {
      eventType: CONVERSATION_EVENTS.INTERESSE_VISITA,
      confidence: explicitDt?.dateTime ? 'high' : hasRelativeHint ? 'low' : 'medium',
      matchedRule: explicitDt?.dateTime
        ? 'visit_with_explicit_datetime'
        : hasRelativeHint
          ? 'visit_relative_date_needs_review'
          : 'visit_interest',
      suggestedScheduleDate: explicitDt?.dateTime || null,
      suggestedReturnDate: null,
    };
  }

  if (hasSimulation) {
    return {
      eventType: CONVERSATION_EVENTS.PEDIU_SIMULACAO,
      confidence: 'high',
      matchedRule: 'requested_simulation_or_terms',
      suggestedScheduleDate: null,
      suggestedReturnDate: null,
    };
  }

  if ((hasCallback && (explicitDt || hasRelativeHint)) || (hasThink && explicitDt)) {
    return {
      eventType: CONVERSATION_EVENTS.PEDIU_RETORNO_DATA_CERTA,
      confidence: explicitDt ? 'high' : 'low',
      matchedRule: explicitDt
        ? 'callback_with_explicit_date'
        : 'callback_relative_date_needs_review',
      suggestedScheduleDate: explicitDt?.dateTime || null,
      suggestedReturnDate: explicitDt?.dateOnly || null,
    };
  }

  if (hasThink) {
    return {
      eventType: CONVERSATION_EVENTS.PEDIU_PARA_PENSAR,
      confidence: 'high',
      matchedRule: 'asked_to_think_or_objection',
      suggestedScheduleDate: null,
      suggestedReturnDate: null,
    };
  }

  return {
    eventType: CONVERSATION_EVENTS.LEAD_RESPONDEU,
    confidence: lettersCount >= 4 ? 'high' : 'medium',
    matchedRule: 'general_lead_reply',
    suggestedScheduleDate: null,
    suggestedReturnDate: null,
  };
}

/**
 * Avalia se uma DM comum pertence a um lead conhecido e gera o evento mínimo somente leitura.
 */
export async function evaluateConversationMessage(msg, options = {}) {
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
    maxMessageAgeDays = 7,
    nowMs = Date.now(),
    knownPhoneIndex = null,
    resolveLidFn = null,
    source = 'whatsapp_listener',
  } = options;

  const ownDigits = [ownNumber, ownLid].filter(Boolean).map(jidDigits).filter(Boolean);
  const chatDigits = [chatId, msg?.key?.remoteJidAlt].filter(Boolean).map(jidDigits).filter(Boolean);
  const isSelfChat = chatDigits.some((d) => ownDigits.includes(d));
  if (isSelfChat) {
    return { eligible: false, reason: 'self_chat' };
  }

  const unixSec = normalizeUnixSeconds(msg.messageTimestamp);
  if (unixSec && maxMessageAgeDays > 0) {
    const ageSeconds = nowMs / 1000 - unixSec;
    if (ageSeconds > maxMessageAgeDays * 86400) {
      return { eligible: false, reason: 'too_old' };
    }
  }

  const mediaInfo = inspectMessageMediaAndExcerpt(msg);
  if (mediaInfo.ignoreNoise) {
    return { eligible: false, reason: 'protocol_or_noise' };
  }

  const rawText = extractMessageText(msg);
  if (rawText && isAzulLeadCandidate(rawText)) {
    return { eligible: false, reason: 'azul_sdr_candidate' };
  }

  const phoneInfo = await extractNormalizedPhoneFromWaMsg(msg, { resolveLidFn });
  if (!phoneInfo) {
    return { eligible: false, reason: 'no_valid_phone' };
  }

  if (brunaPhone) {
    const brunaNormalized = normalizeBrazilianPhone(brunaPhone);
    if (
      brunaNormalized &&
      (brunaNormalized.national === phoneInfo.national ||
        (brunaNormalized.ddd === phoneInfo.ddd && brunaNormalized.last8 === phoneInfo.last8))
    ) {
      return { eligible: false, reason: 'bruna_sdr_number' };
    }
  }

  if (!isKnownLeadPhone(phoneInfo, knownPhoneIndex)) {
    return { eligible: false, reason: 'unknown_phone' };
  }

  const direction = msg.key.fromMe ? 'vagner' : 'lead';
  const timestamp = unixSec ? new Date(unixSec * 1000).toISOString() : new Date(nowMs).toISOString();
  const classification = classifyConversationMessage({
    text: rawText,
    direction,
    isMediaWithoutText: mediaInfo.isMediaWithoutText,
    timestamp,
  });

  return {
    eligible: true,
    payload: {
      phone: phoneInfo.formatted,
      eventType: classification.eventType,
      excerpt: mediaInfo.excerpt,
      timestamp,
      direction,
      source,
      messageId: msg.key.id || `${phoneInfo.national}_${unixSec || nowMs}`,
      confidence: classification.confidence,
      matchedRule: classification.matchedRule,
      suggestedScheduleDate: classification.suggestedScheduleDate,
      suggestedReturnDate: classification.suggestedReturnDate,
    },
  };
}

/**
 * Seleciona e organiza o máximo de histórico disponível para leads conhecidos (sem limite de 30 dias),
 * priorizando conversas mais recentes primeiro e colapsando eventos idênticos dentro da mesma janela de 6h.
 */
export async function prepareHistoryConversationEvents(messages = [], options = {}) {
  const {
    batchSize = 25,
    windowMinutes = 360,
    ...evalOptions
  } = options;

  const sortedMessages = [...(Array.isArray(messages) ? messages : [])].sort((a, b) => {
    const tsA = normalizeUnixSeconds(a?.messageTimestamp) || 0;
    const tsB = normalizeUnixSeconds(b?.messageTimestamp) || 0;
    return tsB - tsA;
  });

  const latestChatTsByPhone = new Map();
  const seenWindowKeys = new Set();
  const selected = [];

  for (const msg of sortedMessages) {
    const res = await evaluateConversationMessage(msg, {
      ...evalOptions,
      maxMessageAgeDays: 0,
      source: 'whatsapp_history',
    });
    if (!res.eligible) continue;

    const { payload } = res;
    const phoneDigits = payload.phone.replace(/\D/g, '');
    const tsMs = Date.parse(payload.timestamp) || 0;

    if (!latestChatTsByPhone.has(phoneDigits) || tsMs > latestChatTsByPhone.get(phoneDigits)) {
      latestChatTsByPhone.set(phoneDigits, tsMs);
    }

    const bucket = Math.floor(tsMs / (windowMinutes * 60000));
    const windowKey = `${phoneDigits}:${payload.eventType}:w${bucket}`;
    if (seenWindowKeys.has(windowKey)) {
      continue;
    }
    seenWindowKeys.add(windowKey);
    selected.push(payload);
  }

  selected.sort((a, b) => {
    const chatTsA = latestChatTsByPhone.get(a.phone.replace(/\D/g, '')) || 0;
    const chatTsB = latestChatTsByPhone.get(b.phone.replace(/\D/g, '')) || 0;
    if (chatTsB !== chatTsA) return chatTsB - chatTsA;
    return Date.parse(b.timestamp) - Date.parse(a.timestamp);
  });

  const size = Math.max(1, Math.min(100, Number(batchSize) || 25));
  const batches = [];
  for (let i = 0; i < selected.length; i += size) {
    batches.push(selected.slice(i, i + size));
  }

  return {
    events: selected,
    batches,
    totalEvents: selected.length,
    conversationsCount: latestChatTsByPhone.size,
  };
}
