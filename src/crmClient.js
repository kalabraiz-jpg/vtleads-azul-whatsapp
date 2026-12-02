/**
 * Cliente HTTP responsável por enviar as fichas capturadas no WhatsApp para a API do VT Leads,
 * com deduplicação local de messageId e retry para falhas transitórias / cold start da Vercel.
 */

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class CrmClient {
  constructor({ webhookUrl, webhookSecret = '', fetchFn = fetch, maxRetries = 3, retryBaseMs = 1500 } = {}) {
    this.webhookUrl = webhookUrl;
    this.webhookSecret = webhookSecret;
    this.fetchFn = fetchFn;
    this.maxRetries = maxRetries;
    this.retryBaseMs = retryBaseMs;
    this.processedIds = new Set();
  }

  rememberId(id) {
    if (!id) return;
    this.processedIds.add(id);
    if (this.processedIds.size > 1000) {
      const oldest = this.processedIds.values().next().value;
      this.processedIds.delete(oldest);
    }
  }

  async sendAzulMessage({ message, senderName, timestamp, messageId }) {
    if (messageId && this.processedIds.has(messageId)) {
      return { ok: true, action: 'deduped_local' };
    }

    const headers = { 'Content-Type': 'application/json' };
    if (this.webhookSecret) {
      headers['x-webhook-secret'] = this.webhookSecret;
    }

    let lastError = null;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      try {
        const res = await this.fetchFn(this.webhookUrl, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            message,
            senderName,
            timestamp,
            messageId,
          }),
        });

        const rawText = await res.text();
        let data = null;
        try {
          data = rawText ? JSON.parse(rawText) : {};
        } catch {
          data = { raw: rawText };
        }

        if (res.ok) {
          this.rememberId(messageId);
          return data;
        }

        if (res.status === 404) {
          throw new Error(
            `HTTP 404 em ${this.webhookUrl} — verifique se o backend do VT Leads atualizado já foi publicado na Vercel.`
          );
        }

        if (res.status >= 400 && res.status < 500 && res.status !== 429) {
          throw new Error(`HTTP ${res.status}: ${data?.error || rawText}`);
        }

        lastError = new Error(`HTTP ${res.status}: ${data?.error || rawText}`);
      } catch (err) {
        lastError = err;
        if (err.message?.includes('HTTP 404') || err.message?.includes('HTTP 401')) {
          throw err;
        }
      }

      if (attempt < this.maxRetries) {
        await sleep(this.retryBaseMs * (attempt + 1));
      }
    }

    throw lastError || new Error('Falha desconhecida ao enviar lead para o VT Leads');
  }
}
