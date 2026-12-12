// Keep the ciphertext seen at boot or at our last successful commit. A different
// value belongs to another tab or world and cannot be replaced by this session.
import { vaultTransaction } from './vault-store';

const REVISION = 'primary-revision-v1';
export const PRIMARY_KEY = 'zombie_survival_save_v2';
export const BACKUP_KEY = PRIMARY_KEY + '.bak';

const RELOAD = '主档已变化，请刷新页面读取最新进度。本次未写入。';
const UNREADABLE = '主档无法读取，已暂停保存并保留原件。可确认回滚备份或重开新档。';

function revisionOf(value: number | undefined): number {
  if (value === undefined) return 0;
  if (!Number.isSafeInteger(value) || value < 0) throw Error('主档版本异常，已保留原件。');
  return value;
}

export class PrimarySlot {
  private expected: string | null | undefined;
  private version?: number;
  private conflict = false;
  private unreadable = false;

  readInitial(): Promise<string | null> {
    return vaultTransaction('readonly', [REVISION], rows => {
      this.version = revisionOf(rows[REVISION]);
      this.expected = localStorage.getItem(PRIMARY_KEY);
      return this.expected;
    });
  }

  requireReload(): void { this.conflict = true; }
  protect(): void { this.unreadable = true; }

  get blocked(): string | undefined {
    if (this.conflict) return RELOAD;
    return this.unreadable ? UNREADABLE : undefined;
  }

  // Different tabs may briefly see different localStorage values even under
  // a Web Lock. The IndexedDB transaction also compares their common revision.
  async commit(encrypted: string, backup: boolean, confirmedRecovery = false): Promise<void> {
    let wrote = false;
    try {
      this.version = await vaultTransaction('readwrite', [REVISION], (rows, store) => {
        const current = revisionOf(rows[REVISION]);
        const previous = localStorage.getItem(PRIMARY_KEY);
        if (this.expected !== previous || this.version !== current) this.conflict = true;
        if (this.conflict) throw Error(RELOAD);
        if (this.unreadable && !confirmedRecovery) throw Error(UNREADABLE);
        store.put(current + 1, REVISION);
        localStorage.setItem(PRIMARY_KEY, encrypted);
        wrote = true;
        // Preserve the last good backup on a failed save or a recovery.
        if (backup && !this.unreadable && previous?.startsWith('ZSV1:')) {
          try { localStorage.setItem(BACKUP_KEY, previous); } catch { /* primary already saved */ }
        }
        return current + 1;
      });
      this.expected = encrypted;
      this.unreadable = false;
    } catch (error) {
      // The stores cannot roll back together. If the revision failed after a
      // local write, stop here and make the next session re-read both stores.
      if (wrote) this.requireReload();
      throw error;
    }
  }
}
