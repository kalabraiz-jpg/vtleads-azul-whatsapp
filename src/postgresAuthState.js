import pg from 'pg';
import { BufferJSON, initAuthCreds, proto } from '@whiskeysockets/baileys';

const { Pool } = pg;

function serializeValue(val) {
  return JSON.stringify(val, BufferJSON.replacer);
}

function deserializeValue(raw) {
  return JSON.parse(raw, BufferJSON.reviver);
}

/**
 * Persiste o estado de autenticação do Baileys (creds + signal keys) no PostgreSQL/Supabase.
 * Essencial para hospedagem gratuita no Render, onde o disco local é apagado ao reiniciar.
 */
export async function usePostgresAuthState({
  connectionString,
  sessionId = 'vagner-azul-listener',
  pool: customPool = null,
}) {
  if (!customPool && !connectionString) {
    throw new Error('DATABASE_URL é obrigatório quando AUTH_STORAGE=postgres.');
  }

  const pool =
    customPool ||
    new Pool({
      connectionString,
      ssl:
        connectionString.includes('localhost') || connectionString.includes('127.0.0.1')
          ? false
          : { rejectUnauthorized: false },
      max: 3,
      idleTimeoutMillis: 20000,
      connectionTimeoutMillis: 15000,
      keepAlive: true,
    });

  if (typeof pool.on === 'function') {
    pool.on('error', (err) => {
      console.error('Erro em conexão ociosa do Postgres/Supabase:', err.message);
    });
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS whatsapp_auth_state (
      session_id TEXT NOT NULL,
      key_id TEXT NOT NULL,
      data TEXT NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (session_id, key_id)
    );
  `);

  const rowsRes = await pool.query(
    'SELECT key_id, data FROM whatsapp_auth_state WHERE session_id = $1',
    [sessionId]
  );

  const cache = new Map();
  for (const row of rowsRes.rows) {
    cache.set(row.key_id, row.data);
  }

  // Serializa gravações para evitar corrida de escrita no mesmo key_id
  let writeQueue = Promise.resolve();
  const enqueue = (fn) => {
    writeQueue = writeQueue.then(fn, fn);
    return writeQueue;
  };

  const upsertRow = (keyId, serialized) =>
    enqueue(async () => {
      cache.set(keyId, serialized);
      await pool.query(
        `
        INSERT INTO whatsapp_auth_state (session_id, key_id, data, updated_at)
        VALUES ($1, $2, $3, NOW())
        ON CONFLICT (session_id, key_id)
        DO UPDATE SET data = EXCLUDED.data, updated_at = NOW();
        `,
        [sessionId, keyId, serialized]
      );
    });

  const credsRaw = cache.get('creds');
  const creds = credsRaw ? deserializeValue(credsRaw) : initAuthCreds();

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const data = {};
          for (const id of ids) {
            const raw = cache.get(`${type}-${id}`);
            if (!raw) {
              data[id] = null;
              continue;
            }
            let value = deserializeValue(raw);
            if (type === 'app-state-sync-key' && value) {
              value = proto.Message.AppStateSyncKeyData.fromObject(value);
            }
            data[id] = value;
          }
          return data;
        },
        set: async (data) => {
          const toUpsert = [];
          const toDelete = [];

          for (const category of Object.keys(data)) {
            const entries = data[category] || {};
            for (const id of Object.keys(entries)) {
              const keyId = `${category}-${id}`;
              const value = entries[id];
              if (value) {
                const serialized = serializeValue(value);
                cache.set(keyId, serialized);
                toUpsert.push([keyId, serialized]);
              } else {
                cache.delete(keyId);
                toDelete.push(keyId);
              }
            }
          }

          if (toUpsert.length === 0 && toDelete.length === 0) return;

          await enqueue(async () => {
            const client = await pool.connect();
            try {
              await client.query('BEGIN');
              if (toUpsert.length > 0) {
                const uniqueMap = new Map(toUpsert);
                const keyIds = Array.from(uniqueMap.keys());
                const payloads = Array.from(uniqueMap.values());
                await client.query(
                  `
                  INSERT INTO whatsapp_auth_state (session_id, key_id, data, updated_at)
                  SELECT $1, k, d, NOW()
                  FROM UNNEST($2::text[], $3::text[]) AS t(k, d)
                  ON CONFLICT (session_id, key_id)
                  DO UPDATE SET data = EXCLUDED.data, updated_at = NOW();
                  `,
                  [sessionId, keyIds, payloads]
                );
              }
              if (toDelete.length > 0) {
                await client.query(
                  'DELETE FROM whatsapp_auth_state WHERE session_id = $1 AND key_id = ANY($2::text[])',
                  [sessionId, toDelete]
                );
              }
              await client.query('COMMIT');
            } catch (err) {
              await client.query('ROLLBACK');
              console.error('Erro ao salvar keys no Postgres:', err.message);
              throw err;
            } finally {
              client.release();
            }
          });
        },
      },
    },
    saveCreds: async () => {
      await upsertRow('creds', serializeValue(creds));
    },
    clearSession: async () => {
      await enqueue(async () => {
        cache.clear();
        await pool.query('DELETE FROM whatsapp_auth_state WHERE session_id = $1', [sessionId]);
      });
    },
    close: async () => {
      await writeQueue;
      await pool.end();
    },
  };
}
