// Vite bundles the Worker and its shared key store into the offline HTML.
export { default as VaultWorker } from './vault-worker.ts?worker&inline';

export interface VaultRequest {
  id: number;
  op: 'key' | 'enc' | 'dec' | 'wipe' | 'status' | 'raw';
  data?: string;
  params?: { tag?: string };
}

export interface VaultResponse {
  id: number;
  ok: boolean;
  data?: string;
  error?: string;
}
