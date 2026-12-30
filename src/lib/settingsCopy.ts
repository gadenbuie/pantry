import { storageKeysForProfile, type DataProfile } from './profile.ts';
import { SHARED_BACKUP_GUIDANCE } from './sync/backup.ts';

/**
 * Pure Settings sheet copy for local-only vs shared household mode. Shared
 * mode keeps the local pantry untouched while syncing household records to
 * each member's PDS, so the storage/privacy text must not imply everything
 * stays in this browser.
 */
export interface SettingsCopyInput {
  sharedMode: boolean;
  dataProfile: DataProfile;
  origin?: string | null;
  spaceUri?: string | null;
}

export interface SettingsCopy {
  subtitle: string;
  storedIn: string;
  storageKeyLabel: string;
  storageKeyValue: string;
  storageNote: string;
  privacyTitle: string;
  privacyNote: string;
  backupNote: string;
  exportDetail: string;
  importLabel: string;
  importDetail: string;
  importSuccessTitle: (count: number) => string;
  importSuccessDetail: string;
}

export function describeSettingsCopy(input: SettingsCopyInput): SettingsCopy {
  const shared = input.sharedMode === true;
  const localKey = storageKeysForProfile(input.dataProfile).data;
  if (shared) {
    return {
      subtitle: 'Saved on this device and synced to your household Space',
      storedIn: 'This browser’s shared cache and each member’s PDS',
      storageKeyLabel: 'Shared cache',
      storageKeyValue: 'pantry-sync-v1 (IndexedDB)',
      storageNote: `Local pantry data stays in ${localKey} and is not changed while household sync is on. Shared records are cached per profile, account, and Space, then synced to each member’s PDS; the PDS host can read them. Dev and personal profiles use separate keys and fixed ports (5174 vs 8443).`,
      privacyTitle: 'Shared with your household',
      privacyNote:
        'Items, stock changes, and shopping picks sync to the household Space on each member’s PDS (personal data server). The PDS host can read them; v1 has no end-to-end encryption. Local-only mode keeps everything in this browser and needs no account.',
      backupNote: `Export downloads the current household pantry view. ${SHARED_BACKUP_GUIDANCE} Clearing pantry data is available in local-only mode; use Household sync above to leave or export shared records.`,
      exportDetail: 'Download the current household view as JSON',
      importLabel: 'Import and merge backup',
      importDetail: 'Merge items and quantities into the household pantry',
      importSuccessTitle: (count) => `Merged ${count} backup ${count === 1 ? 'item' : 'items'} into the household pantry`,
      importSuccessDetail:
        'Restore merges quantities and never deletes or rewrites another member’s records.'
    };
  }
  return {
    subtitle: 'Your data lives on this device and works offline',
    storedIn: 'This browser, on this device',
    storageKeyLabel: 'Storage key',
    storageKeyValue: localKey,
    storageNote:
      'Dev and personal data have separate keys and separate fixed ports (5174 vs 8443). Using a different IP address, hostname, or port creates a different browser origin with its own localStorage.',
    privacyTitle: 'Private by default',
    privacyNote:
      "Quantities and history stay in this browser's local storage. Only barcode numbers and product searches are sent to product lookup services.",
    backupNote: 'Use a backup to move your pantry to another phone or keep a copy of your records.',
    exportDetail: 'Download pantry and history as JSON',
    importLabel: 'Import backup',
    importDetail: "Replaces what's currently saved here",
    importSuccessTitle: (count) => `Imported ${count} pantry ${count === 1 ? 'item' : 'items'}`,
    importSuccessDetail: ''
  };
}
