import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CONVERSATION_EVENTS,
  buildKnownPhoneIndex,
  classifyConversationMessage,
  evaluateConversationMessage,
  extractExplicitScheduleDate,
  isKnownLeadPhone,
  normalizeBrazilianPhone,
  prepareHistoryConversationEvents,
} from '../src/conversationClassifier.js';
import { CrmClient } from '../src/crmClient.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(__dirname, '../src');

test('Classificador determinístico cobre todos os eventos do Adendo sem chutar datas relativas', () => {
  const refIso = '2026-12-19T14:00:00.000Z';

  const reply = classifyConversationMessage({
    text: 'Oi Vagner, tudo bem? Tenho interesse sim!',
    direction: 'lead',
    timestamp: refIso,
  });
  assert.equal(reply.eventType, CONVERSATION_EVENTS.LEAD_RESPONDEU);

  const outbound = classifyConversationMessage({
    text: 'Bom dia! Vi seu cadastro no Viva Azul, prefere lote para construir ou investir?',
    direction: 'vagner',
    timestamp: refIso,
  });
  assert.equal(outbound.eventType, CONVERSATION_EVENTS.CONTATO_VAGNER);

  const sim = classifyConversationMessage({
    text: 'Consegue fazer uma simulação de entrada e parcelas para mim?',
    direction: 'lead',
    timestamp: refIso,
  });
  assert.equal(sim.eventType, CONVERSATION_EVENTS.PEDIU_SIMULACAO);

  // Visita com data e hora explícita em America/Sao_Paulo -> preenche scheduleDate
  const visitExplicit = classifyConversationMessage({
    text: 'Podemos agendar uma visita dia 23/12 às 10h30 para conhecer o terreno?',
    direction: 'lead',
    timestamp: refIso,
  });
  assert.equal(visitExplicit.eventType, CONVERSATION_EVENTS.INTERESSE_VISITA);
  assert.equal(visitExplicit.suggestedScheduleDate, '2026-12-23T10:30');
  assert.equal(visitExplicit.confidence, 'high');

  // Regra 7 do Adendo: "amanhã às 10h30" não vira scheduleDate chutado; vai para revisão
  const visitRelative = classifyConversationMessage({
    text: 'Podemos agendar uma visita amanhã às 10h30?',
    direction: 'lead',
    timestamp: refIso,
  });
  assert.equal(visitRelative.eventType, CONVERSATION_EVENTS.INTERESSE_VISITA);
  assert.equal(visitRelative.suggestedScheduleDate, null);
  assert.equal(visitRelative.confidence, 'low');

  // Visita cancelada / remarcada
  const visitCanceled = classifyConversationMessage({
    text: 'Oi Vagner, vou precisar cancelar a visita de hoje',
    direction: 'lead',
    timestamp: refIso,
  });
  assert.equal(visitCanceled.eventType, CONVERSATION_EVENTS.VISITA_CANCELADA_REMARCADA);
  assert.equal(visitCanceled.suggestedScheduleDate, null);

  const visitRescheduledExplicit = classifyConversationMessage({
    text: 'Preciso remarcar a visita para dia 26/12 às 15h',
    direction: 'lead',
    timestamp: refIso,
  });
  assert.equal(visitRescheduledExplicit.eventType, CONVERSATION_EVENTS.VISITA_CANCELADA_REMARCADA);
  assert.equal(visitRescheduledExplicit.suggestedScheduleDate, '2026-12-26T15:00');

  // Enviou documentos / pré-análise
  const docs = classifyConversationMessage({
    text: 'Acabei de enviar os documentos e comprovante de renda para a pré-análise',
    direction: 'lead',
    timestamp: refIso,
  });
  assert.equal(docs.eventType, CONVERSATION_EVENTS.ENVIOU_DOCUMENTOS_PRE_ANALISE);

  // Comprou / fechou conosco vs comprou em outro empreendimento
  const boughtWon = classifyConversationMessage({
    text: 'Assinei o contrato e paguei o sinal hoje, fechei o lote com você!',
    direction: 'lead',
    timestamp: refIso,
  });
  assert.equal(boughtWon.eventType, CONVERSATION_EVENTS.COMPROU_FECHOU);

  const boughtElsewhere = classifyConversationMessage({
    text: 'Obrigado mas já comprei outro terreno em outra cidade',
    direction: 'lead',
    timestamp: refIso,
  });
  assert.equal(boughtElsewhere.eventType, CONVERSATION_EVENTS.CONVERSA_ENCERRADA_SEM_AVANCO);

  // Número errado / não é o lead
  const wrongNumber = classifyConversationMessage({
    text: 'Número errado, não cadastrei em nada não',
    direction: 'lead',
    timestamp: refIso,
  });
  assert.equal(wrongNumber.eventType, CONVERSATION_EVENTS.NUMERO_ERRADO_NAO_E_LEAD);

  // Pediu retorno em data certa explícita (vira ano corretamente em America/Sao_Paulo) vs relativa
  const callbackExplicit = classifyConversationMessage({
    text: 'Pode me chamar dia 10/01 às 14h que resolvo',
    direction: 'lead',
    timestamp: refIso,
  });
  assert.equal(callbackExplicit.eventType, CONVERSATION_EVENTS.PEDIU_RETORNO_DATA_CERTA);
  assert.equal(callbackExplicit.suggestedReturnDate, '2027-01-10');
  assert.equal(callbackExplicit.suggestedScheduleDate, '2027-01-10T14:00');

  const callbackRelative = classifyConversationMessage({
    text: 'Pode me chamar semana que vem que conversamos',
    direction: 'lead',
    timestamp: refIso,
  });
  assert.equal(callbackRelative.eventType, CONVERSATION_EVENTS.PEDIU_RETORNO_DATA_CERTA);
  assert.equal(callbackRelative.suggestedReturnDate, null);
  assert.equal(callbackRelative.confidence, 'low');

  // Objeção sem data -> pediu_para_pensar sem chute de data
  const think = classifyConversationMessage({
    text: 'Vou conversar com minha esposa e pensar melhor',
    direction: 'lead',
    timestamp: refIso,
  });
  assert.equal(think.eventType, CONVERSATION_EVENTS.PEDIU_PARA_PENSAR);
  assert.equal(think.suggestedReturnDate, null);

  // Opt-out
  const optOut = classifyConversationMessage({
    text: 'Por favor não me mande mais mensagens, tire meu número da lista',
    direction: 'lead',
    timestamp: refIso,
  });
  assert.equal(optOut.eventType, CONVERSATION_EVENTS.NAO_CONTATAR);

  // Mídia / símbolo / conflito -> indefinido
  const audio = classifyConversationMessage({
    text: '',
    direction: 'lead',
    isMediaWithoutText: true,
    timestamp: refIso,
  });
  assert.equal(audio.eventType, CONVERSATION_EVENTS.INDEFINIDO);

  const symbol = classifyConversationMessage({
    text: '👍',
    direction: 'lead',
    timestamp: refIso,
  });
  assert.equal(symbol.eventType, CONVERSATION_EVENTS.INDEFINIDO);

  const conflict = classifyConversationMessage({
    text: 'Sem interesse mas me manda uma simulação de parcelas',
    direction: 'lead',
    timestamp: refIso,
  });
  assert.equal(conflict.eventType, CONVERSATION_EVENTS.INDEFINIDO);
});

