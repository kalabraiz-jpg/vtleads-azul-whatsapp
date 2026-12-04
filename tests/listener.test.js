import test from 'node:test';
import assert from 'node:assert/strict';

import {
  extractMessageText,
  inspectRawMessageStanza,
  isAzulLeadCandidate,
  shouldProcessWaMessage,
} from '../src/azulDetector.js';
import { CrmClient } from '../src/crmClient.js';
import { usePostgresAuthState } from '../src/postgresAuthState.js';

const SAMPLE_NEW_LEAD = `\u200eOlá, Vagner! Aqui é a Bruna, da Azul Empreendimentos. Tenho um novo lead pra você:

Nome: Cleitinho
Telefone: +55 19 99495-1960
Empreendimento: Jardim das Flores

Resumo: Recebeu localização e simulação padrão.

Ele já sabe que você vai chamar.`;

const SAMPLE_RETURN_LEAD = `Olá, Vagner! Aqui é a Bruna, da Azul Empreendimentos. Um lead que eu te passei voltou a me chamar e precisa de um novo atendimento:

Nome: Helton

Telefone: +55 19 99374-9759

Empreendimento: Jardim das Flores

Mensagem dele: Deu tudo certo`;

test('extractMessageText lê conversation, extendedText, ephemeralMessage, template FourRow e interactiveMessage', () => {
  assert.equal(extractMessageText({ message: { conversation: 'oi' } }), 'oi');
  assert.equal(
    extractMessageText({ message: { extendedTextMessage: { text: 'estendido' } } }),
    'estendido'
  );
  assert.equal(
    extractMessageText({
      message: { ephemeralMessage: { message: { extendedTextMessage: { text: 'efemera' } } } },
    }),
    'efemera'
  );
  assert.equal(
    extractMessageText({
      message: {
        templateMessage: {
          hydratedFourRowTemplate: {
            hydratedContentText: 'Nome: Edson\nTelefone: +55 19 99265-3782',
          },
        },
      },
    }),
    'Nome: Edson\nTelefone: +55 19 99265-3782'
  );
  assert.equal(
    extractMessageText({
      message: {
        interactiveMessage: {
          body: { text: 'Olá, Vagner! Aqui é a Bruna\nNome: Maria\nTelefone: +55 19 99111-2233' },
        },
      },
    }),
    'Olá, Vagner! Aqui é a Bruna\nNome: Maria\nTelefone: +55 19 99111-2233'
  );
});

test('shouldProcessWaMessage aceita fichas da Bruna e ignora grupos, status, conversas comuns e fromMe fora do self-chat', () => {
  const nowSec = Math.floor(Date.now() / 1000);

  const valid = shouldProcessWaMessage({
    key: { id: 'm1', fromMe: false, remoteJid: '5519991673634@s.whatsapp.net' },
    messageTimestamp: nowSec,
    pushName: 'Bruna IA SDR',
    message: { conversation: SAMPLE_NEW_LEAD },
  });
  assert.equal(valid.eligible, true);
  assert.equal(valid.messageId, 'm1');

  const validReturn = shouldProcessWaMessage({
    key: { id: 'm2', fromMe: false, remoteJid: '1234567890@lid', remoteJidAlt: '5519991673634@s.whatsapp.net' },
    messageTimestamp: nowSec,
    pushName: 'Bruna IA SDR',
    message: { extendedTextMessage: { text: SAMPLE_RETURN_LEAD } },
  }, { brunaPhone: '5519991673634' });
  assert.equal(validReturn.eligible, true);

  // Grupo deve ser ignorado
  assert.equal(
    shouldProcessWaMessage({
      key: { id: 'g1', fromMe: false, remoteJid: '1203630000@g.us' },
      messageTimestamp: nowSec,
      message: { conversation: SAMPLE_NEW_LEAD },
    }).eligible,
    false
  );

  // Mensagem comum da esposa/cliente deve ser ignorada
  assert.equal(
    shouldProcessWaMessage({
      key: { id: 'c1', fromMe: false, remoteJid: '5519999999999@s.whatsapp.net' },
      messageTimestamp: nowSec,
      message: { conversation: 'Oi amor, traz pão?' },
    }).eligible,
    false
  );

  // Aviso técnico da Bruna sem ficha deve ser ignorado
  assert.equal(isAzulLeadCandidate('Oi, Vagner! Aqui é a Bruna. Esse número é exclusivo.'), false);

  // fromMe para terceiros deve ser ignorado, mas self-chat encaminhado deve ser aceito
  assert.equal(
    shouldProcessWaMessage(
      {
        key: { id: 'f1', fromMe: true, remoteJid: '5519988887777@s.whatsapp.net' },
        messageTimestamp: nowSec,
        message: { conversation: SAMPLE_NEW_LEAD },
      },
      { ownNumber: '5519911112222@s.whatsapp.net' }
    ).eligible,
    false
  );

  assert.equal(
    shouldProcessWaMessage(
      {
        key: { id: 'f2', fromMe: true, remoteJid: '5519911112222@s.whatsapp.net' },
        messageTimestamp: nowSec,
        message: { conversation: SAMPLE_NEW_LEAD },
      },
      { ownNumber: '5519911112222@s.whatsapp.net' }
    ).eligible,
    true
  );

  assert.equal(
    shouldProcessWaMessage(
      {
        key: {
          id: 'f3',
          fromMe: true,
          remoteJid: '98765432100@lid',
          remoteJidAlt: '5519911112222@s.whatsapp.net',
        },
        messageTimestamp: nowSec,
        message: { conversation: SAMPLE_NEW_LEAD },
      },
      { ownNumber: '5519911112222@s.whatsapp.net' }
    ).eligible,
    true
  );

  // Mensagem muito antiga na sincronização inicial deve ser ignorada
  assert.equal(
    shouldProcessWaMessage(
      {
        key: { id: 'old1', fromMe: false, remoteJid: '5519991673634@s.whatsapp.net' },
        messageTimestamp: nowSec - 10 * 86400,
        message: { conversation: SAMPLE_NEW_LEAD },
      },
      { maxMessageAgeDays: 7 }
    ).eligible,
    false
  );
});

