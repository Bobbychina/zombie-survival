// Worker and main-thread fallback must always read the same IndexedDB records.
// An unreadable record or a failed read is never permission to rotate a key.
import { vaultTransaction } from './vault-store';

const MAIN = 'save-key-v1';
const ACCOUNT = 'account-key-v1';
const PARAMS = 'account-key-v1:params';
const ACCOUNT_TAG = 'account-save-v1';
const algorithm = { name: 'AES-GCM', length: 256 };
const uses: KeyUsage[] = ['encrypt', 'decrypt'];

type StoredKeys = {
  main?: CryptoKey;
  account?: string;
  params?: { tag?: string };
};

function access<T>(
  mode: IDBTransactionMode,
  apply: (keys: StoredKeys, store: IDBObjectStore) => T,
): Promise<T> {
  return vaultTransaction(mode, [MAIN, ACCOUNT, PARAMS], (rows, store) => apply({
    main: rows[MAIN], account: rows[ACCOUNT], params: rows[PARAMS],
  }, store));
}

function base64(bytes: Uint8Array): string {
  let value = '';
  for (const byte of bytes) value += String.fromCharCode(byte);
  return btoa(value);
}

function decode(value: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(value), ch => ch.charCodeAt(0));
}

function validateMain(key: CryptoKey | undefined) {
  if (key !== undefined && (key?.algorithm?.name !== algorithm.name || key.type !== 'secret')) {
    throw Error('本机主档密钥格式异常，已保留原记录。');
  }
  return key;
}

async function loadMain(): Promise<CryptoKey> {
  const existing = await access('readonly', keys => validateMain(keys.main));
  if (existing && !existing.extractable) return existing;
  // Older builds used an exportable key for both save formats. Preserve its
  // bytes and any separately stored account key during the one-time migration.
  const legacy = existing && await crypto.subtle.exportKey('raw', existing);
  const proposed = legacy
    ? await crypto.subtle.importKey('raw', legacy, algorithm, false, uses)
    : await crypto.subtle.generateKey(algorithm, false, uses);
  return access('readwrite', (keys, store) => {
    const current = validateMain(keys.main);
    if (current && !current.extractable) return current; // another tab won
    if (Boolean(current) !== Boolean(existing)) throw Error('密钥在初始化时已变化，请重新打开游戏。');
    if (legacy && keys.account === undefined && keys.params === undefined) {
      store.add(base64(new Uint8Array(legacy)), ACCOUNT);
      store.add({ tag: 'legacy' }, PARAMS);
    }
    store.put(proposed, MAIN);
    return proposed;
  });
}

let main: Promise<CryptoKey> | undefined;
export function mainKey(): Promise<CryptoKey> {
  if (!main) main = loadMain().catch(error => { main = undefined; throw error; });
  return main;
}

export async function accountKey(tag = ACCOUNT_TAG): Promise<string> {
  if (tag !== ACCOUNT_TAG && tag !== 'default') throw Error('未知账号密钥用途。');
  await mainKey();
  return access('readwrite', ({ account, params }, store) => {
    if (account !== undefined) {
      if (typeof account !== 'string' || decode(account).length !== 32) {
        throw Error('账号存档密钥损坏，已保留原记录。');
      }
      if (params?.tag && ![ACCOUNT_TAG, 'legacy', 'default'].includes(params.tag)) {
        throw Error('账号存档密钥用途不符，已保留原记录。');
      }
      return account;
    }
    if (params !== undefined) throw Error('账号存档密钥缺失，已保留原记录。');
    const key = base64(crypto.getRandomValues(new Uint8Array(32)));
    store.add(key, ACCOUNT);
    store.add({ tag: ACCOUNT_TAG }, PARAMS);
    return key;
  });
}

const MAGIC = 'ZSV1:';
export async function encryptSave(plain: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await mainKey(), new TextEncoder().encode(plain));
  return MAGIC + base64(iv) + ':' + base64(new Uint8Array(data));
}

export async function decryptSave(text: string): Promise<string> {
  const parts = text.split(':');
  if (!text.startsWith(MAGIC) || parts.length !== 3) throw Error('存档格式损坏');
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: decode(parts[1]) }, await mainKey(), decode(parts[2]));
  return new TextDecoder().decode(plain);
}

export function hasMainKey(): Promise<boolean> {
  return access('readonly', keys => Boolean(keys.main));
}

export function forgetCachedKey(): void {
  main = undefined;
}

// Only called by the existing explicit clear-data operation.
export async function wipeKeys(): Promise<void> {
  await access('readwrite', (_, store) => {
    for (const key of [MAIN, ACCOUNT, MAIN + ':params', PARAMS]) store.delete(key);
  });
  forgetCachedKey();
}