test('Normalização de telefone casa variações +55, DDD e 9o dígito e valida datas inválidas', () => {
  const index = buildKnownPhoneIndex(['19991234567', '(11) 98888-7777']);

  const withDdi = normalizeBrazilianPhone('+55 (19) 99123-4567');
  assert.equal(withDdi.national, '19991234567');
  assert.equal(isKnownLeadPhone(withDdi, index), true);

  const eightDigits = normalizeBrazilianPhone('19 9123-4567');
  assert.equal(isKnownLeadPhone(eightDigits, index), true);

  const otherDdd = normalizeBrazilianPhone('21 99123-4567');
  assert.equal(isKnownLeadPhone(otherDdd, index), false);

  assert.equal(extractExplicitScheduleDate('Combinado para 23/12 às 15h', '2026-12-19T12:00:00Z'), '2026-12-23T15:00');
  assert.equal(extractExplicitScheduleDate('Dia 31/02 às 15h', '2026-12-19T12:00:00Z'), null);
  assert.equal(extractExplicitScheduleDate('Amanhã às 15h', '2026-12-19T12:00:00Z'), null);
});

test('evaluateConversationMessage trata áudio/figurinha/mídia como "lead respondeu (áudio/mídia)" e ignora não-leads', async () => {
  const nowMs = Date.parse('2026-12-19T15:00:00.000Z');
  const knownPhoneIndex = buildKnownPhoneIndex(['19 99777-1122']);

  const unknown = await evaluateConversationMessage(
    {
      key: { remoteJid: '5519990009999@s.whatsapp.net', fromMe: false, id: 'm-unknown' },
      messageTimestamp: Math.floor(nowMs / 1000),
      message: { conversation: 'Oi, quero informações' },
    },
    { knownPhoneIndex, nowMs }
  );
  assert.equal(unknown.eligible, false);
  assert.equal(unknown.reason, 'unknown_phone');

  const group = await evaluateConversationMessage(
    {
      key: { remoteJid: '1203639999@g.us', fromMe: false, id: 'm-group' },
      messageTimestamp: Math.floor(nowMs / 1000),
      message: { conversation: 'Quero simulação' },
    },
    { knownPhoneIndex, nowMs }
  );
  assert.equal(group.eligible, false);
  assert.equal(group.reason, 'group_chat');

  const brunaIndex = buildKnownPhoneIndex(['19 99777-1122', '19 99167-3634']);
  const brunaMsg = await evaluateConversationMessage(
    {
      key: { remoteJid: '5519991673634@s.whatsapp.net', fromMe: false, id: 'm-bruna' },
      messageTimestamp: Math.floor(nowMs / 1000),
      message: { conversation: 'Bom dia Vagner' },
    },
    { knownPhoneIndex: brunaIndex, brunaPhone: '5519991673634', nowMs }
  );
  assert.equal(brunaMsg.eligible, false);
  assert.equal(brunaMsg.reason, 'bruna_sdr_number');

  const audioKnown = await evaluateConversationMessage(
    {
      key: { remoteJid: '5519997771122@s.whatsapp.net', fromMe: false, id: 'm-audio' },
      messageTimestamp: Math.floor(nowMs / 1000),
      message: { audioMessage: { seconds: 12, ptt: true, url: 'https://mmg.whatsapp.net/secret' } },
    },
    { knownPhoneIndex, nowMs }
  );
  assert.equal(audioKnown.eligible, true);
  assert.equal(audioKnown.payload.eventType, CONVERSATION_EVENTS.INDEFINIDO);
  assert.equal(audioKnown.payload.excerpt, 'lead respondeu (áudio/mídia)');
  assert.equal(JSON.stringify(audioKnown.payload).includes('mmg.whatsapp.net'), false);

  const stickerKnown = await evaluateConversationMessage(
    {
      key: { remoteJid: '5519997771122@s.whatsapp.net', fromMe: false, id: 'm-sticker' },
      messageTimestamp: Math.floor(nowMs / 1000),
      message: { stickerMessage: { url: 'https://mmg.whatsapp.net/sticker' } },
    },
    { knownPhoneIndex, nowMs }
  );
  assert.equal(stickerKnown.eligible, true);
  assert.equal(stickerKnown.payload.eventType, CONVERSATION_EVENTS.INDEFINIDO);
  assert.equal(stickerKnown.payload.excerpt, 'lead respondeu (áudio/mídia)');
});