test('CrmClient faz retry em 503, envia secret e deduplica messageId', async () => {
  let calls = 0;
  let capturedHeaders = null;

  const mockFetch = async (_url, opts) => {
    calls += 1;
    capturedHeaders = opts.headers;
    if (calls === 1) {
      return { ok: false, status: 503, text: async () => 'Cold start' };
    }
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ ok: true, action: 'created', lead: { name: 'Cleitinho' } }),
    };
  };

  const client = new CrmClient({
    webhookUrl: 'https://example.test/api/webhooks/azul-sdr',
    webhookSecret: 'segredo-123',
    fetchFn: mockFetch,
    maxRetries: 2,
    retryBaseMs: 5,
  });

  const res1 = await client.sendAzulMessage({
    message: SAMPLE_NEW_LEAD,
    senderName: 'Bruna IA SDR',
    timestamp: '2026-12-02T20:00:00Z',
    messageId: 'msg-123',
  });

  assert.equal(calls, 2);
  assert.equal(capturedHeaders['x-webhook-secret'], 'segredo-123');
  assert.equal(res1.action, 'created');

  // Mesmo messageId não deve chamar fetch de novo
  const res2 = await client.sendAzulMessage({
    message: SAMPLE_NEW_LEAD,
    senderName: 'Bruna IA SDR',
    timestamp: '2026-12-02T20:00:00Z',
    messageId: 'msg-123',
  });
  assert.equal(calls, 2);
  assert.equal(res2.action, 'deduped_local');
});

test('usePostgresAuthState persiste creds, Buffers e signal keys e limpa sessão no logout', async () => {
  const table = new Map();
  const fakePool = {
    async query(sql, params = []) {
      const normalized = sql.trim().toUpperCase();
      if (normalized.startsWith('CREATE TABLE')) return { rows: [] };
      if (normalized.startsWith('SELECT KEY_ID, DATA')) {
        const [sid] = params;
        const rows = [];
        for (const [k, v] of table.entries()) {
          if (k.startsWith(`${sid}::`)) {
            rows.push({ key_id: k.slice(sid.length + 2), data: v });
          }
        }
        return { rows };
      }
      if (normalized.startsWith('INSERT INTO WHATSAPP_AUTH_STATE')) {
        if (Array.isArray(params[1])) {
          const [sid, keyIds, payloads] = params;
          for (let i = 0; i < keyIds.length; i++) {
            table.set(`${sid}::${keyIds[i]}`, payloads[i]);
          }
        } else {
          const [sid, keyId, data] = params;
          table.set(`${sid}::${keyId}`, data);
        }
        return { rows: [] };
      }
      if (normalized.startsWith('DELETE FROM WHATSAPP_AUTH_STATE WHERE SESSION_ID = $1 AND KEY_ID = ANY')) {
        const [sid, keys] = params;
        for (const keyId of keys) table.delete(`${sid}::${keyId}`);
        return { rows: [] };
      }
      if (normalized.startsWith('DELETE FROM WHATSAPP_AUTH_STATE WHERE SESSION_ID = $1')) {
        const [sid] = params;
        for (const k of Array.from(table.keys())) {
          if (k.startsWith(`${sid}::`)) table.delete(k);
        }
        return { rows: [] };
      }
      return { rows: [] };
    },
    async connect() {
      return {
        query: (sql, params) => fakePool.query(sql, params),
        release() {},
      };
    },
    async end() {},
  };

  const store1 = await usePostgresAuthState({ sessionId: 's1', pool: fakePool });
  assert.ok(store1.state.creds.noiseKey);
  await store1.saveCreds();

  const rawKey = Buffer.from('0123456789abcdef', 'utf8');
  await store1.state.keys.set({
    'app-state-sync-key': { k1: { keyData: rawKey } },
    session: { jid1: { rootKey: rawKey }, jid2: { rootKey: rawKey } },
  });
  await store1.state.keys.set({
    session: { jid2: null },
  });

  // Simula reinicialização do container no Render lendo da tabela novamente
  const store2 = await usePostgresAuthState({ sessionId: 's1', pool: fakePool });
  const loadedSync = await store2.state.keys.get('app-state-sync-key', ['k1']);
  assert.ok(loadedSync.k1);
  assert.equal(Buffer.from(loadedSync.k1.keyData).toString('utf8'), '0123456789abcdef');

  const loadedSessions = await store2.state.keys.get('session', ['jid1', 'jid2']);
  assert.ok(Buffer.isBuffer(loadedSessions.jid1.rootKey));
  assert.equal(loadedSessions.jid2, null);

  await store2.clearSession();
  assert.equal(table.size, 0);
});

