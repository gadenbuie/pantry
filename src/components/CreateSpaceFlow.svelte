<script lang="ts">
  import { onMount } from 'svelte';
  import Icon from './Icon.svelte';
  import {
    createInviteLink,
    createPantryInvite,
    describeAuthorityError,
    formatInviteShareText,
    isExistingMember,
    normalizeMemberDid
  } from '../lib/atproto/invite.ts';
  import {
    PANTRY_SPACE_POLICY,
    parseSpaceUri,
    type CreatedSpace,
    type ParsedSpaceUri,
    type SpaceAgentLike,
    type SpaceMember,
    type SpaceService
  } from '../lib/atproto/space.ts';

  /**
   * Authority flow for a private household Space. All network work goes through
   * the injectable `spaceService` boundary (SpaceService) with the signed-in
   * `agent`; with no service/agent this component stays an inert placeholder.
   * It never touches local pantry data and never loads the Space SDK itself.
   */
  export let spaceService: SpaceService | null = null;
  export let agent: SpaceAgentLike | null = null;
  /** Existing household Space URI when the authority already created one. */
  export let spaceUri: string | null = null;
  /** Explicit connectivity flag; when null the component tracks browser online state. */
  export let online: boolean | null = null;
  /** Optional base URL override for invite links (defaults to the Pantry app origin). */
  export let baseUrl: string | null = null;
  /** Optional clipboard writer; defaults to `navigator.clipboard.writeText` when available. */
  export let clipboardWriter: ((text: string) => Promise<void>) | null = null;
  /** Optional share function; defaults to `navigator.share` when available. */
  export let share: ((text: string) => Promise<void>) | null = null;
  export let onSpaceCreated: ((space: CreatedSpace) => void | Promise<void>) | null = null;
  export let onMembersChanged: (() => void | Promise<void>) | null = null;
  export let onClose: (() => void) | null = null;

  let mounted = false;
  let destroyed = false;
  let browserOnline = true;

  let currentSpaceUri: string | null = spaceUri;
  let lastSpaceProp: string | null = spaceUri;

  let acknowledged = false;
  let creating = false;
  let createError: string | null = null;
  let spaceNoticeError: string | null = null;

  let members: SpaceMember[] = [];
  let membersLoading = false;
  let membersError: string | null = null;
  let membersLoadedFor: string | null = null;

  let memberDidInput = '';
  let memberInputError: string | null = null;
  let memberActionError: string | null = null;
  let memberNoticeError: string | null = null;
  let addingMember = false;
  let removingDid: string | null = null;
  let confirmRemoveDid: string | null = null;
  let notice: string | null = null;

  let inviteInput: HTMLInputElement | undefined;
  let copyStatus: string | null = null;
  let copyError: string | null = null;
  let shareError: string | null = null;

  $: if (spaceUri !== lastSpaceProp) {
    lastSpaceProp = spaceUri;
    if (spaceUri && spaceUri !== currentSpaceUri) {
      currentSpaceUri = spaceUri;
      spaceNoticeError = null;
    }
  }

  $: wired = Boolean(spaceService && agent);
  $: effectiveOnline = online === null ? browserOnline : online !== false;
  $: parsedSpace = parseSpace(currentSpaceUri);
  $: isAuthority = Boolean(parsedSpace && agent && parsedSpace.authority === agent.did);
  $: invite = parsedSpace ? createPantryInvite(parsedSpace.uri) : null;
  $: inviteLink = parsedSpace
    ? createInviteLink(parsedSpace.uri, baseUrl ? { baseUrl } : {})
    : null;
  $: actionsDisabled = addingMember || removingDid !== null || !effectiveOnline;
  $: canShare =
    typeof share === 'function' ||
    (typeof navigator !== 'undefined' && typeof navigator.share === 'function');

  onMount(() => {
    mounted = true;
    browserOnline = typeof navigator === 'undefined' ? true : navigator.onLine !== false;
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
    return () => {
      destroyed = true;
      if (typeof window !== 'undefined') {
        window.removeEventListener('online', handleOnline);
        window.removeEventListener('offline', handleOffline);
      }
    };
  });

  $: if (
    mounted &&
    wired &&
    isAuthority &&
    currentSpaceUri &&
    currentSpaceUri !== membersLoadedFor &&
    !destroyed
  ) {
    membersLoadedFor = currentSpaceUri;
    members = [];
    confirmRemoveDid = null;
    void loadMembers(currentSpaceUri);
  }

  function parseSpace(uri: string | null): ParsedSpaceUri | null {
    if (!uri) return null;
    try {
      return parseSpaceUri(uri);
    } catch {
      return null;
    }
  }

  function applyActionError(error: unknown): string {
    return describeAuthorityError(error, { online: effectiveOnline }).message;
  }

  async function loadMembers(uri: string): Promise<void> {
    if (!spaceService || !agent) return;
    membersLoading = true;
    membersError = null;
    members = [];
    confirmRemoveDid = null;
    try {
      const listed = await spaceService.listMembers(agent, uri);
      if (!destroyed && currentSpaceUri === uri) {
        members = Array.isArray(listed) ? listed : [];
      }
    } catch (error) {
      if (!destroyed && currentSpaceUri === uri) {
        const view = describeAuthorityError(error, { online: effectiveOnline });
        membersError = view.message;
      }
    } finally {
      if (!destroyed && currentSpaceUri === uri) membersLoading = false;
    }
  }

  function retryMembers(): void {
    if (!currentSpaceUri || !isAuthority) return;
    membersLoadedFor = currentSpaceUri;
    void loadMembers(currentSpaceUri);
  }

  function handleClose(): void {
    if (creating) return;
    if (onClose) onClose();
  }

  async function handleCreate(): Promise<void> {
    if (!spaceService || !agent || creating || !acknowledged) return;
    if (!effectiveOnline) {
      createError = applyActionError(null);
      return;
    }
    creating = true;
    createError = null;
    spaceNoticeError = null;
    notice = null;
    try {
      const created = await spaceService.createSpace(agent, {});
      if (!created || typeof created.uri !== 'string') {
        if (!destroyed) createError = 'The Space service did not return a valid household Space.';
        return;
      }
      if (!destroyed) {
        currentSpaceUri = created.uri;
        membersLoadedFor = null;
        notice = 'Private household Space created. Share the invite link, then approve the member DID.';
      }
      // The Space exists on the PDS now; always hand it to the parent even if
      // this component unmounted while createSpace was in flight.
      if (onSpaceCreated) {
        try {
          await onSpaceCreated(created);
        } catch (error) {
          if (!destroyed) {
            const detail =
              error instanceof Error && error.message ? error.message : 'Something went wrong.';
            spaceNoticeError = `The household Space was created, but saving it in this app failed: ${detail}`;
          }
        }
      }
    } catch (error) {
      if (!destroyed) createError = applyActionError(error);
    } finally {
      creating = false;
    }
  }

  async function handleCopy(): Promise<void> {
    if (!inviteLink) return;
    copyStatus = null;
    copyError = null;
    try {
      if (clipboardWriter) {
        await clipboardWriter(inviteLink);
      } else if (
        typeof navigator !== 'undefined' &&
        navigator.clipboard &&
        typeof navigator.clipboard.writeText === 'function'
      ) {
        await navigator.clipboard.writeText(inviteLink);
      } else {
        throw new Error('Clipboard unavailable');
      }
      if (!destroyed) {
        copyStatus = 'Invite link copied.';
        if (inviteInput) inviteInput.focus();
      }
    } catch {
      if (!destroyed) {
        copyError = 'Couldn’t copy automatically. Select the link above and copy it manually.';
        if (inviteInput) {
          inviteInput.focus();
          inviteInput.select();
        }
      }
    }
  }

  async function handleShare(): Promise<void> {
    if (!inviteLink || !invite) return;
    shareError = null;
    try {
      if (share) {
        await share(formatInviteShareText(invite, inviteLink));
      } else if (typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
        await navigator.share({
          title: 'Pantry household invite',
          text: formatInviteShareText(invite, inviteLink),
          url: inviteLink
        });
      } else {
        throw new Error('Share unavailable');
      }
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') return;
      if (!destroyed) {
        shareError = 'Couldn’t share automatically. Copy or select the link above instead.';
      }
    }
  }

  async function handleAddMember(): Promise<void> {
    if (!spaceService || !agent || !parsedSpace || !isAuthority || addingMember) return;
    memberInputError = null;
    memberActionError = null;
    memberNoticeError = null;
    notice = null;
    const did = normalizeMemberDid(memberDidInput);
    if (!did) {
      memberInputError = 'Enter a valid atproto DID, like did:plc:abc123.';
      return;
    }
    if (did === parsedSpace.authority || did === agent.did) {
      memberInputError = 'You’re already the Space authority.';
      return;
    }
    if (isExistingMember(members, did)) {
      memberInputError = 'That account is already a household member.';
      return;
    }
    if (!effectiveOnline) {
      memberActionError = applyActionError(null);
      return;
    }
    addingMember = true;
    let mutated = false;
    try {
      await spaceService.putMembers(agent, parsedSpace.uri, [{ did, read: true, write: true }]);
      mutated = true;
      if (!destroyed) {
        memberDidInput = '';
        notice = `Added ${did} with read and write access.`;
        await loadMembers(parsedSpace.uri);
      }
    } catch (error) {
      if (!destroyed) memberActionError = applyActionError(error);
    } finally {
      addingMember = false;
    }
    if (!mutated || !onMembersChanged) return;
    try {
      await onMembersChanged();
    } catch (error) {
      if (!destroyed) {
        const detail =
          error instanceof Error && error.message ? error.message : 'Something went wrong.';
        memberNoticeError = `Member added, but refreshing app state failed: ${detail}`;
      }
    }
  }

  async function handleRemoveMember(did: string): Promise<void> {
    if (!spaceService || !agent || !parsedSpace || !isAuthority || removingDid !== null) return;
    if (did === parsedSpace.authority) return;
    memberActionError = null;
    memberNoticeError = null;
    notice = null;
    if (!effectiveOnline) {
      memberActionError = applyActionError(null);
      confirmRemoveDid = null;
      return;
    }
    removingDid = did;
    let mutated = false;
    try {
      await spaceService.removeMembers(agent, parsedSpace.uri, [did]);
      mutated = true;
      if (!destroyed) {
        confirmRemoveDid = null;
        notice = `Removed ${did} from the household.`;
        await loadMembers(parsedSpace.uri);
      }
    } catch (error) {
      if (!destroyed) memberActionError = applyActionError(error);
    } finally {
      removingDid = null;
    }
    if (!mutated || !onMembersChanged) return;
    try {
      await onMembersChanged();
    } catch (error) {
      if (!destroyed) {
        const detail =
          error instanceof Error && error.message ? error.message : 'Something went wrong.';
        memberNoticeError = `Member removed, but refreshing app state failed: ${detail}`;
      }
    }
  }

  function startRemove(did: string): void {
    memberActionError = null;
    memberNoticeError = null;
    memberInputError = null;
    notice = null;
    confirmRemoveDid = did;
  }

  function cancelRemove(): void {
    confirmRemoveDid = null;
  }

  function memberAccessLabel(member: SpaceMember): string {
    if (parsedSpace && member.did === parsedSpace.authority) return 'Authority · read & write';
    if (member.read && member.write) return 'Read & write';
    if (member.write) return 'Write only';
    if (member.read) return 'Read only';
    return 'No access';
  }
