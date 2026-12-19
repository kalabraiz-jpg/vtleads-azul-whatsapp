/**
 * Cliente HTTP responsável por enviar as fichas e eventos de conversa capturados no WhatsApp
 * para a API do VT Leads, com deduplicação local de messageId e retry para cold start/5xx.
 */

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function deriveSiblingUrl(baseWebhookUrl, pathname) {
  if (!baseWebhookUrl) return '';
  try {
    const parsed = new URL(baseWebhookUrl);
    parsed.pathname = pathname;
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return '';
  }
}

function rememberBounded(set, id, limit = 1000) {
  if (!id) return;
  set.add(id);
  if (set.size > limit) {
    const oldest = set.values().next().value;
    set.delete(oldest);
  }
}

export class CrmClient {
  constructor({
    webhookUrl,
    eventsWebhookUrl = '',
    eventsBatchWebhookUrl = '',
    knownPhonesUrl = '',
    webhookSecret = '',
    fetchFn = fetch,
    maxRetries = 3,
    retryBaseMs = 1500,
  } = {}) {
    this.webhookUrl = webhookUrl;
    this.eventsWebhookUrl = eventsWebhookUrl || deriveSiblingUrl(webhookUrl, '/api/webhooks/whatsapp-events');
    this.eventsBatchWebhookUrl =
      eventsBatchWebhookUrl || deriveSiblingUrl(webhookUrl, '/api/webhooks/whatsapp-events/batch');
    this.knownPhonesUrl = knownPhonesUrl || deriveSiblingUrl(webhookUrl, '/api/webhooks/whatsapp-known-phones');
    this.webhookSecret = webhookSecret;
    this.fetchFn = fetchFn;
    this.maxRetries = maxRetries;
    this.retryBaseMs = retryBaseMs;
    this.processedIds = new Set();
    this.processedConversationIds = new Set();
  }

  rememberId(id) {
    rememberBounded(this.processedIds, id);
  }

  rememberConversationId(id) {
    rememberBounded(this.processedConversationIds, id);
  }

  async _requestJson({ url, method = 'POST', body = undefined, fallbackError = 'Falha desconhecida ao comunicar com o VT Leads' }) {
    if (!url) {
      throw new Error('URL do webhook VT Leads não configurada.');
    }

    const headers = {};
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    if (this.webhookSecret) {
      headers['x-webhook-secret'] = this.webhookSecret;
    }

    let lastError = null;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      try {
        const res = await this.fetchFn(url, {
          method,
          headers,
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        });

        const rawText = await res.text();
        let data = null;
        try {
          data = rawText ? JSON.parse(rawText) : {};
        } catch {
          data = { raw: rawText };
        }

        if (res.ok) {
          return data;
        }

        if (res.status === 404) {
          throw new Error(
            `HTTP 404 em ${url} — verifique se o backend do VT Leads atualizado já foi publicado na Vercel.`
          );
        }

        const detail = String(data?.error || rawText || '').slice(0, 300);
        if (res.status >= 400 && res.status < 500 && res.status !== 429) {
          throw new Error(`HTTP ${res.status}: ${detail}`);
        }

        lastError = new Error(`HTTP ${res.status}: ${detail}`);
      } catch (err) {
        lastError = err;
        if (
          err.message?.includes('HTTP 404') ||
          err.message?.includes('HTTP 401') ||
          err.message?.includes('HTTP 400') ||
          err.message?.includes('HTTP 403')
        ) {
          throw err;
        }
      }

      if (attempt < this.maxRetries) {
        await sleep(this.retryBaseMs * (attempt + 1));
      }
    }

    throw lastError || new Error(fallbackError);
  }

  async sendAzulMessage({ message, senderName, timestamp, messageId }) {
    if (messageId && this.processedIds.has(messageId)) {
      return { ok: true, action: 'deduped_local' };
    }

    const data = await this._requestJson({
      url: this.webhookUrl,
      method: 'POST',
      body: {
        message,
        senderName,
        timestamp,
        messageId,
      },
      fallbackError: 'Falha desconhecida ao enviar lead para o VT Leads',
    });

    this.rememberId(messageId);
    return data;
  }

  async sendConversationEvent(eventPayload) {
    const messageId = eventPayload?.messageId;
    if (messageId && this.processedConversationIds.has(messageId)) {
      return { ok: true, action: 'deduped_local' };
    }

    const data = await this._requestJson({
      url: this.eventsWebhookUrl,
      method: 'POST',
      body: eventPayload,
      fallbackError: 'Falha desconhecida ao enviar evento WhatsApp para o VT Leads',
    });

    this.rememberConversationId(messageId);
    return data;
  }

  async sendConversationEventsBatch(events = []) {
    const pending = [];
    for (const item of Array.isArray(events) ? events : []) {
      const id = item?.messageId;
      if (id && this.processedConversationIds.has(id)) continue;
      pending.push(item);
    }

    if (pending.length === 0) {
      return {
        ok: true,
        action: 'deduped_local',
        processedCount: 0,
        createdCount: 0,
        results: [],
      };
    }

    const data = await this._requestJson({
      url: this.eventsBatchWebhookUrl,
      method: 'POST',
      body: { events: pending },
      fallbackError: 'Falha desconhecida ao enviar lote de histórico WhatsApp para o VT Leads',
    });

    for (const item of pending) {
      this.rememberConversationId(item?.messageId);
    }
    return data;
  }

  async fetchKnownPhones() {
    return this._requestJson({
      url: this.knownPhonesUrl,
      method: 'GET',
      fallbackError: 'Falha ao buscar telefones conhecidos no VT Leads',
    });
  }
}
