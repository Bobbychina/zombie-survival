// Existing version-2 database. The revision shares the same transaction store
// so old saves can be opened without a schema upgrade or a second database.
const DB = 'zsv-vault';
const VERSION = 2;
const STORE = 'keys';

interface VaultRows {
  'save-key-v1'?: CryptoKey;
  'account-key-v1'?: string;
  'account-key-v1:params'?: { tag?: string };
  'primary-revision-v1'?: number;
}

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB, VERSION);
    let blocked = false;
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE)) request.result.createObjectStore(STORE);
    };
    request.onblocked = () => {
      blocked = true;
      reject(Error('存档数据库升级受阻，请关闭其他游戏标签页后重试。'));
    };
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      if (blocked) request.result.close();
      else resolve(request.result);
    };
  });
}

// Requests execute in order. Run the decision in the final read callback,
// while the transaction is still active. Resolve only when the write commits.
export async function vaultTransaction<K extends keyof VaultRows, T>(
  mode: IDBTransactionMode,
  names: readonly [K, ...K[]],
  apply: (rows: Pick<VaultRows, K>, store: IDBObjectStore) => T,
): Promise<T> {
  const db = await openDatabase();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const store = tx.objectStore(STORE);
      const reads = names.map(name => store.get(name));
      let result: T;
      let failure: unknown;
      tx.oncomplete = () => resolve(result);
      tx.onabort = () => reject(failure ?? tx.error ?? Error('存档事务失败'));
      reads[reads.length - 1].onsuccess = () => {
        try {
          const rows = Object.fromEntries(names.map((name, i) => [name, reads[i].result]));
          result = apply(rows as Pick<VaultRows, K>, store);
        } catch (error) {
          failure = error;
          tx.abort();
        }
      };
    });
  } finally {
    db.close();
  }
}
