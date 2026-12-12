import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DshAccount } from '../src/account/account.d.ts';

const game = 'zombie-survival';
const { log, readKey } = vi.hoisted(() => ({
  log: vi.fn(),
  readKey: vi.fn(async (): Promise<string | null> => btoa('k'.repeat(32))),
}));
vi.mock('../src/main', () => ({ L: { log } }));
vi.mock('../src/v4/save-vault', () => ({
  SaveVault: { getKeyRaw: readKey, currentPlain: () => JSON.stringify({ level: 999 }) },
}));

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.resetModules();
  vi.clearAllMocks();
  readKey.mockResolvedValue(btoa('k'.repeat(32)));
});

async function fixture(initial: unknown, slot = 'main', cloud?: unknown) {
  vi.useFakeTimers();
  const vault = await import('../src/v4/account-vault');
  const state = { data: initial, uid: 'a', site: 'site-A', time: '2026-01-01T00:00:00Z' };
  const write = vi.fn((_game: string, _slot: string, data: unknown, _options?: unknown) => {
    state.data = structuredClone(data);
    return { ok: true, updatedAt: state.time };
  });
  const send = vi.fn(async () => ({ ok: true, pushed: [slot] }));
  const api = {
    currentUid: () => state.uid, siteIdentity: () => state.site,
    saveGet: () => structuredClone(state.data),
    saveInfo: () => ({ updatedAt: state.time, cloud }),
    slots: () => [{ slot }], savePut: write,
    pushAll: send, pullAll: send, syncNow: send,
  } as unknown as DshAccount;
  vault.interceptAccount(api);
  return { state, write, send, api, vault, warm: () => vault.warmUp(game) };
}

describe('M42 · 账号存档的原件保护', () => {
  it('只迁移该槽自己的明文，保留云端来源、时间和离线标记', async () => {
    const cloud = { provider: 'github' };
    const { api, state, write, warm } = await fixture({ level: 19 }, 'main', cloud);
    await warm();
    await warm();
    expect(write).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledWith(game, 'main', expect.stringMatching(/^ZSV2:/),
      { noServer: true, updatedAt: state.time, cloud });
    expect(api.saveGet(game, 'main')).toEqual({ level: 19 });
  });

  it.each(['ZSV2:broken', 'ZSV2:hash:!:QQ==', 'ZSV2:hash:YWJjZA==:QQ==', 'ZSV2:hash:QUJDREVGR0g=:'])(
    '格式异常时预读十轮只警告一次，拒绝覆盖和上传 %s', async raw => {
      const { state, write, send, api, warm, vault } = await fixture(raw);
      await Promise.all([warm(), warm()]);
      await vi.advanceTimersByTimeAsync(150000);
      expect((await api.pushAll(game)).ok).toBe(false);
      expect((await api.syncNow(game)).ok).toBe(false);
      expect(api.savePut(game, 'main', { level: 100 }).ok).toBe(false);
      expect((await vault.saveForUpload(game, 'main', { level: 101 })).ok).toBe(false);
      expect(state.data).toBe(raw);
      expect(write).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
      expect(log).toHaveBeenCalledTimes(1);
      expect(log).toHaveBeenCalledWith(expect.stringContaining('已保留原件'), 'danger');
    });

  it('密钥不符时保护本机副本，替换成可读密文后可再读取', async () => {
    const { api, state, write, warm } = await fixture({ level: 11 });
    await warm();
    const original = String(state.data);
    state.data = { level: 12 };
    await warm();
    const bad = String(state.data).replace(/^ZSV2:[^:]+:/, 'ZSV2:bad:');
    state.data = bad;
    write.mockClear();
    await warm();
    await warm();
    expect(state.data).toBe(bad);
    expect(log).toHaveBeenCalledTimes(1);
    state.data = original;
    await warm();
    expect(api.saveGet(game, 'main')).toEqual({ level: 11 });
    expect(write).not.toHaveBeenCalled();
  });

  it('其他槽和其他账号的同名副本按各自的原件处理', async () => {
    const { state, write, warm } = await fixture('ZSV2:invalid', 'other', { provider: 'microsoft' });
    await warm();
    state.uid = 'b';
    await warm();
    state.uid = 'a';
    await warm();
    expect(log).toHaveBeenCalledTimes(2);
    expect(write).not.toHaveBeenCalled();
  });

  it('加密成功才写入，一次写入的就是密文', async () => {
    const { api, vault, write, send } = await fixture(null);
    const snapshot = { level: 35 };
    const result = await vault.saveForUpload(game, 'main', snapshot);
    expect(result.ok).toBe(true);
    snapshot.level = 41;
    expect(api.saveGet(game, 'main')).toEqual({ level: 35 });
    expect(write).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledWith(game, 'main', expect.stringMatching(/^ZSV2:/), { noServer: true });
    expect((await api.pushAll(game)).ok).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('取不到密钥时不会把进度改存成明文', async () => {
    readKey.mockResolvedValue(null);
    const { vault, state, write } = await fixture(null);
    expect((await vault.saveForUpload(game, 'main', { level: 6 })).ok).toBe(false);
    expect(state.data).toBeNull();
    expect(write).not.toHaveBeenCalled();
  });

  it.each(['uid', 'site', 'time', 'data'] as const)('等待加密时 %s 变化会中止写入', async field => {
    const { vault, state, write } = await fixture(null);
    const saving = vault.saveForUpload(game, 'main', { level: 7 });
    state[field] = 'changed';
    expect((await saving).ok).toBe(false);
    expect(write).not.toHaveBeenCalled();
  });

  it('旧槽的预读不能把另一标签页的新进度写回去', async () => {
    const { state, write, warm } = await fixture({ level: 7 });
    const loading = warm();
    state.data = { level: 89 };
    await loading;
    expect(state.data).toEqual({ level: 89 });
    expect(write).not.toHaveBeenCalled();
  });
});