test('prepareHistoryConversationEvents lê histórico > 30 dias para leads conhecidos, ordena conversa mais recente primeiro e fatia em lotes', async () => {
  const knownPhoneIndex = buildKnownPhoneIndex(['19 99111-1111', '19 99222-2222']);
  const ts = (iso) => Math.floor(Date.parse(iso) / 1000);

  const historyMessages = [
    // Conversa antiga (Outubro/Setembro > 60 dias atrás) - Lead 1
    {
      key: { remoteJid: '5519991111111@s.whatsapp.net', fromMe: false, id: 'h-l1-old' },
      messageTimestamp: ts('2026-09-10T12:00:00Z'),
      message: { conversation: 'Quero uma simulação de parcelas' },
    },
    // Desconhecido -> deve sumir completamente
    {
      key: { remoteJid: '5519998887777@s.whatsapp.net', fromMe: false, id: 'h-unknown' },
      messageTimestamp: ts('2026-12-19T12:00:00Z'),
      message: { conversation: 'Oi pai, tudo bem?' },
    },
    // Conversa mais recente no topo - Lead 2 (teve evento em Outubro e em Dezembro)
    {
      key: { remoteJid: '5519992222222@s.whatsapp.net', fromMe: false, id: 'h-l2-oct' },
      messageTimestamp: ts('2026-10-05T12:00:00Z'),
      message: { conversation: 'Qual o valor de entrada?' },
    },
    {
      key: { remoteJid: '5519992222222@s.whatsapp.net', fromMe: false, id: 'h-l2-dec' },
      messageTimestamp: ts('2026-12-19T11:00:00Z'),
      message: { conversation: 'Podemos visitar dia 22/12 às 10h?' },
    },
    // Repetição na mesma janela de 6h para Lead 2 deve colapsar localmente
    {
      key: { remoteJid: '5519992222222@s.whatsapp.net', fromMe: false, id: 'h-l2-dec-dup' },
      messageTimestamp: ts('2026-12-19T11:05:00Z'),
      message: { conversation: 'Quero agendar visita dia 22/12 às 10h' },
    },
  ];

  const prepared = await prepareHistoryConversationEvents(historyMessages, {
    knownPhoneIndex,
    batchSize: 2,
  });

  assert.equal(prepared.totalEvents, 3);
  assert.equal(prepared.conversationsCount, 2);
  assert.equal(prepared.batches.length, 2);
  // Conversa mais recente (Lead 2, mantendo a mensagem mais nova da janela) antes de Lead 1
  assert.equal(prepared.events[0].messageId, 'h-l2-dec-dup');
  assert.equal(prepared.events[1].messageId, 'h-l2-oct');
  assert.equal(prepared.events[2].messageId, 'h-l1-old');
  assert.equal(prepared.events[2].source, 'whatsapp_history');
});

