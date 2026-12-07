import { Pool } from 'pg';
import { BufferJSON, initAuthCreds, proto } from '@whiskeysockets/baileys';

// One row stores the credentials; one row per Signal key stores the complete
// serialized value. The composite key prevents collisions between key types.
const poolByUrl = new Map();

function getPool(connectionString) {
  if (!poolByUrl.has(connectionString)) {
    const pool = new Pool({
      connectionString,
      max: 3,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000
    });

    // PostgreSQL can terminate an idle pooled connection during maintenance or
    // a transient network interruption. node-postgres emits that failure on the
    // Pool; without an error listener it can become an uncaught process error.
    // The pool removes the broken client and creates a replacement on demand.
    pool.on('error', (error) => {
      console.error('[PostgreSQL pool] Idle client error; the pool will replace the connection:', error?.message || error);
    });

    poolByUrl.set(connectionString, pool);
  }
  return poolByUrl.get(connectionString);
}

function encode(value) {
  return JSON.stringify(value, BufferJSON.replacer);
}

function decode(value) {
  if (value == null) return value;
  // PostgreSQL's jsonb parser returns a plain object. Round-tripping through
  // BufferJSON restores Uint8Array/Buffer material used by Signal sessions.
  return JSON.parse(JSON.stringify(value), BufferJSON.reviver);
}

export async function usePostgresAuthState(connectionString) {
  if (!connectionString) {
    throw new Error('DATABASE_URL is required for PostgreSQL WhatsApp auth storage.');
  }

  const pool = getPool(connectionString);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS baileys_auth_state (
      namespace TEXT NOT NULL,
      item_key TEXT NOT NULL,
      value JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (namespace, item_key)
    )
  `);

  const credsResult = await pool.query(
    'SELECT value FROM baileys_auth_state WHERE namespace = $1 AND item_key = $2',
    ['creds', 'primary']
  );
  const creds = credsResult.rows.length
    ? decode(credsResult.rows[0].value)
    : initAuthCreds();

  const keys = {
    async get(type, ids) {
      if (!ids.length) return {};
      const itemKeys = ids.map(id => `${type}:${id}`);
      const result = await pool.query(
        'SELECT item_key, value FROM baileys_auth_state WHERE namespace = $1 AND item_key = ANY($2::text[])',
        ['keys', itemKeys]
      );

      const values = {};
      for (const row of result.rows) {
        const id = row.item_key.slice(type.length + 1);
        let value = decode(row.value);
        if (type === 'app-state-sync-key' && value) {
          value = proto.Message.AppStateSyncKeyData.fromObject(value);
        }
        values[id] = value;
      }
      return values;
    },

    async set(data) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        for (const [type, entries] of Object.entries(data)) {
          if (!entries) continue;
          for (const [id, value] of Object.entries(entries)) {
            const itemKey = `${type}:${id}`;
            if (value == null) {
              await client.query(
                'DELETE FROM baileys_auth_state WHERE namespace = $1 AND item_key = $2',
                ['keys', itemKey]
              );
            } else {
              await client.query(
                `INSERT INTO baileys_auth_state (namespace, item_key, value)
                 VALUES ($1, $2, $3::jsonb)
                 ON CONFLICT (namespace, item_key)
                 DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
                ['keys', itemKey, encode(value)]
              );
            }
          }
        }
        await client.query('COMMIT');
      } catch (error) {
        // Preserve the original write error even if the connection was lost
        // and the rollback itself can no longer be sent.
        try {
          await client.query('ROLLBACK');
        } catch (rollbackError) {
          console.error('[PostgreSQL auth] Rollback failed after a key-store write error:', rollbackError?.message || rollbackError);
        }
        throw error;
      } finally {
        client.release();
      }
    },

    async clear() {
      await pool.query('DELETE FROM baileys_auth_state WHERE namespace = $1', ['keys']);
    }
  };

  return {
    state: { creds, keys },
    async saveCreds() {
      await pool.query(
        `INSERT INTO baileys_auth_state (namespace, item_key, value)
         VALUES ($1, $2, $3::jsonb)
         ON CONFLICT (namespace, item_key)
         DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
        ['creds', 'primary', encode(creds)]
      );
    }
  };
}


// Acquire a PostgreSQL session-level advisory lock so only one application
// process can use the primary Baileys credentials at a time. Keep this client
// checked out for the lifetime of the WhatsApp session: the lock belongs to
// the PostgreSQL connection, not to a transaction.
export async function acquirePostgresWhatsAppSessionLock(connectionString) {
  if (!connectionString) {
    throw new Error('DATABASE_URL is required for the WhatsApp session lock.');
  }

  const pool = getPool(connectionString);
  const client = await pool.connect();
  try {
    const result = await client.query(
      'SELECT pg_try_advisory_lock(7412, 1) AS acquired'
    );
    if (!result.rows[0]?.acquired) {
      client.release();
      return null;
    }

    let released = false;
    return {
      async release() {
        if (released) return;
        released = true;
        try {
          await client.query('SELECT pg_advisory_unlock(7412, 1)');
        } finally {
          client.release();
        }
      }
    };
  } catch (error) {
    client.release();
    throw error;
  }
}
