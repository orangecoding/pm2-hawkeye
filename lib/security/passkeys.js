/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * Passkey sign-in (WebAuthn) and the switch that turns the password sign-in
 * off.
 *
 * The relying party is the host the dashboard is opened on: `req.hostname`
 * and `req.host`, which follow `X-Forwarded-Host` / `X-Forwarded-Proto` when
 * `TRUST_PROXY` is on. A passkey keeps the host it was created on (`rp_id`)
 * and only signs in there. Taking the host from the request is safe: the
 * browser binds every passkey to the site that created it, so a page on
 * another host can never get a signature from it, whatever Host header
 * reaches this server.
 *
 * Every passkey must verify the user (PIN, fingerprint, face) and be
 * discoverable, so the sign-in needs no username. Sign-in challenges are kept
 * in memory, single use and for five minutes; the challenge of a new passkey
 * lives on the session that asked for it.
 *
 * The password sign-in can be turned off once a passkey exists. It stays on
 * while there is no passkey at all, and `AUTH_FORCE_PASSWORD_LOGIN=1` in the
 * .env file turns it back on for emergencies.
 */

import crypto from 'node:crypto';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';
import config from '../config.js';
import { getSetting, setSetting } from '../storage/alertingSettingsStorage.js';
import { isMaintenanceError, noteSkippedWrite } from '../storage/db.js';
import {
  addPasskey,
  countPasskeys,
  deletePasskey,
  getPasskey,
  listPasskeys,
  markPasskeyUsed,
} from '../storage/passkeyStorage.js';

/** Settings key of the password switch: '0' turns the password sign-in off. */
export const PASSWORD_LOGIN_KEY = 'auth.passwordLogin';

/** How long a passkey ceremony may take, in the browser and on the server. */
const CEREMONY_TTL_MS = 5 * 60_000;

/** Upper bound of pending sign-in challenges, so callers without a session cannot grow the map. */
const MAX_PENDING_CHALLENGES = 1000;

/** Longest passkey name. */
const MAX_NAME_LENGTH = 64;

/** Name shown in the passkey prompt of the browser and the password manager. */
const RP_NAME = 'pm2-hawkeye';

/**
 * Sign-in challenges handed out and not used yet, challenge -> expiry. All
 * expire after the same time, so insertion order is expiry order.
 *
 * @type {Map<string, number>}
 */
const pendingChallenges = new Map();

// Relying party ───────────────────────────────────────────────────────────

/**
 * The relying party of a request: the host name passkeys are bound to and
 * the origins a ceremony may come from. Plain HTTP is accepted only for
 * localhost, the one place browsers offer passkeys without HTTPS.
 *
 * @param {import('express').Request} req
 * @returns {{ rpID: string, origins: string[] }}
 */
export function relyingParty(req) {
  const rpID = req.hostname;
  const origins = [`https://${req.host}`];
  if (rpID === 'localhost' || rpID.endsWith('.localhost')) origins.push(`http://${req.host}`);
  return { rpID, origins };
}

/**
 * The WebAuthn user handle of the administrator. Derived from the username,
 * so it needs no storage and stays the same for every passkey; it holds no
 * readable personal data.
 *
 * @returns {Uint8Array}
 */
function userHandle() {
  const name = config.AUTH_USERNAME.trim().toLowerCase();
  return new Uint8Array(crypto.createHash('sha256').update(`pm2-hawkeye:${name}`, 'utf8').digest());
}

// Password switch ─────────────────────────────────────────────────────────

/**
 * Whether a password signs in, and why.
 *
 * @returns {Promise<{ enabled: boolean, setting: boolean, forced: boolean }>} `setting`
 *   is the switch in Settings, `forced` the emergency key in .env. `enabled`
 *   is the outcome: on when forced, when no passkey exists, or when switched on.
 */
export async function passwordLoginState() {
  const setting = (await getSetting(PASSWORD_LOGIN_KEY)) !== '0';
  const forced = config.AUTH_FORCE_PASSWORD_LOGIN;
  return { enabled: forced || setting || (await countPasskeys()) === 0, setting, forced };
}

/**
 * Whether the password signs in right now. `AUTH_FORCE_PASSWORD_LOGIN=1`
 * answers without the database, so the password still signs in while the
 * database is away.
 *
 * @param {{ forced?: boolean }} [options] - `forced` stands in for the .env key, for tests.
 * @returns {Promise<boolean>}
 * @throws {import('../storage/postgresAdapter.js').DatabaseUnavailableError} When the switch or the passkeys cannot be read.
 */
export async function isPasswordLoginEnabled({ forced = config.AUTH_FORCE_PASSWORD_LOGIN } = {}) {
  if (forced) return true;
  return (await passwordLoginState()).enabled;
}

