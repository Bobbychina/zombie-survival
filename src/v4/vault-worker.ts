import { accountKey, decryptSave, encryptSave, hasMainKey, mainKey, wipeKeys } from './vault-keys';
import type { VaultRequest, VaultResponse } from './vault-worker-src';

const scope = self as unknown as DedicatedWorkerGlobalScopeLike;

async function run(request: VaultRequest): Promise<string | undefined> {
  switch (request.op) {
    case 'key':
      await mainKey();
      return 'ready';
    case 'enc':
      return encryptSave(request.data ?? '');
    case 'dec':
      return decryptSave(request.data ?? '');
    case 'raw':
      return accountKey(request.params?.tag);
    case 'status':
      return await hasMainKey() ? 'key-present' : 'no-key';
    case 'wipe':
      await wipeKeys();
      return undefined;
    default:
      throw Error('未知存档操作');
  }
}

scope.onmessage = async event => {
  const request = event.data as VaultRequest;
  let response: VaultResponse;
  try {
    const data = await run(request);
    response = { id: request.id, ok: true, data };
  } catch (error) {
    response = { id: request.id, ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  scope.postMessage(response);
};
