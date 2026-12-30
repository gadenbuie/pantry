/**
 * Pure detection/copy helpers for the early "save to Home Screen" card.
 * Browser globals stay at the call site so platform rules stay Node-testable.
 */
export type InstallPromptPlatform = 'ios' | 'android';

export interface InstallPromptInput {
  userAgent?: string | null;
  platform?: string | null;
  maxTouchPoints?: number | null;
  standalone?: boolean | null;
  signedIn?: boolean | null;
  dismissed?: boolean | null;
}

export interface InstallPromptCopy {
  platform: InstallPromptPlatform;
  title: string;
  detail: string;
}

export function detectInstallPlatform(
  input: Pick<InstallPromptInput, 'userAgent' | 'platform' | 'maxTouchPoints'> = {}
): InstallPromptPlatform | null {
  const userAgent = typeof input.userAgent === 'string' ? input.userAgent : '';
  const platform = typeof input.platform === 'string' ? input.platform : '';
  const touchPoints =
    typeof input.maxTouchPoints === 'number' && input.maxTouchPoints > 0
      ? input.maxTouchPoints
      : 0;
  // iPadOS can report desktop Safari's MacIntel platform with touch points.
  if (/iPad|iPhone|iPod/i.test(userAgent) || (platform === 'MacIntel' && touchPoints > 1)) {
    return 'ios';
  }
  if (/Android/i.test(userAgent) && /Mobile/i.test(userAgent)) return 'android';
  return null;
}

export type InstallPromptContext = 'plain' | 'invite';

export function installPromptCopy(
  platform: InstallPromptPlatform,
  context: InstallPromptContext = 'plain'
): InstallPromptCopy {
  if (context === 'invite') {
    return platform === 'ios'
      ? {
          platform,
          title: 'Save Pantry first, then paste this invite',
          detail:
            'Copy this invite link, then tap Share → Add to Home Screen. Open the new Pantry icon, choose Join a household Space, and paste the link there.'
        }
      : {
          platform,
          title: 'Install Pantry first, then paste this invite',
          detail:
            'Copy this invite link, then open the browser menu and choose Install app or Add to Home screen. Open the new Pantry icon, choose Join a household Space, and paste the link there.'
        };
  }
  if (platform === 'ios') {
    return {
      platform,
      title: 'Save Pantry to your Home Screen',
      detail:
        'Tap Share, then Add to Home Screen. Open the new Pantry icon and sign in there so your pantry and household stay in one place.'
    };
  }
  return {
    platform,
    title: 'Install Pantry on your phone',
    detail:
      'Open the browser menu and choose Install app or Add to Home screen. Open the new Pantry icon and sign in there so your pantry and household stay in one place.'
  };
}

export function resolveInstallPrompt(
  input: InstallPromptInput = {},
  context: InstallPromptContext = 'plain'
): InstallPromptCopy | null {
  if (input.standalone === true || input.signedIn === true || input.dismissed === true) {
    return null;
  }
  const platform = detectInstallPlatform(input);
  return platform ? installPromptCopy(platform, context) : null;
}
