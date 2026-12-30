import { PANTRY_SPACE_NSID } from '../shared/records.ts';

/** Stable public HTTPS origin that hosts the PWA and its OAuth client metadata. */
export const PANTRY_PUBLIC_ORIGIN = 'https://pantry.grrrck.xyz';

/** Root URL of the static app; also the single OAuth redirect URI. */
export const PANTRY_APP_URL = `${PANTRY_PUBLIC_ORIGIN}/`;

/** Static, publicly hosted OAuth client metadata path. */
export const PANTRY_CLIENT_METADATA_PATH = '/client-metadata.json';

/** OAuth `client_id`: the exact URL where the static metadata document is served. */
export const PANTRY_CLIENT_ID = `${PANTRY_PUBLIC_ORIGIN}${PANTRY_CLIENT_METADATA_PATH}`;

/** OAuth `redirect_uri` on the exact public origin and root path. */
export const PANTRY_REDIRECT_URI = PANTRY_APP_URL;

/** Static app logo advertised in the OAuth client metadata. */
export const PANTRY_LOGO_URI = `${PANTRY_PUBLIC_ORIGIN}/icons/icon-192.png`;

/** Mandatory atproto OAuth scope; the SDK rejects client metadata without it. */
export const PANTRY_SCOPE_ATPROTO = 'atproto';

/** Authority selector for the Pantry Space scope: the user's own and member Spaces. */
export const PANTRY_SPACE_AUTHORITY = '*';

/** Space management actions needed to create and administer a Pantry household Space. */
export const PANTRY_SPACE_MANAGE_ACTIONS = ['create', 'update', 'delete'] as const;

export type PantrySpaceManageAction = (typeof PANTRY_SPACE_MANAGE_ACTIONS)[number];

const MANAGE_QUERY = PANTRY_SPACE_MANAGE_ACTIONS.map((action) => `&manage=${action}`).join('');

/** Single Pantry Space scope token: member access plus authority management. */
export const PANTRY_SPACE_SCOPE = `space:${PANTRY_SPACE_NSID}?authority=${PANTRY_SPACE_AUTHORITY}${MANAGE_QUERY}`;

/** Pantry-only OAuth scope string declared by the client metadata. */
export const PANTRY_CLIENT_SCOPE = `${PANTRY_SCOPE_ATPROTO} ${PANTRY_SPACE_SCOPE}`;

/**
 * Build the OAuth scope request for a Pantry member. The builder takes no
 * caller-supplied scopes, so requests stay limited to the mandatory `atproto`
 * scope and the Pantry Space type (the spike 1.3.1 combined scope string).
 */
export function buildPantryScope(): string {
  return PANTRY_CLIENT_SCOPE;
}

export type PantryClientMetadata = {
  client_id: string;
  client_name: string;
  client_uri: string;
  logo_uri: string;
  redirect_uris: string[];
  scope: string;
  grant_types: string[];
  response_types: string[];
  token_endpoint_auth_method: 'none';
  application_type: 'web';
  dpop_bound_access_tokens: true;
};

/**
 * Public browser OAuth client metadata. This object must stay identical to the
 * static `public/client-metadata.json` served at `PANTRY_CLIENT_ID`; the test
 * suite enforces that equality so the app can bundle it without a startup fetch.
 */
export const PANTRY_CLIENT_METADATA: PantryClientMetadata = {
  client_id: PANTRY_CLIENT_ID,
  client_name: 'Pantry',
  client_uri: PANTRY_APP_URL,
  logo_uri: PANTRY_LOGO_URI,
  redirect_uris: [PANTRY_REDIRECT_URI],
  scope: PANTRY_CLIENT_SCOPE,
  grant_types: ['authorization_code', 'refresh_token'],
  response_types: ['code'],
  token_endpoint_auth_method: 'none',
  application_type: 'web',
  dpop_bound_access_tokens: true
};