/**
 * Turn the password sign-in on or off. Off needs a passkey, and a
 * confirmation with a passkey, which proves one works on this host: otherwise
 * the switch could lock the administrator out.
 *
 * @param {boolean} enabled
 * @param {import('./session.js').Session} session - A session with a recent confirmation.
 * @returns {Promise<{ ok: true } | { ok: false, status: number, error: string }>}
 */
export async function setPasswordLogin(enabled, session) {
  if (typeof enabled !== 'boolean') return { ok: false, status: 400, error: '"enabled" must be true or false.' };
  if (!enabled) {
    if ((await countPasskeys()) === 0) {
      return { ok: false, status: 409, error: 'Add a passkey before you turn the password sign-in off.' };
    }
    if (session.confirmedWith !== 'passkey') {
      return {
        ok: false,
        status: 409,
        error: 'Confirm with a passkey first, so it is certain one works on this address.',
      };
    }
  }
  await setSetting(PASSWORD_LOGIN_KEY, enabled ? '1' : '0');
  return { ok: true };
}

// Sign-in with a passkey ──────────────────────────────────────────────────

/**
 * Remember a sign-in challenge, dropping expired ones and, when the map is
 * full, the oldest.
 *
 * @param {string} challenge
 */
function rememberChallenge(challenge) {
  const now = Date.now();
  for (const [key, expiresAt] of pendingChallenges) {
    if (expiresAt > now && pendingChallenges.size < MAX_PENDING_CHALLENGES) break;
    pendingChallenges.delete(key);
  }
  pendingChallenges.set(challenge, now + CEREMONY_TTL_MS);
}

/**
 * Use up a sign-in challenge. True only for a challenge this server handed
 * out within the last five minutes and that was not used before.
 *
 * @param {string} challenge
 * @returns {boolean}
 */
function takeChallenge(challenge) {
  const expiresAt = pendingChallenges.get(challenge);
  pendingChallenges.delete(challenge);
  return expiresAt !== undefined && expiresAt > Date.now();
}

/**
 * Options for `navigator.credentials.get()`: a fresh challenge for the host
 * of the request. No credentials are listed, so the browser offers every
 * passkey it holds for this host.
 *
 * @param {import('express').Request} req
 * @returns {Promise<object>} PublicKeyCredentialRequestOptionsJSON.
 */
export async function createSignInOptions(req) {
  const { rpID } = relyingParty(req);
  const options = await generateAuthenticationOptions({
    rpID,
    userVerification: 'required',
    timeout: CEREMONY_TTL_MS,
  });
  rememberChallenge(options.challenge);
  return options;
}

/**
 * Check a passkey signature from the browser: a stored passkey of this host,
 * a challenge from `createSignInOptions`, user verification, and a valid
 * signature. Records the new counter on success, except during a database
 * migration, which skips the record and counts it.
 *
 * @param {import('express').Request} req
 * @param {unknown} response - AuthenticationResponseJSON from the browser.
 * @returns {Promise<{ ok: true, passkey: import('../storage/passkeyStorage.js').Passkey } | { ok: false, reason: string }>}
 */
export async function verifyPasskeySignIn(req, response) {
  const id = response && typeof response === 'object' ? response.id : undefined;
  if (typeof id !== 'string' || !/^[\w-]{1,1024}$/.test(id)) return { ok: false, reason: 'malformed response' };

  const { rpID, origins } = relyingParty(req);
  const passkey = await getPasskey(id);
  if (!passkey) return { ok: false, reason: 'unknown passkey' };
  if (passkey.rpId !== rpID) return { ok: false, reason: `passkey of another host (${passkey.rpId})` };

  let verification;
  try {
    verification = await verifyAuthenticationResponse({
      response,
      expectedChallenge: takeChallenge,
      expectedOrigin: origins,
      expectedRPID: rpID,
      credential: {
        id: passkey.id,
        publicKey: passkey.publicKey,
        counter: passkey.counter,
        transports: passkey.transports,
      },
      requireUserVerification: true,
    });
  } catch (error) {
    return { ok: false, reason: error.message };
  }
  if (!verification.verified) return { ok: false, reason: 'signature not verified' };

  try {
    await markPasskeyUsed(passkey.id, verification.authenticationInfo.newCounter, Date.now());
  } catch (error) {
    // During a database migration the sign-in works, its record is skipped.
    if (!isMaintenanceError(error)) throw error;
    noteSkippedWrite('passkey sign-in record');
  }
  return { ok: true, passkey };
}

// Adding and removing passkeys ────────────────────────────────────────────

/**
 * A passkey as the Settings page shows it, without the key itself.
 *
 * @param {import('../storage/passkeyStorage.js').Passkey} passkey
 * @returns {{ id: string, name: string, rpId: string, createdAt: number, lastUsedAt: number|null }}
 */
