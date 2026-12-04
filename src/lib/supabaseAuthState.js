import { proto, initAuthCreds, BufferJSON } from '@whiskeysockets/baileys';
import { supabase } from './supabase.js';
import { cifrar, decifrar, criptografiaAtiva } from './criptografia.js';

const TABLE = 'whatsapp_sessions';

// Lê uma "chave" da sessão (creds, ou uma key de criptografia tipo session/sender-key/etc).
// Os dados do Baileys têm Buffers dentro, por isso passamos pelo BufferJSON (replacer/reviver)
// pra não perder o tipo Buffer ao ir/voltar do JSONB do Postgres.
function desempacotar(linhaData) {
  // [2026-10] Linha cifrada = { __enc: "enc:v1:..." }; legado em texto puro segue legível.
  if (typeof linhaData?.__enc === 'string') return JSON.parse(decifrar(linhaData.__enc), BufferJSON.reviver);
  return JSON.parse(JSON.stringify(linhaData), BufferJSON.reviver);
}

async function readData(sessionId, key) {
  const { data, error } = await supabase
    .from(TABLE)
    .select('data')
    .eq('session_id', sessionId)
    .eq('key', key)
    .maybeSingle();

  if (error) throw error;
  if (!data) return null;
  return desempacotar(data.data);
}

// [2026-12] Várias chaves numa só consulta (antes: um SELECT por chave -- dezenas por mensagem).
async function readMany(sessionId, keys) {
  const achadas = new Map();
  for (let i = 0; i < keys.length; i += 100) {
    const { data, error } = await supabase.from(TABLE).select('key, data').eq('session_id', sessionId).in('key', keys.slice(i, i + 100));
    if (error) throw error;
    for (const l of data || []) achadas.set(l.key, desempacotar(l.data));
  }
  return achadas;
}

// As chaves do Baileys (creds, sessões Signal) permitem se passar pelo número
// do cliente no WhatsApp. Com DATA_ENCRYPTION_KEY, vão cifradas pro banco.
function empacotar(value) {
  if (!criptografiaAtiva()) return JSON.parse(JSON.stringify(value, BufferJSON.replacer));
  return { __enc: cifrar(JSON.stringify(value, BufferJSON.replacer)) };
}

// Cifra as linhas antigas (texto puro) que ainda existirem. Idempotente; roda
// uma vez no boot, em segundo plano.
export async function cifrarSessoesLegadas() {
  if (!criptografiaAtiva()) return 0;
  let total = 0;
  const TAM = 200;
  for (let de = 0; ; de += TAM) {
    const { data: linhas, error } = await supabase.from(TABLE).select('session_id, key, data').order('session_id').order('key').range(de, de + TAM - 1);
    if (error) throw error;
    if (!linhas?.length) break;
    for (const l of linhas) {
      if (typeof l.data?.__enc === 'string') continue;
      const { error: e } = await supabase
        .from(TABLE)
        .update({ data: { __enc: cifrar(JSON.stringify(l.data)) } })
        .eq('session_id', l.session_id)
        .eq('key', l.key);
      if (e) throw e;
      total++;
    }
    if (linhas.length < TAM) break;
  }
  return total;
}

async function writeData(sessionId, key, value) {
  const serialized = empacotar(value);
  const { error } = await supabase
    .from(TABLE)
    .upsert(
      { session_id: sessionId, key, data: serialized, updated_at: new Date().toISOString() },
      { onConflict: 'session_id,key' }
    );
  if (error) throw error;
}

async function removeData(sessionId, key) {
  const { error } = await supabase.from(TABLE).delete().eq('session_id', sessionId).eq('key', key);
  if (error) throw error;
}

// Equivalente ao useMultiFileAuthState do Baileys, mas guardando cada chave como uma
// linha na tabela whatsapp_sessions do Supabase em vez de um arquivo em /data/sessions.
// Isso deixa o backend sem estado em disco -> qualquer instância/deploy no Render
// consegue reconectar a mesma sessão do WhatsApp sem precisar de Persistent Disk.
export async function useSupabaseAuthState(sessionId = 'default') {
  const creds = (await readData(sessionId, 'creds')) || initAuthCreds();

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const data = {};
          const achadas = await readMany(sessionId, ids.map((id) => `${type}-${id}`));
          for (const id of ids) {
            let value = achadas.get(`${type}-${id}`) ?? null;
            if (type === 'app-state-sync-key' && value) {
              value = proto.Message.AppStateSyncKeyData.fromObject(value);
            }
            data[id] = value;
          }
          return data;
        },
        // [2026-12] Um upsert (e um delete) por chamada em vez de uma ida ao banco por chave.
        set: async (data) => {
          const agora = new Date().toISOString();
          const gravar = [];
          const apagar = [];
          for (const category in data) {
            for (const id in data[category]) {
              const value = data[category][id];
              const key = `${category}-${id}`;
              if (value) gravar.push({ session_id: sessionId, key, data: empacotar(value), updated_at: agora });
              else apagar.push(key);
            }
          }
          for (let i = 0; i < gravar.length; i += 100) {
            const { error } = await supabase.from(TABLE).upsert(gravar.slice(i, i + 100), { onConflict: 'session_id,key' });
            if (error) throw error;
          }
          for (let i = 0; i < apagar.length; i += 100) {
            const { error } = await supabase.from(TABLE).delete().eq('session_id', sessionId).in('key', apagar.slice(i, i + 100));
            if (error) throw error;
          }
        },
      },
    },
    saveCreds: () => writeData(sessionId, 'creds', creds),
    // Apaga toda a sessão salva no Supabase (usado no logout, no lugar do fs.rmSync).
    clearState: async () => {
      const { error } = await supabase.from(TABLE).delete().eq('session_id', sessionId);
      if (error) throw error;
    },
  };
}
