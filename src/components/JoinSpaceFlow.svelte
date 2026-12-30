<script lang="ts">
  import { onMount } from 'svelte';
  import Icon from './Icon.svelte';
  import InstallPromptCard from './InstallPromptCard.svelte';
  import {
    detectInstallPlatform,
    installPromptCopy,
    type InstallPromptCopy,
    type InstallPromptPlatform
  } from '../lib/installPrompt.ts';
  import {
    PENDING_INVITE_SESSION_KEY,
    createInviteLink,
    decodeInviteToken,
    describeAppContainer,
    describeJoinApprovalStatus,
    describeJoinCheckError,
    describeJoinSignInError,
    encodeInviteToken,
    formatJoinShareBackText,
    isJoinApprovalResult,
    parseInviteLocation,
    resolveJoinAuth,
    shouldRecallPendingInvite,
    type JoinApprovalCheck,
    type JoinApprovalContext,
    type JoinApprovalResult,
    type JoinApprovalStatus,
    type JoinFlowErrorView,
    type PantryInvite
  } from '../lib/atproto/invite.ts';
  import type { AuthSessionService } from '../lib/atproto/oauth.ts';
  import type { SpaceAgentLike, SpaceService } from '../lib/atproto/space.ts';

  type PendingStore = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

  /**
   * Member join flow for a private household Space. Network/session work goes
   * through the injectable AuthSessionService/SpaceService boundaries; with no
   * `authService` this component stays an inert placeholder and never touches
   * the network, local pantry data, or URL state.
   */
  export let authService: AuthSessionService | null = null;
  /** Resolves once launch OAuth callback/restore handling settles. */
  export let authReady: Promise<unknown> | null = null;
  export let spaceService: SpaceService | null = null;
  export let agent: SpaceAgentLike | null = null;
  /** Deep link or invite link to open (falls back to the current page URL). */
  export let inviteHref: string | null = null;
  /** Optional base URL override for invite link validation (defaults to Pantry app origin). */
  export let baseUrl: string | null = null;
  /** Explicit connectivity flag; when null the component tracks browser online state. */
  export let online: boolean | null = null;
  /** Optional approval-status override for previews/tests; defaults to SpaceService.listWriters. */
  export let checkApproval: JoinApprovalCheck | null = null;
  /** Optional clipboard writer; defaults to `navigator.clipboard.writeText` when available. */
  export let clipboardWriter: ((text: string) => Promise<void>) | null = null;
  /** Optional share function; defaults to `navigator.share` when available. */
  export let share: ((text: string) => Promise<void>) | null = null;
  /** Optional pending-invite session storage for the OAuth round trip. */
  export let sessionStore: PendingStore | null = null;
  export let onApproved: ((context: JoinApprovalContext) => void | Promise<void>) | null = null;
  export let onClose: (() => void) | null = null;

  let mounted = false;
  let destroyed = false;
  let browserOnline = true;
  let standalone = false;
  let pageOrigin: string | null = null;
  let lastInviteHref: string | null = null;
  let lastAuthService: AuthSessionService | null = null;
  let lastAuthReady: Promise<unknown> | null = null;
  let authEpoch = 0;

  let invite: PantryInvite | null = null;
  let inviteInput = '';
  let inviteError: string | null = null;
  let manualEntry = false;

  let authStatus: 'idle' | 'checking' | 'signed-in' | 'signed-out' = 'idle';
  let sessionDid: string | null = null;
  let authErrorView: JoinFlowErrorView | null = null;
  let identifier = '';
  let identifierError: string | null = null;
  let signingIn = false;

  let approvalStatus: JoinApprovalStatus | 'idle' | 'checking' | 'error' = 'idle';
  let approvalError: JoinFlowErrorView | null = null;
  let approvalMessage: string | null = null;
  let approvalCheckedFor: string | null = null;
  let authorityReconnect = false;
  let installPlatform: InstallPromptPlatform | null = null;
  let inviteInstallDismissed = false;
  let inviteCopyStatus: string | null = null;
  let inviteCopyError: string | null = null;

  let didInput: HTMLInputElement | undefined;
  let copyStatus: string | null = null;
  let copyError: string | null = null;
  let shareStatus: string | null = null;
  let shareError: string | null = null;

  $: wired = Boolean(authService);
  $: effectiveOnline = online === null ? browserOnline : online !== false;
  $: resolvedAgent =
    agent ??
    (authService && sessionDid
      ? {
          did: sessionDid,
          fetchHandler: (path: `/${string}`, init: RequestInit) => authService!.fetch(path, init)
        }
      : null);
  $: signedIn = authStatus === 'signed-in' && Boolean(sessionDid);
  $: container = describeAppContainer({ standalone, origin: pageOrigin });
  $: canShare =
    typeof share === 'function' ||
    (typeof navigator !== 'undefined' && typeof navigator.share === 'function');
  $: inviteAuthority = Boolean(signedIn && sessionDid && invite && invite.authority === sessionDid);
  $: inviteInstallPrompt =
    invite && !standalone && installPlatform && !inviteInstallDismissed
      ? installPromptCopy(installPlatform, 'invite')
      : null;
  $: canCheckApproval = Boolean(
    signedIn && invite && (inviteAuthority || checkApproval || (spaceService && resolvedAgent))
  );
  $: autoCheckKey = signedIn && invite && sessionDid ? `${invite.spaceUri}|${sessionDid}` : null;
  $: approvalView = describeJoinApprovalStatus(
    approvalStatus === 'idle' || approvalStatus === 'checking' || approvalStatus === 'error'
      ? 'pending'
      : approvalStatus,
    { did: sessionDid, authority: invite?.authority ?? null }
  );

  $: if (mounted && inviteHref !== lastInviteHref) {
    lastInviteHref = inviteHref;
    if (inviteHref !== null) applyInviteInput(inviteHref, true);
  }

  $: if (mounted && authService !== lastAuthService) {
    lastAuthService = authService;
    authEpoch += 1;
    authStatus = 'idle';
    sessionDid = null;
    authErrorView = null;
    approvalStatus = 'idle';
    approvalError = null;
    approvalCheckedFor = null;
    void initAuth();
  }

  $: if (mounted && authReady !== lastAuthReady) {
    lastAuthReady = authReady;
    if (authReady && authStatus !== 'checking') void initAuth();
  }

  $: if (
    mounted &&
    wired &&
    autoCheckKey &&
    autoCheckKey !== approvalCheckedFor &&
    (checkApproval || spaceService) &&
    !destroyed
  ) {
    approvalCheckedFor = autoCheckKey;
    void refreshApproval();
  }

  onMount(() => {
    mounted = true;
    browserOnline = typeof navigator === 'undefined' ? true : navigator.onLine !== false;
    pageOrigin = typeof window !== 'undefined' ? window.location.origin : null;
    standalone = detectStandalone();
    installPlatform = detectInstallPlatform({
      userAgent: typeof navigator === 'undefined' ? '' : navigator.userAgent,
      platform:
        typeof navigator === 'undefined'
          ? ''
          : (navigator as Navigator & { platform?: string }).platform ?? '',
      maxTouchPoints: typeof navigator === 'undefined' ? 0 : navigator.maxTouchPoints
    });
    const handleOnline = () => {
      browserOnline = true;
    };
    const handleOffline = () => {
      browserOnline = false;
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('online', handleOnline);
      window.addEventListener('offline', handleOffline);
    }

    const initialHref =
      inviteHref ?? (typeof window !== 'undefined' ? window.location.href : null);
    if (initialHref) {
      const parsed = parseInviteHref(initialHref);
      if (parsed) {
        invite = parsed;
        manualEntry = false;
      } else if (
        inviteHref !== null ||
        /[?&#](?:pantry-invite|invite)(?:=|&|$)/i.test(initialHref)
      ) {
        inviteError =
          'That household invite link isn’t valid for this Pantry address. Ask the authority to copy the invite link again.';
        manualEntry = true;
      } else {
        manualEntry = true;
      }
    } else {
      manualEntry = true;
    }
    lastInviteHref = inviteHref;
    if (
      !invite &&
      shouldRecallPendingInvite({
        inviteHref,
        locationHref: initialHref,
        baseUrl: baseUrl ?? undefined
      })
    ) {
      recallPendingInvite();
    }
    lastAuthService = authService;
    lastAuthReady = authReady;
    void initAuth();

    return () => {
      destroyed = true;
      if (typeof window !== 'undefined') {
        window.removeEventListener('online', handleOnline);
        window.removeEventListener('offline', handleOffline);
      }
    };
  });

  function detectStandalone(): boolean {
    if (typeof window === 'undefined') return false;
    try {
      const media = window.matchMedia?.('(display-mode: standalone)')?.matches === true;
      const iosStandalone = (window.navigator as Navigator & { standalone?: boolean }).standalone === true;
      return media || iosStandalone;
    } catch {
      return false;
    }
  }

  function inviteOptions(): { baseUrl?: string } {
    return baseUrl ? { baseUrl } : {};
  }

  function parseInviteHref(href: string): PantryInvite | null {
    return parseInviteLocation(href, inviteOptions());
  }

  function pendingStorage(): PendingStore | null {
    if (sessionStore) return sessionStore;
    if (typeof sessionStorage === 'undefined') return null;
    try {
      return sessionStorage;
    } catch {
      return null;
    }
  }

  function rememberPendingInvite(current: PantryInvite): void {
    const token = encodeInviteToken(current.spaceUri);
    if (!token) return;
    try {
      pendingStorage()?.setItem(PENDING_INVITE_SESSION_KEY, token);
    } catch {
      // Storage may be unavailable (private mode/quota); sign-in still works.
    }
  }

  function recallPendingInvite(): void {
    try {
      const token = pendingStorage()?.getItem(PENDING_INVITE_SESSION_KEY);
      if (!token) return;
      const decoded = decodeInviteToken(token);
      if (decoded) {
        invite = decoded;
        manualEntry = false;
        inviteError = null;
      } else {
        pendingStorage()?.removeItem(PENDING_INVITE_SESSION_KEY);
      }
    } catch {
      // Ignore unavailable session storage.
    }
  }

  function clearPendingInvite(): void {
    try {
      pendingStorage()?.removeItem(PENDING_INVITE_SESSION_KEY);
    } catch {
      // Ignore unavailable session storage.
    }
  }

  function resetApproval(): void {
    approvalStatus = 'idle';
    approvalError = null;
    approvalMessage = null;
    approvalCheckedFor = null;
    authorityReconnect = false;
  }

  function applyInviteInput(raw: string, fromProp: boolean): boolean {
    const value = raw.trim();
    if (!value) {
      if (fromProp) {
        invite = null;
        inviteError =
          'That household invite link isn’t valid for this Pantry address. Ask the authority to copy the invite link again.';
        manualEntry = true;
      }
      return false;
    }
    const parsed = parseInviteHref(value);
    if (!parsed) {
      if (fromProp) {
        invite = null;
        manualEntry = true;
        inviteError =
          'That household invite link isn’t valid for this Pantry address. Ask the authority to copy the invite link again.';
      }
      return false;
    }
    invite = parsed;
    inviteError = null;
    manualEntry = false;
    resetApproval();
    return true;
  }

  function handleInviteSubmit(): void {
    inviteError = null;
    const value = inviteInput.trim();
    if (!value) {
      inviteError = 'Paste the household invite link from the authority.';
      return;
    }
    if (!applyInviteInput(value, false)) {
      inviteError =
        'That isn’t a valid Pantry household invite link for this address. Ask the authority to copy the link or message again.';
      return;
    }
    inviteInput = '';
  }

  function chooseDifferentInvite(): void {
    clearPendingInvite();
    invite = null;
    inviteInput = '';
    inviteError = null;
    manualEntry = true;
    inviteCopyStatus = null;
    inviteCopyError = null;
    resetApproval();
  }

  function dismissInviteInstallPrompt(): void {
    inviteInstallDismissed = true;
  }

  async function handleCopyInviteLink(): Promise<void> {
    if (!invite) return;
    inviteCopyStatus = null;
    inviteCopyError = null;
    const link = createInviteLink(invite.spaceUri, inviteOptions());
    if (!link) {
      inviteCopyError = 'Couldn’t build the invite link. Ask the authority to share it again.';
      return;
    }
    try {
      await writeClipboard(link);
      if (!destroyed) {
        inviteCopyStatus =
          'Invite link copied. Install Pantry, open the Home Screen icon, then paste it under Join a household Space.';
      }
    } catch {
      if (!destroyed) {
        inviteCopyError =
          'Couldn’t copy automatically. Copy the link from the address bar or share it to yourself, then paste it in the installed app.';
      }
    }
  }

  async function initAuth(): Promise<void> {
    if (!authService || authStatus === 'checking') return;
    const epoch = ++authEpoch;
    authStatus = 'checking';
    authErrorView = null;
    const outcome = await resolveJoinAuth({
      authService,
      authReady,
      online: effectiveOnline
    });
    if (destroyed || epoch !== authEpoch) return;
    if (outcome.status === 'signed-in') {
      sessionDid = outcome.did;
      authStatus = 'signed-in';
      authErrorView = null;
      resetApproval();
    } else if (outcome.status === 'missing-scope') {
      sessionDid = null;
      authStatus = 'signed-out';
      authErrorView = {
        kind: 'config',
        message:
          'Sign-in completed without the Pantry household Space permission. Local-only mode is unchanged and works with no account; sign in again to retry.',
        retryable: true,
        fallbackLocal: true
      };
    } else if (outcome.status === 'error') {
      sessionDid = null;
      authStatus = 'signed-out';
      authErrorView = outcome.error;
    } else {
      sessionDid = null;
      authStatus = 'signed-out';
    }
  }

  function validIdentifier(value: string): boolean {
    if (value.length === 0 || value.length > 512) return false;
    if (/\s/.test(value)) return false;
    return true;
  }

  async function handleSignIn(): Promise<void> {
    if (!authService || signingIn) return;
    identifierError = null;
    const value = identifier.trim();
    if (!value) {
      identifierError = 'Enter your AT Protocol handle or DID, like alice.bsky.social.';
      return;
    }
    if (!validIdentifier(value)) {
      identifierError = 'Enter an AT Protocol handle or DID without spaces.';
      return;
    }
    if (!effectiveOnline) {
      authStatus = 'signed-out';
      authErrorView = describeJoinSignInError(new Error('offline'), { online: false });
      return;
    }
    if (invite) rememberPendingInvite(invite);
    signingIn = true;
    authErrorView = null;
    try {
      await authService.signIn(value);
      if (!destroyed) {
        authStatus = 'signed-out';
        authErrorView = {
          kind: 'unknown',
          message:
            'Sign-in didn’t open the authorization page. Try again; your local pantry is unchanged and local-only mode still works with no account.',
          retryable: true,
          fallbackLocal: true
        };
      }
    } catch (error) {
      if (destroyed) return;
      authStatus = 'signed-out';
      sessionDid = null;
      authErrorView = describeJoinSignInError(error, { online: effectiveOnline });
    } finally {
      signingIn = false;
    }
  }

  function useLocalOnly(): void {
    clearPendingInvite();
    if (onClose) onClose();
  }

  async function refreshApproval(): Promise<void> {
    if (!invite || !signedIn || !sessionDid || approvalStatus === 'checking') return;
    if (!effectiveOnline) {
      approvalStatus = 'error';
      approvalError = describeJoinCheckError(new Error('offline'), { online: false });
      return;
    }
    const currentInvite = invite;
    const currentDid = sessionDid;
    const checker = checkApproval;
    const service = spaceService;
    const checkAgent = resolvedAgent;
    const isAuthority = currentDid === currentInvite.authority;
    if (!isAuthority && !checker && (!service || !checkAgent)) {
      approvalStatus = 'pending';
      approvalError = null;
      approvalMessage = null;
      return;
    }
    if (isAuthority && !checkAgent) {
      approvalStatus = 'error';
      approvalError = describeJoinCheckError(new Error('Sign in again to reconnect'), {
        online: effectiveOnline
      });
      return;
    }
    approvalStatus = 'checking';
    approvalError = null;
    approvalMessage = null;
    try {
      let result: JoinApprovalResult | null = null;
      if (isAuthority) {
        authorityReconnect = true;
        result = {
          status: 'approved',
          message: 'You are the household authority for this Space. Reconnecting this device now.'
        };
      } else if (checker) {
        authorityReconnect = false;
        if (!checkAgent) throw new Error('Approval check requires a signed-in account agent');
        const raw = await checker({ invite: currentInvite, did: currentDid, agent: checkAgent });
        if (!isJoinApprovalResult(raw)) {
          throw new Error('Approval check returned an invalid state');
        }
        result = raw;
      } else if (service && checkAgent) {
        authorityReconnect = false;
        const writers = await service.listWriters(checkAgent, currentInvite.spaceUri);
        const own = Array.isArray(writers)
          ? writers.find((writer) => writer && writer.did === currentDid)
          : undefined;
        if (own && own.status === 'active') result = { status: 'approved' };
        else if (own && own.status === 'removed') result = { status: 'revoked' };
        else result = { status: 'pending' };
      }
      if (destroyed || invite !== currentInvite || sessionDid !== currentDid) return;
      if (!result) result = { status: 'pending' };
      approvalStatus = result.status;
      approvalMessage =
        typeof result.message === 'string' && result.message.trim() ? result.message.trim() : null;
      if (result.status === 'approved') {
        clearPendingInvite();
        if (onApproved && checkAgent) {
          try {
            await onApproved({ invite: currentInvite, did: currentDid, agent: checkAgent });
          } catch (error) {
            if (!destroyed && invite === currentInvite && sessionDid === currentDid) {
              const detail =
                error instanceof Error && error.message ? error.message : 'Something went wrong.';
              approvalMessage = `You’re approved, but finishing the next step in this app failed: ${detail}`;
            }
          }
        }
      }
    } catch (error) {
      if (destroyed || invite !== currentInvite || sessionDid !== currentDid) return;
      const view = describeJoinCheckError(error, { online: effectiveOnline });
      if (view.kind === 'expired' || view.kind === 'revoked' || view.kind === 'rejected') {
        approvalStatus = view.kind;
        approvalError = view;
      } else {
        approvalStatus = 'error';
        approvalError = view;
      }
    }
  }

  async function writeClipboard(text: string): Promise<void> {
    if (clipboardWriter) {
      await clipboardWriter(text);
      return;
    }
    if (
      typeof navigator !== 'undefined' &&
      navigator.clipboard &&
      typeof navigator.clipboard.writeText === 'function'
    ) {
      await navigator.clipboard.writeText(text);
      return;
    }
    throw new Error('Clipboard unavailable');
  }

  async function handleCopyDid(): Promise<void> {
    if (!sessionDid) return;
    copyStatus = null;
    copyError = null;
    shareStatus = null;
    shareError = null;
    try {
      await writeClipboard(sessionDid);
      if (!destroyed) {
        copyStatus = 'Member DID copied.';
        if (didInput) didInput.focus();
      }
    } catch {
      if (!destroyed) {
        copyError = 'Couldn’t copy automatically. Select the DID above and copy it manually.';
        if (didInput) {
          didInput.focus();
          didInput.select();
        }
      }
    }
  }

  async function handleCopyMessage(): Promise<void> {
    if (!invite || !sessionDid) return;
    copyStatus = null;
    copyError = null;
    shareStatus = null;
    shareError = null;
    try {
      await writeClipboard(formatJoinShareBackText(invite, sessionDid));
      if (!destroyed) copyStatus = 'Share-back message copied.';
    } catch {
      if (!destroyed) {
        copyError = 'Couldn’t copy automatically. Select the DID above and share it manually.';
        if (didInput) {
          didInput.focus();
          didInput.select();
        }
      }
    }
  }

  async function handleShare(): Promise<void> {
    if (!invite || !sessionDid) return;
    shareStatus = null;
    shareError = null;
    copyStatus = null;
    copyError = null;
    const text = formatJoinShareBackText(invite, sessionDid);
    try {
      if (share) {
        await share(text);
      } else if (typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
        await navigator.share({ title: 'Pantry member DID', text });
      } else {
        throw new Error('Share unavailable');
      }
      if (!destroyed) shareStatus = 'Share sheet opened.';
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') return;
      if (!destroyed) {
        shareError = 'Couldn’t share automatically. Copy the DID or share-back message instead.';
      }
    }
  }
</script>

<section class="join-space-flow" aria-labelledby="join-space-title">
  <div class="flow-head">
    <div class="flow-heading">
      <h4 id="join-space-title">Join a household pantry</h4>
      <p class="flow-sub">Open an invite link, sign in on this Pantry address, and share your member DID with the authority.</p>
    </div>
    {#if onClose}
      <button
        type="button"
        class="icon-btn subtle flow-close"
        aria-label="Close household join flow"
        on:click={onClose}
      >
        <Icon name="close" size={18} />
      </button>
    {/if}
  </div>

  {#if !wired}
    <div class="flow-card placeholder-card">
      <div class="placeholder-icon" aria-hidden="true"><Icon name="share" size={20} /></div>
      <div>
        <strong>Household joining isn’t connected on this device yet</strong>
        <p>
          Joining a household Space needs a signed-in AT Protocol account and an invite link from the
          authority. Local-only mode is unchanged and needs no account.
        </p>
      </div>
    </div>
  {:else}
    <p class="flow-status warn container-note" role="note">
      <Icon name="archive" size={16} />
      <span>
        <strong>{container.label}{#if container.origin} · {container.origin}{/if}</strong>
        — {container.sessionNote}
      </span>
    </p>

    {#if !effectiveOnline}
      <p class="flow-status warn" role="status">
        <Icon name="clock" size={16} />
        Offline — you can still open the invite and see your DID. Sign-in and approval checks wait for a connection.
      </p>
    {/if}

    {#if inviteInstallPrompt}
      <InstallPromptCard
        title={inviteInstallPrompt.title}
        detail={inviteInstallPrompt.detail}
        platform={installPlatform}
        copyLabel="Copy invite link"
        onCopy={handleCopyInviteLink}
        copyStatus={inviteCopyStatus}
        copyError={inviteCopyError}
        dismissText="Continue in browser"
        onDismiss={dismissInviteInstallPrompt}
      />
    {/if}

    {#if invite}
      <div class="flow-card">
        <p class="card-lead"><strong>Household invite</strong></p>
        <dl class="space-details">
          <div>
            <dt>Space URI</dt>
            <dd class="mono">{invite.spaceUri}</dd>
          </div>
          <div>
            <dt>Authority</dt>
            <dd class="mono">{invite.authority}</dd>
          </div>
          <div>
            <dt>Access</dt>
            <dd>Private household Space</dd>
          </div>
        </dl>
        <p class="card-note">
          The invite link carries only this Space’s address — no account tokens or secrets.
        </p>
      </div>
    {/if}

    {#if manualEntry || !invite}
      <form class="flow-card invite-form" on:submit|preventDefault={handleInviteSubmit}>
        <p class="card-lead">
          <strong>{invite ? 'Use a different invite' : 'Enter a household invite link'}</strong>
        </p>
        <label class="field-label" for="join-invite-input">Invite link</label>
        <input
          bind:value={inviteInput}
          id="join-invite-input"
          class="text-input mono invite-input"
          type="text"
          inputmode="url"
          autocomplete="off"
          autocapitalize="none"
          spellcheck="false"
          placeholder="https://pantry.grrrck.xyz/?pantry-invite=…"
          aria-invalid={inviteError ? 'true' : undefined}
          aria-describedby={inviteError ? 'join-invite-help join-invite-error' : 'join-invite-help'}
          on:focus={(event) => event.currentTarget.select()}
        />
        <p id="join-invite-help" class="card-note">
          Paste the invite link, its query or hash part, or the authority’s share message. Other app query
          parameters and hash state are left untouched.
        </p>
        {#if inviteError}
          <p id="join-invite-error" class="flow-error" role="alert">{inviteError}</p>
        {/if}
        <button type="submit" class="primary-btn full open-btn">
          <Icon name="keyboard" size={18} />
          Open invite
        </button>
      </form>
    {/if}

    {#if invite}
      {#if authStatus === 'checking' || authStatus === 'idle'}
        <div class="flow-card">
          <p class="flow-status" role="status">
            <Icon name="clock" size={16} />
            Checking your account sign-in on this device…
          </p>
        </div>
      {:else if !signedIn}
        {#if authErrorView}
          <div class="flow-card error-card">
            <p class="flow-error" role="alert">{authErrorView.message}</p>
            {#if authErrorView.fallbackLocal}
              <p class="card-note">
                Local-only fallback: your pantry stays in this browser on this device and needs no account.
              </p>
            {/if}
            {#if authErrorView.kind === 'transient' || authErrorView.kind === 'offline'}
              <button
                type="button"
                class="secondary-btn full retry-btn"
                on:click={initAuth}
                disabled={!effectiveOnline}
              >
                <Icon name="refresh" size={18} />
                Retry account check
              </button>
            {/if}
          </div>
        {/if}

        <form class="flow-card sign-in-card" on:submit|preventDefault={handleSignIn}>
          <p class="card-lead"><strong>Sign in to join this household</strong></p>
          <p class="card-note">
            Use your own AT Protocol account (for example a Bluesky handle). Sign-in redirects to your account
            provider and returns to this exact Pantry address.
          </p>
          <label class="field-label" for="join-signin-identifier">Handle or DID</label>
          <input
            id="join-signin-identifier"
            class="text-input mono signin-input"
            type="text"
            inputmode="text"
            autocomplete="username"
            autocapitalize="none"
            spellcheck="false"
            placeholder="alice.bsky.social"
            bind:value={identifier}
            disabled={signingIn}
            aria-invalid={identifierError ? 'true' : undefined}
            aria-describedby={identifierError ? 'join-signin-help join-signin-error' : 'join-signin-help'}
          />
          <p id="join-signin-help" class="card-note">
            Signing in asks only for Pantry’s AT Protocol account and household Space permissions.
          </p>
          {#if identifierError}
            <p id="join-signin-error" class="flow-error" role="alert">{identifierError}</p>
          {/if}
          <button
            type="submit"
            class="primary-btn full signin-btn"
            disabled={signingIn || !effectiveOnline}
          >
            <Icon name="share" size={18} />
            {signingIn ? 'Opening account sign-in…' : 'Sign in and continue'}
          </button>
          <p class="card-note">
            Local-only fallback: if sign-in fails or you cancel, your local pantry stays on this device and
            works offline with no account.
          </p>
          {#if onClose}
            <button type="button" class="text-btn local-only-btn" on:click={useLocalOnly}>
              Keep using local-only pantry
            </button>
          {/if}
        </form>
      {:else if signedIn && sessionDid}
        {#if inviteAuthority}
          <div class="flow-card">
            <p class="card-lead"><strong>You’re the household authority</strong></p>
            <p class="card-note">
              This invite belongs to your own household Space. Reconnecting this device to it now;
              your local pantry stays on this device.
            </p>
          </div>
        {:else}
        <div class="flow-card">
          <p class="card-lead"><strong>Share your member DID with the authority</strong></p>
          <p class="card-note">
            The household authority approves this DID while signed in on their device. They need the DID
            below; the Space link carries no tokens.
          </p>
          <label class="field-label" for="join-member-did">Your member DID (share-back code)</label>
          <input
            bind:this={didInput}
            id="join-member-did"
            class="text-input mono did-input"
            type="text"
            readonly
            value={sessionDid}
            aria-describedby="join-member-did-help"
            on:focus={(event) => event.currentTarget.select()}
          />
          <p id="join-member-did-help" class="card-note">
            Tap or focus the DID to select it if automatic copy isn’t available.
          </p>
          <div class="flow-actions">
            <button type="button" class="secondary-btn" on:click={handleCopyDid}>
              <Icon name="copy" size={18} />
              Copy DID
            </button>
            <button type="button" class="secondary-btn" on:click={handleCopyMessage}>
              <Icon name="copy" size={18} />
              Copy share message
            </button>
            {#if canShare}
              <button type="button" class="secondary-btn" on:click={handleShare}>
                <Icon name="share" size={18} />
                Share
              </button>
            {/if}
          </div>
          {#if copyStatus}
            <p class="flow-status ok" role="status"><Icon name="check-circle" size={16} /> {copyStatus}</p>
          {/if}
          {#if copyError}
            <p class="flow-error" role="alert">{copyError}</p>
          {/if}
          {#if shareStatus}
            <p class="flow-status ok" role="status"><Icon name="check-circle" size={16} /> {shareStatus}</p>
          {/if}
          {#if shareError}
            <p class="flow-error" role="alert">{shareError}</p>
          {/if}
        </div>
        {/if}

        <div class="flow-card approval-card" aria-live="polite">
          <div class="approval-head">
            <p class="card-lead"><strong>Household approval</strong></p>
            <span class="approval-badge {approvalStatus === 'error' ? 'error' : approvalView.tone}">
              {approvalStatus === 'checking'
                ? inviteAuthority
                  ? 'Reconnecting…'
                  : 'Checking…'
                : approvalStatus === 'error'
                  ? 'Check issue'
                  : inviteAuthority && approvalStatus === 'approved'
                    ? 'Authority'
                    : approvalView.badge}
            </span>
          </div>

          {#if approvalStatus === 'checking'}
            <p class="flow-status" role="status">
              <Icon name="clock" size={16} />
              Checking whether the authority has approved your DID…
            </p>
          {:else if approvalStatus === 'error' && approvalError}
            <p class="flow-error" role="alert">{approvalError.message}</p>
            {#if approvalError.fallbackLocal}
              <p class="card-note">Your local pantry is unchanged and local-only mode still works.</p>
            {/if}
            {#if approvalError.retryable}
              <button
                type="button"
                class="secondary-btn full refresh-btn"
                on:click={() => refreshApproval()}
                disabled={!canCheckApproval || !effectiveOnline}
              >
                <Icon name="refresh" size={18} />
                Refresh approval
              </button>
            {/if}
          {:else if approvalStatus === 'approved'}
            {#if authorityReconnect}
              <p class="approval-headline">Reconnecting to your household Space</p>
              <p class="card-note">
                You’re signed in as the Space authority. This device is reconnecting to your existing
                household Space and will remember it.
              </p>
            {:else}
              <p class="approval-headline">{approvalView.headline}</p>
              <p class="card-note">{approvalView.detail}</p>
            {/if}
            {#if approvalMessage}
              <p class="card-note" role="status">{approvalMessage}</p>
            {/if}
          {:else}
            {#if approvalStatus === 'rejected' || approvalStatus === 'expired' || approvalStatus === 'revoked'}
              <p class="approval-headline">{approvalView.headline}</p>
              <p class="flow-error" role="alert">{approvalError?.message ?? approvalView.detail}</p>
            {:else}
              <p class="approval-headline">{approvalView.headline}</p>
              <p class="card-note">{approvalView.detail}</p>
            {/if}
            {#if approvalMessage}
              <p class="card-note" role="status">{approvalMessage}</p>
            {/if}
            {#if approvalView.canRefresh}
              <button
                type="button"
                class="secondary-btn full refresh-btn"
                on:click={() => refreshApproval()}
                disabled={!canCheckApproval || !effectiveOnline}
              >
                <Icon name="refresh" size={18} />
                Refresh approval
              </button>
              {#if !canCheckApproval}
                <p class="card-note">
                  Approval checking isn’t connected on this device yet. Ask the authority to approve your
                  DID; local-only mode is unchanged.
                </p>
              {/if}
            {/if}
          {/if}

          <button type="button" class="text-btn change-invite-btn" on:click={chooseDifferentInvite}>
            <Icon name="keyboard" size={16} />
            Use a different invite
          </button>
        </div>
      {/if}
    {/if}
  {/if}
</section>

<style>
  .join-space-flow {
    margin-top: 12px;
    display: flex;
    flex-direction: column;
    gap: 10px;
    color: var(--ink);
  }
  .flow-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 10px;
  }
  .flow-heading { min-width: 0; }
  h4 {
    margin: 0;
    font-size: 0.9rem;
    font-weight: 750;
    color: var(--ink);
  }
  .flow-sub {
    margin: 3px 0 0;
    font-size: 0.78rem;
    line-height: 1.4;
    color: var(--muted);
  }
  .flow-close {
    width: 44px;
    height: 44px;
    flex-shrink: 0;
  }
  .flow-card {
    background: #eef5f9;
    border: 0;
    border-radius: 16px;
    padding: 14px;
    display: flex;
    flex-direction: column;
    gap: 10px;
    min-width: 0;
  }
  .placeholder-card { flex-direction: row; align-items: flex-start; gap: 12px; }
  .placeholder-card strong { display: block; font-size: 0.9rem; color: var(--ink); }
  .placeholder-card p { margin: 4px 0 0; font-size: 0.79rem; line-height: 1.45; color: var(--muted); }
  .placeholder-icon {
    width: 40px;
    height: 40px;
    border-radius: 12px;
    background: #dceaf3;
    color: var(--petrol);
    display: grid;
    place-items: center;
    flex-shrink: 0;
  }
  .card-lead { margin: 0; font-size: 0.9rem; color: var(--ink); }
  .card-note { margin: 0; font-size: 0.79rem; line-height: 1.45; color: var(--muted); }
  .space-details {
    margin: 0;
    display: flex;
    flex-direction: column;
    gap: 6px;
    background: #ffffff;
    border-radius: 12px;
    padding: 10px 12px;
  }
  .space-details > div { display: flex; align-items: baseline; gap: 10px; font-size: 0.77rem; }
  .space-details dt { width: 82px; flex-shrink: 0; color: var(--muted); }
  .space-details dd { margin: 0; min-width: 0; color: var(--ink); overflow-wrap: anywhere; }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.73rem; }
  .field-label {
    display: block;
    font-size: 0.8rem;
    font-weight: 650;
    color: var(--ink-soft);
  }
  .text-input {
    width: 100%;
    min-height: 48px;
    border: 0;
    border-radius: 13px;
    padding: 10px 13px;
    background: #ffffff;
    color: var(--ink);
    font-size: 1rem;
    appearance: none;
    -webkit-appearance: none;
    box-shadow: none;
    box-sizing: border-box;
  }
  .text-input:focus {
    outline: 2px solid var(--green);
    outline-offset: 2px;
  }
  .flow-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }
  .flow-actions > button { flex: 1 1 140px; min-height: 48px; }
  .flow-status {
    margin: 0;
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 0.79rem;
    line-height: 1.4;
    color: var(--ink-soft);
  }
  .flow-status.warn { color: #5c3b05; background: #fff2cf; border-radius: 12px; padding: 9px 11px; }
  .container-note { align-items: flex-start; }
  .container-note strong { color: #5c3b05; }
  .flow-status.ok { color: var(--petrol); }
  .flow-error {
    margin: 0;
    font-size: 0.79rem;
    line-height: 1.4;
    color: #9e3526;
  }
  .error-card { background: #fff0ed; }
  .approval-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .approval-headline { margin: 0; font-size: 0.88rem; font-weight: 750; color: var(--ink); }
  .approval-badge {
    font-size: 0.68rem;
    font-weight: 800;
    letter-spacing: 0.02em;
    padding: 4px 8px;
    border-radius: 999px;
    white-space: nowrap;
  }
  .approval-badge.ok { background: #dceaf3; color: var(--petrol); }
  .approval-badge.warn { background: #f7e4b5; color: #75500c; }
  .approval-badge.error { background: #fbe6e1; color: #9e3526; }
  .refresh-btn, .retry-btn, .open-btn, .signin-btn { min-height: 48px; width: 100%; }
  .text-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    border: 0;
    background: transparent;
    color: var(--petrol);
    font: inherit;
    font-size: 0.84rem;
    font-weight: 700;
    min-height: 44px;
    padding: 8px 10px;
    border-radius: 10px;
    cursor: pointer;
    touch-action: manipulation;
  }
  .text-btn:disabled { opacity: 0.45; cursor: default; }
  .local-only-btn, .change-invite-btn { align-self: center; }
  @media (max-width: 360px) {
    .space-details > div { flex-direction: column; gap: 1px; }
    .space-details dt { width: auto; }
  }
</style>