</script>

<section class="create-space-flow" aria-labelledby="create-space-title">
  <div class="flow-head">
    <div class="flow-heading">
      <h4 id="create-space-title">Household Space setup</h4>
      <p class="flow-sub">Create a private Space as its authority, invite a member, and approve their DID.</p>
    </div>
    {#if onClose}
      <button
        type="button"
        class="icon-btn subtle flow-close"
        aria-label="Close household Space setup"
        on:click={handleClose}
        disabled={creating}
      >
        <Icon name="close" size={18} />
      </button>
    {/if}
  </div>

  {#if !wired}
    <div class="flow-card placeholder-card">
      <div class="placeholder-icon" aria-hidden="true"><Icon name="archive" size={20} /></div>
      <div>
        <strong>Household Space setup isn’t connected on this device yet</strong>
        <p>
          Creating a Space, sharing an invite link, and approving members need a signed-in atproto account.
          Local-only mode is unchanged and needs no account.
        </p>
      </div>
    </div>
  {:else}
    {#if !effectiveOnline}
      <p class="flow-status warn" role="status">
        <Icon name="clock" size={16} />
        Offline — you can still copy the invite link. Creating a Space or changing members waits for a connection.
      </p>
    {/if}

    {#if spaceNoticeError}
      <p class="flow-error" role="alert">{spaceNoticeError}</p>
    {/if}

    {#if !currentSpaceUri}
      <div class="flow-card">
        <p class="card-lead"><strong>Create a private household Space</strong></p>
        <ul class="policy-list">
          <li>
            The Space uses a <strong>non-public policy</strong>: public read is off and public write is off
            ({String(PANTRY_SPACE_POLICY.publicRead)} / {String(PANTRY_SPACE_POLICY.publicWrite)}), and it is not
            broadcast to the public atproto firehose or the public internet.
          </li>
          <li>
            Each member’s items, stock changes, and shopping picks live on their own PDS (personal data server).
            There is no Pantry-operated server, and the PDS host can read household records; v1 has no end-to-end
            encryption.
          </li>
          <li>
            You become the <strong>Space authority</strong>. Only you can add or remove members while signed in;
            there is no public multi-household signup.
          </li>
        </ul>
        <label class="confirm-row" for="confirm-non-public">
          <input
            id="confirm-non-public"
            type="checkbox"
            bind:checked={acknowledged}
            disabled={creating}
          />
          <span>
            I understand household records are stored on each member’s PDS and the PDS host can read them.
          </span>
        </label>
        <button
          type="button"
          class="primary-btn full"
          on:click={handleCreate}
          disabled={!acknowledged || creating || !effectiveOnline}
        >
          <Icon name="archive" size={18} />
          {creating ? 'Creating private Space…' : 'Create private household Space'}
        </button>
        {#if creating}
          <p class="flow-status" role="status"><Icon name="clock" size={16} /> Waiting for your PDS to create the Space…</p>
        {/if}
        {#if createError}
          <p class="flow-error" role="alert">{createError}</p>
        {/if}
      </div>
    {:else if !parsedSpace}
      <div class="flow-card">
        <p class="flow-error" role="alert">
          That household Space address isn’t a valid Pantry Space URI. Check the saved Space URI and try again.
        </p>
      </div>
    {:else}
      <div class="flow-card">
        <p class="card-lead"><strong>Private household Space</strong></p>
        <dl class="space-details">
          <div>
            <dt>Space URI</dt>
            <dd class="mono">{parsedSpace.uri}</dd>
          </div>
          <div>
            <dt>Authority</dt>
            <dd class="mono">{parsedSpace.authority}</dd>
          </div>
          <div>
            <dt>Access</dt>
            <dd>Non-public · members read &amp; write</dd>
          </div>
        </dl>
      </div>

      <div class="flow-card">
        <p class="card-lead"><strong>Invite a household member</strong></p>
        <p class="card-note">
          Share this link so the other member can sign in and send you their DID. The link carries only this
          Space’s address — no account tokens or secrets.
        </p>
        <label class="field-label" for="household-invite-link">Invite link</label>
        <input
          bind:this={inviteInput}
          id="household-invite-link"
          class="link-input mono"
          type="text"
          readonly
          value={inviteLink ?? ''}
          aria-describedby="household-invite-note"
          on:focus={(event) => event.currentTarget.select()}
        />
        <p id="household-invite-note" class="card-note">
          Tap or focus the link to select it if automatic copy isn’t available.
        </p>
        <div class="flow-actions">
          <button type="button" class="secondary-btn" on:click={handleCopy} disabled={!inviteLink}>
            <Icon name="copy" size={18} />
            Copy link
          </button>
          {#if canShare}
            <button type="button" class="secondary-btn" on:click={handleShare} disabled={!inviteLink}>
              <Icon name="share" size={18} />
              Share
            </button>
          {/if}
        </div>
        {#if copyStatus}
          <p class="flow-status" role="status"><Icon name="check-circle" size={16} /> {copyStatus}</p>
        {/if}
        {#if copyError}
          <p class="flow-error" role="alert">{copyError}</p>
        {/if}
        {#if shareError}
          <p class="flow-error" role="alert">{shareError}</p>
        {/if}
      </div>

      <div class="flow-card">
        <div class="members-head">
          <p class="card-lead"><strong>Household members</strong></p>
          {#if isAuthority && !membersLoading}
            <button type="button" class="text-btn small-text" on:click={retryMembers}>
              <Icon name="refresh" size={16} />
              Reload
            </button>
          {/if}
        </div>

        {#if !isAuthority}
          <p class="card-note" role="status">
            Only the Space authority can add or remove members. Sign in as {parsedSpace.authority} to approve
            or remove members. The invite link above still works.
          </p>
        {:else}
          {#if membersLoading}
            <p class="flow-status" role="status"><Icon name="clock" size={16} /> Loading members…</p>
          {/if}
          {#if membersError}
            <div class="members-error">
              <p class="flow-error" role="alert">{membersError}</p>
              <button type="button" class="secondary-btn small-btn" on:click={retryMembers}>
                <Icon name="refresh" size={16} />
                Try again
              </button>
            </div>
          {/if}
          {#if membersLoadedFor === currentSpaceUri && !membersLoading && !membersError && members.length === 0}
            <p class="card-note">No members listed yet. Add a member DID below once the other person shares it.</p>
          {/if}
          {#if members.length > 0 && membersLoadedFor === currentSpaceUri && !membersError}
            <ul class="member-list">
              {#each members as member (member.did)}
                <li class="member-row">
                  <div class="member-info">
                    <span class="member-did mono">{member.did}</span>
                    <span class="member-meta">{memberAccessLabel(member)}</span>
                  </div>
                  {#if member.did !== parsedSpace.authority}
                    {#if confirmRemoveDid === member.did}
                      <div class="remove-confirm" role="group" aria-label="Confirm removing member">
                        <p>
                          Remove this member? They lose access to the household Space. Their local pantry is
                          not deleted.
                        </p>
                        <div class="flow-actions">
                          <button
                            type="button"
                            class="secondary-btn compact-btn"
                            on:click={cancelRemove}
                            disabled={removingDid !== null}
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            class="danger-btn compact-btn"
                            on:click={() => handleRemoveMember(member.did)}
                            disabled={removingDid !== null || !effectiveOnline}
                          >
                            {removingDid === member.did ? 'Removing…' : 'Remove member'}
                          </button>
                        </div>
                      </div>
                    {:else}
                      <button
                        type="button"
                        class="text-btn danger-text remove-btn"
                        aria-label="Remove {member.did} from household"
                        on:click={() => startRemove(member.did)}
                        disabled={removingDid !== null || addingMember || !effectiveOnline}
                      >
                        <Icon name="trash" size={17} />
                        Remove
                      </button>
                    {/if}
                  {/if}
                </li>
              {/each}
            </ul>
          {/if}

          <form class="member-form" on:submit|preventDefault={handleAddMember}>
            <label class="field-label" for="member-did-input">Add member by DID</label>
            <p id="member-did-help" class="card-note">
              Ask the other member to sign in and share their account DID, then approve read and write access.
            </p>
            <div class="add-member-row">
              <input
                id="member-did-input"
                class="text-input mono"
                type="text"
                inputmode="text"
                autocomplete="off"
                autocapitalize="none"
                spellcheck="false"
                placeholder="did:plc:…"
                bind:value={memberDidInput}
                disabled={addingMember}
                aria-invalid={memberInputError ? 'true' : undefined}
                aria-describedby={memberInputError ? 'member-did-help member-did-error' : 'member-did-help'}
              />
              <button
                type="submit"
                class="primary-btn add-btn"
                disabled={actionsDisabled || memberDidInput.trim().length === 0}
              >
                <Icon name="plus" size={18} />
                {addingMember ? 'Adding member…' : 'Approve & add member'}
              </button>
            </div>
            {#if memberInputError}
              <p id="member-did-error" class="flow-error" role="alert">{memberInputError}</p>
            {/if}
          </form>

          {#if addingMember}
            <p class="flow-status" role="status"><Icon name="clock" size={16} /> Waiting for your PDS to add the member…</p>
          {/if}
          {#if removingDid}
            <p class="flow-status" role="status"><Icon name="clock" size={16} /> Waiting for your PDS to remove the member…</p>
          {/if}
          {#if memberActionError}
            <p class="flow-error" role="alert">{memberActionError}</p>
          {/if}
          {#if memberNoticeError}
            <p class="flow-error" role="alert">{memberNoticeError}</p>
          {/if}
          {#if notice}
            <p class="flow-status ok" role="status"><Icon name="check-circle" size={16} /> {notice}</p>
          {/if}
        {/if}
      </div>
    {/if}
  {/if}
</section>

<style>
  .create-space-flow {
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
  .policy-list {
    margin: 0;
    padding-left: 18px;
    display: flex;
    flex-direction: column;
    gap: 6px;
    font-size: 0.79rem;
    line-height: 1.45;
    color: var(--ink-soft);
  }
  .policy-list strong { color: var(--ink); }
  .confirm-row {
    display: flex;
    align-items: flex-start;
    gap: 10px;
    min-height: 44px;
    padding: 10px 12px;
    border-radius: 12px;
    background: #ffffff;
    font-size: 0.79rem;
    line-height: 1.4;
    color: var(--ink);
    cursor: pointer;
  }
  .confirm-row input {
    width: 20px;
    height: 20px;
    margin: 1px 0 0;
    flex-shrink: 0;
    accent-color: var(--green);
  }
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
  .link-input, .text-input {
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
  .link-input:focus, .text-input:focus {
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
  .flow-status.ok { color: var(--petrol); }
  .flow-error {
    margin: 0;
    font-size: 0.79rem;
    line-height: 1.4;
    color: #9e3526;
  }
  .members-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .text-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    border: 0;
    background: transparent;
    color: var(--petrol);
    font: inherit;
    font-size: 0.86rem;
    font-weight: 700;
    min-height: 44px;
    padding: 8px 10px;
    border-radius: 10px;
    cursor: pointer;
    touch-action: manipulation;
  }
  .text-btn:disabled { opacity: 0.45; cursor: default; }
  .small-text { font-size: 0.8rem; padding: 6px 8px; }
  .danger-text { color: var(--coral); }
  .member-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .member-row {
    background: #ffffff;
    border: 0;
    border-radius: 12px;
    padding: 10px 12px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
  }
  .member-info { min-width: 0; flex: 1 1 180px; display: flex; flex-direction: column; gap: 2px; }
  .member-did { color: var(--ink); overflow-wrap: anywhere; }
  .member-meta { font-size: 0.74rem; color: var(--muted); }
  .remove-btn { min-height: 44px; padding: 8px 10px; font-size: 0.8rem; }
  .remove-confirm {
    flex-basis: 100%;
    background: #fff0ed;
    border-radius: 12px;
    padding: 10px 12px;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .remove-confirm p { margin: 0; font-size: 0.79rem; line-height: 1.4; color: var(--ink-soft); }
  .compact-btn { min-height: 44px; padding: 9px 14px; font-size: 0.84rem; }
  .small-btn { min-height: 44px; padding: 9px 14px; font-size: 0.84rem; }
  .members-error { display: flex; flex-direction: column; align-items: flex-start; gap: 6px; }
  .member-form { display: flex; flex-direction: column; gap: 8px; margin-top: 2px; }
  .add-member-row { display: flex; flex-direction: column; gap: 8px; }
  .add-member-row .text-input { flex: 1; min-width: 0; }
  .add-btn { min-height: 48px; width: 100%; }
  @media (min-width: 480px) {
    .add-member-row { flex-direction: row; align-items: stretch; }
    .add-btn { width: auto; flex-shrink: 0; }
  }
  @media (max-width: 360px) {
    .space-details > div { flex-direction: column; gap: 1px; }
    .space-details dt { width: auto; }
  }
</style>
