export type DataProfile = 'dev' | 'prod';

/** Short git commit of the deployed build, shown in Settings for update checks. */
export const APP_COMMIT =
  typeof __APP_COMMIT__ === 'string' && __APP_COMMIT__.trim() ? __APP_COMMIT__.trim() : 'dev';

const viteEnv = (import.meta as unknown as { env?: Record<string, string | undefined> }).env;
const envProfile = viteEnv?.VITE_PANTRY_PROFILE;

// Production preview (`npm run lan`) intentionally runs in Vite's "personal" preview mode
// while using the compiled production profile. Dev servers explicitly pass "dev".
export const DATA_PROFILE: DataProfile = envProfile === 'dev' ? 'dev' : 'prod';

export function storageKeysForProfile(profile: DataProfile) {
  const prefix = profile === 'dev' ? 'pantry-dev' : 'pantry-prod';
  return {
    data: `${prefix}-data-v1`,
    lookup: `${prefix}-product-lookup-v1`,
    scanQueue: `${prefix}-scan-queue-v1`,
    shoppingList: `${prefix}-shopping-list-v1`,
    authSession: `${prefix}-atproto-auth-v1`,
    lastAccount: `${prefix}-last-account-v1`,
    householdSpace: `${prefix}-household-space-v1`,
    installPromptDismissed: `${prefix}-install-prompt-dismissed-v1`
  };
}

export const STORAGE_KEYS = storageKeysForProfile(DATA_PROFILE);