test('isAzulLeadCandidate aceita negrito com asterisco antes dos dois-pontos (*Nome*:)', () => {
  const msg = `Olá, Vagner! Aqui é a Bruna, da Azul Empreendimentos. Tenho um novo lead pra você:

*Nome*: André
*Telefone*: +55 19 99832-6967
*Empreendimento*: Jardim das Flores
*Resumo*: Quer ver o mapa.`;

  assert.equal(isAzulLeadCandidate(msg), true);
});

test('inspectRawMessageStanza identifica msmsg e hosted_unavailable_fanout em DMs e ignora grupos/status', () => {
  const hostedUnavailable = inspectRawMessageStanza({
    tag: 'message',
    attrs: { id: 'm-hosted', from: '137289367822404@lid', offline: '1' },
    content: [{ tag: 'unavailable', attrs: { type: 'hosted_unavailable_fanout' } }],
  });
  assert.equal(hostedUnavailable.shouldRequestPlaceholder, true);
  assert.equal(hostedUnavailable.unavailableType, 'hosted_unavailable_fanout');
  assert.equal(hostedUnavailable.offline, true);

  const msmsg = inspectRawMessageStanza({
    tag: 'message',
    attrs: { id: 'm-msmsg', from: '137289367822404@lid' },
    content: [{ tag: 'enc', attrs: { type: 'msmsg' } }],
  });
  assert.equal(msmsg.shouldRequestPlaceholder, true);
  assert.equal(msmsg.encType, 'msmsg');

  const normalPkmsg = inspectRawMessageStanza({
    tag: 'message',
    attrs: { id: 'm-ok', from: '137289367822404@lid' },
    content: [{ tag: 'enc', attrs: { type: 'pkmsg' } }],
  });
  assert.equal(normalPkmsg.shouldRequestPlaceholder, false);

  assert.equal(
    inspectRawMessageStanza({
      tag: 'message',
      attrs: { id: 'g-1', from: '1203630000@g.us' },
      content: [{ tag: 'enc', attrs: { type: 'msmsg' } }],
    }),
    null
  );
});

test('shouldProcessWaMessage aceita encaminhamento em self-chat LID (ex.: Edson retorno) e Baileys possui handler CB:status', async () => {
  const { readFileSync } = await import('node:fs');
  const { createRequire } = await import('node:module');
  const require = createRequire(import.meta.url);

  const forwardedSelfChatMsg = {
    key: {
      remoteJid: '128698762182699@lid',
      fromMe: true,
      id: '3EB0FWDEDSON',
    },
    messageTimestamp: Math.floor(Date.now() / 1000),
    message: {
      extendedTextMessage: {
        text: `Olá, Vagner! Aqui é a Bruna, da Azul Empreendimentos.
Um lead que eu te passei voltou a me chamar e precisa de um novo atendimento:

Nome: Edson Irineu Santos Chagas
Telefone: +55 19 99265-3782
Empreendimento: Jardim das Flores
Mensagem dele: (mandou um áudio ou arquivo)`,
        contextInfo: { isForwarded: true, forwardingScore: 1 },
      },
    },
  };

  const res = shouldProcessWaMessage(forwardedSelfChatMsg, {
    ownNumber: '5519993599311:47@s.whatsapp.net',
    ownLid: '128698762182699:47@lid',
    brunaPhone: '5519992769609',
    allowSelfChat: true,
  });
  assert.equal(res.eligible, true);
  assert.equal(res.chatId, '128698762182699@lid');
  assert.match(res.body, /Edson Irineu Santos Chagas/);

  const recvPath = require.resolve('@whiskeysockets/baileys/lib/Socket/messages-recv.js');
  const recvSource = readFileSync(recvPath, 'utf8');
  assert.match(recvSource, /ws\.on\(['"]CB:status['"]/);
});
