/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * Browser side of the passkey sign-in, shared by the login page and the
 * Settings pages. The WebAuthn calls themselves come from
 * `@simplewebauthn/browser`; this module adds what both pages need around them.
 */

import { browserSupportsWebAuthn, startAuthentication, startRegistration } from '@simplewebauthn/browser';

export { startAuthentication, startRegistration };

/** Shortest password the server accepts on the Sign-in page. */
export const MIN_PASSWORD_LENGTH = 12;

/**
 * Whether this page can use passkeys at all. Browsers offer them only in a
 * secure context: HTTPS, or plain HTTP on localhost.
 *
 * @returns {boolean}
 */
export function passkeysSupported() {
  return typeof window !== 'undefined' && window.isSecureContext === true && browserSupportsWebAuthn();
}

/**
 * Plain words for a failed passkey prompt.
 *
 * @param {unknown} error - What `startAuthentication` or `startRegistration` threw.
 * @returns {string}
 */
export function describePasskeyError(error) {
  const name = error?.cause?.name ?? error?.name;
  const code = error?.code;
  if (name === 'NotAllowedError' || name === 'AbortError' || code === 'ERROR_CEREMONY_ABORTED') {
    return 'The passkey prompt was closed or timed out.';
  }
  if (code === 'ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED' || name === 'InvalidStateError') {
    return 'This device already holds a passkey for this address.';
  }
  if (code === 'ERROR_INVALID_DOMAIN' || code === 'ERROR_INVALID_RP_ID' || name === 'SecurityError') {
    return 'This address cannot use passkeys. Open Hawkeye by its domain name over HTTPS.';
  }
  return error?.message || 'The passkey prompt failed.';
}

/**
 * A name for a new passkey, from the device the browser runs on.
 *
 * @param {string} [userAgent]
 * @returns {string}
 */
export function suggestPasskeyName(userAgent = typeof navigator === 'undefined' ? '' : navigator.userAgent) {
  const devices = [
    [/iPhone/, 'iPhone'],
    [/iPad/, 'iPad'],
    [/Android/, 'Android'],
    [/Macintosh|Mac OS X/, 'Mac'],
    [/Windows/, 'Windows'],
    [/CrOS/, 'Chromebook'],
    [/Linux/, 'Linux'],
  ];
  return devices.find(([pattern]) => pattern.test(userAgent))?.[1] ?? 'Passkey';
}

/**
 * What may confirm the identity, from the answer of GET /api/auth/sign-in:
 * the password while it signs in, a passkey when one exists for this address.
 *
 * @param {{ passwordLogin: { enabled: boolean }, passkeys: { rpId: string }[], rpId: string }} state
 * @returns {{ password: boolean, passkey: boolean }}
 */
export function confirmMethodsOf(state) {
  return {
    password: state.passwordLogin.enabled,
    passkey: state.passkeys.some((passkey) => passkey.rpId === state.rpId),
  };
}
