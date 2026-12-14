/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * A software passkey for tests: an ES256 key pair that answers WebAuthn
 * registration and sign-in options the way a browser with a platform
 * authenticator would, with real signatures, so the server's checks run
 * unchanged.
 */

import crypto from 'node:crypto';
import { isoCBOR } from '@simplewebauthn/server/helpers';

/** Authenticator data flags: user present, user verified, attested credential data. */
const FLAG_UP = 0x01;
const FLAG_UV = 0x04;
const FLAG_AT = 0x40;

/**
 * @param {Uint8Array|Buffer|string} data
 * @returns {Buffer}
 */
function sha256(data) {
  return crypto.createHash('sha256').update(data).digest();
}

/**
 * @param {number} value
 * @returns {Buffer} Four bytes, big endian.
 */
function uint32(value) {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(value);
  return bytes;
}

/**
 * Create a software passkey bound to `rpId` that answers from `origin`.
 *
 * @param {{ rpId: string, origin: string }} site
 * @returns {{
 *   id: string,
 *   register: (options: object, overrides?: { challenge?: string }) => object,
 *   sign: (options: object, overrides?: { rpId?: string, origin?: string, userVerified?: boolean }) => object,
 * }}
 */
export function createSoftAuthenticator({ rpId, origin }) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  const credentialId = crypto.randomBytes(16);
  const id = credentialId.toString('base64url');
  const cosePublicKey = isoCBOR.encode(
    new Map([
      [1, 2], // kty: EC2
      [3, -7], // alg: ES256
      [-1, 1], // crv: P-256
      [-2, new Uint8Array(Buffer.from(jwk.x, 'base64url'))],
      [-3, new Uint8Array(Buffer.from(jwk.y, 'base64url'))],
    ]),
  );
  let counter = 0;

  return {
    id,

    /** Answer `navigator.credentials.create()` options with a "none" attestation. */
    register(options, overrides = {}) {
      const clientDataJSON = Buffer.from(
        JSON.stringify({ type: 'webauthn.create', challenge: overrides.challenge ?? options.challenge, origin }),
      );
      const idLength = Buffer.alloc(2);
      idLength.writeUInt16BE(credentialId.length);
      const authData = Buffer.concat([
        sha256(rpId),
        Buffer.from([FLAG_UP | FLAG_UV | FLAG_AT]),
        uint32(counter),
        Buffer.alloc(16), // AAGUID
        idLength,
        credentialId,
        Buffer.from(cosePublicKey),
      ]);
      const attestationObject = isoCBOR.encode(
        new Map([
          ['fmt', 'none'],
          ['attStmt', new Map()],
          ['authData', new Uint8Array(authData)],
        ]),
      );
      return {
        id,
        rawId: id,
        type: 'public-key',
        response: {
          clientDataJSON: clientDataJSON.toString('base64url'),
          attestationObject: Buffer.from(attestationObject).toString('base64url'),
          transports: ['internal'],
        },
        clientExtensionResults: {},
        authenticatorAttachment: 'platform',
      };
    },

    /** Answer `navigator.credentials.get()` options with a signature. */
    sign(options, overrides = {}) {
      counter += 1;
      const clientDataJSON = Buffer.from(
        JSON.stringify({ type: 'webauthn.get', challenge: options.challenge, origin: overrides.origin ?? origin }),
      );
      const flags = overrides.userVerified === false ? FLAG_UP : FLAG_UP | FLAG_UV;
      const authenticatorData = Buffer.concat([sha256(overrides.rpId ?? rpId), Buffer.from([flags]), uint32(counter)]);
      const signature = crypto.sign('sha256', Buffer.concat([authenticatorData, sha256(clientDataJSON)]), privateKey);
      return {
        id,
        rawId: id,
        type: 'public-key',
        response: {
          clientDataJSON: clientDataJSON.toString('base64url'),
          authenticatorData: authenticatorData.toString('base64url'),
          signature: signature.toString('base64url'),
        },
        clientExtensionResults: {},
        authenticatorAttachment: 'platform',
      };
    },
  };
}