function publicPasskey(passkey) {
  return {
    id: passkey.id,
    name: passkey.name,
    rpId: passkey.rpId,
    createdAt: passkey.createdAt,
    lastUsedAt: passkey.lastUsedAt,
  };
}

/**
 * Every passkey without its key, oldest first.
 *
 * @returns {Promise<ReturnType<typeof publicPasskey>[]>}
 */
export async function listPublicPasskeys() {
  return (await listPasskeys()).map(publicPasskey);
}

/**
 * Options for `navigator.credentials.create()`, for a new passkey on the
 * host of the request. The challenge is kept on the session. Passkeys this
 * host already has are excluded, so one authenticator is not added twice.
 *
 * @param {import('express').Request} req
 * @param {import('./session.js').Session} session
 * @returns {Promise<object>} PublicKeyCredentialCreationOptionsJSON.
 */
export async function createPasskeyOptions(req, session) {
  const { rpID } = relyingParty(req);
  const known = await listPasskeys();
  const options = await generateRegistrationOptions({
    rpName: RP_NAME,
    rpID,
    userID: userHandle(),
    userName: config.AUTH_USERNAME,
    userDisplayName: config.AUTH_USERNAME,
    attestationType: 'none',
    timeout: CEREMONY_TTL_MS,
    excludeCredentials: known
      .filter((passkey) => passkey.rpId === rpID)
      .map((passkey) => ({ id: passkey.id, transports: passkey.transports })),
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
  });
  session.passkeyRegistration = { challenge: options.challenge, rpID, expiresAt: Date.now() + CEREMONY_TTL_MS };
  return options;
}

/**
 * Check a passkey name: trimmed, 1 to 64 characters, no control characters.
 *
 * @param {unknown} name
 * @returns {string|null} The name to store, or null when it is not usable.
 */
function checkName(name) {
  if (typeof name !== 'string') return null;
  const trimmed = name.trim();
  // eslint-disable-next-line no-control-regex -- control characters are what is refused here.
  if (!trimmed || trimmed.length > MAX_NAME_LENGTH || /[\u0000-\u001f\u007f-\u009f]/.test(trimmed)) return null;
  return trimmed;
}

/**
 * Verify and store a new passkey from the browser's answer to
 * `createPasskeyOptions`. The challenge on the session is used up either way.
 *
 * @param {import('express').Request} req
 * @param {import('./session.js').Session} session
 * @param {{ name?: unknown, response?: unknown }} body
 * @returns {Promise<{ ok: true, passkey: ReturnType<typeof publicPasskey> } | { ok: false, status: number, error: string }>}
 */
export async function addPasskeyFromResponse(req, session, body) {
  const pending = session.passkeyRegistration;
  session.passkeyRegistration = null;

  const name = checkName(body.name);
  if (!name) return { ok: false, status: 400, error: `Give the passkey a name of 1 to ${MAX_NAME_LENGTH} characters.` };
  if (!pending || pending.expiresAt <= Date.now()) {
    return { ok: false, status: 400, error: 'The passkey prompt expired. Start again.' };
  }

  const { rpID, origins } = relyingParty(req);
  if (rpID !== pending.rpID) return { ok: false, status: 400, error: 'The address changed. Start again.' };

  let verification;
  try {
    verification = await verifyRegistrationResponse({
      response: body.response,
      expectedChallenge: pending.challenge,
      expectedOrigin: origins,
      expectedRPID: rpID,
      requireUserVerification: true,
    });
  } catch (error) {
    return { ok: false, status: 400, error: `The passkey could not be verified: ${error.message}` };
  }
  if (!verification.verified) return { ok: false, status: 400, error: 'The passkey could not be verified.' };

  const { credential } = verification.registrationInfo;
  if (await getPasskey(credential.id)) return { ok: false, status: 409, error: 'This passkey is already added.' };

  await addPasskey({
    id: credential.id,
    publicKey: credential.publicKey,
    counter: credential.counter,
    transports: credential.transports ?? [],
    rpId: rpID,
    name,
    createdAt: Date.now(),
  });
  return { ok: true, passkey: publicPasskey(await getPasskey(credential.id)) };
}

/**
 * Remove a passkey. The last one cannot go while the password sign-in is
 * switched off, or nobody could sign in any more.
 *
 * @param {string} id
 * @returns {Promise<{ ok: true } | { ok: false, status: number, error: string }>}
 */
export async function removePasskey(id) {
  if (!(await getPasskey(id))) return { ok: false, status: 404, error: 'No such passkey.' };
  if ((await countPasskeys()) === 1 && !(await passwordLoginState()).setting) {
    return { ok: false, status: 409, error: 'This is the last passkey. Turn the password sign-in on first.' };
  }
  await deletePasskey(id);
  return { ok: true };
}