test('CrmClient envia lotes de histórico, eventos unitários e busca telefones com dedup local', async () => {
  const calls = [];
  let attempt = 0;

  const client = new CrmClient({
    webhookUrl: 'https://backend.example.com/api/webhooks/azul-sdr',
    webhookSecret: 'segredo-teste-123',
    retryBaseMs: 5,
    maxRetries: 2,
    fetchFn: async (url, init) => {
      calls.push({ url, method: init.method, headers: init.headers, body: init.body });
      if (url.endsWith('/whatsapp-known-phones')) {
        return {
          ok: true,
          status: 200,
          async text() {
            return JSON.stringify({ ok: true, phones: [{ national: '19997771122', ddd: '19', last8: '97771122' }] });
          },
        };
      }
      if (url.endsWith('/whatsapp-events/batch')) {
        return {
          ok: true,
          status: 200,
          async text() {
            return JSON.stringify({ ok: true, processedCount: 1, createdCount: 1, dedupedCount: 0 });
          },
        };
      }
      attempt += 1;
      if (attempt === 1) {
        return {
          ok: false,
          status: 503,
          async text() {
            return JSON.stringify({ error: 'cold start' });
          },
        };
      }
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({ ok: true, action: 'created_suggestion' });
        },
      };
    },
  });

  const phonesRes = await client.fetchKnownPhones();
  assert.equal(phonesRes.phones.length, 1);

  const first = await client.sendConversationEvent({
    phone: '19 99777-1122',
    eventType: 'lead_respondeu',
    excerpt: 'Olá!',
    timestamp: '2026-12-19T14:00:00Z',
    direction: 'lead',
    messageId: 'ev-msg-1',
  });
  assert.equal(first.action, 'created_suggestion');

  const batchRes = await client.sendConversationEventsBatch([
    {
      phone: '19 99777-1122',
      eventType: 'lead_respondeu',
      excerpt: 'Duplicado local',
      timestamp: '2026-12-19T14:00:00Z',
      direction: 'lead',
      messageId: 'ev-msg-1',
    },
    {
      phone: '19 99777-1122',
      eventType: 'pediu_simulacao',
      excerpt: 'Simulação por favor',
      timestamp: '2026-11-10T14:00:00Z',
      direction: 'lead',
      messageId: 'ev-hist-2',
    },
  ]);
  assert.equal(batchRes.createdCount, 1);
  const sentBatchBody = JSON.parse(calls.find((c) => c.url.endsWith('/whatsapp-events/batch')).body);
  assert.equal(sentBatchBody.events.length, 1);
  assert.equal(sentBatchBody.events[0].messageId, 'ev-hist-2');
});

test('Garantia anti-ban e somente leitura: listener nunca chama APIs de envio, leitura ou presença no WhatsApp', async () => {
  const files = (await fs.readdir(SRC_DIR)).filter((f) => f.endsWith('.js'));
  const forbiddenPatterns = [
    /\.sendMessage\s*\(/,
    /\.readMessages\s*\(/,
    /\.sendReadReceipt\s*\(/,
    /\.sendReceipt\s*\(/,
    /\.sendPresenceUpdate\s*\(/,
    /\.chatModify\s*\(/,
    /\.updateProfileStatus\s*\(/,
    /markOnlineOnConnect\s*:\s*true/,
  ];

  for (const file of files) {
    const content = await fs.readFile(path.join(SRC_DIR, file), 'utf8');
    for (const pattern of forbiddenPatterns) {
      assert.equal(
        pattern.test(content),
        false,
        `Padrão proibido ${pattern} encontrado em src/${file}`
      );
    }
  }
});
