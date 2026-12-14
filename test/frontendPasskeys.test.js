/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

import { expect } from 'chai';
import { describePasskeyError, suggestPasskeyName } from '../src/services/passkeys.js';

describe('frontend passkey helpers', () => {
  describe('suggestPasskeyName', () => {
    it('names the device from the user agent', () => {
      expect(
        suggestPasskeyName('Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 Safari/604.1'),
      ).to.equal('iPhone');
      expect(suggestPasskeyName('Mozilla/5.0 (Linux; Android 16; Pixel 10) Chrome/140.0 Mobile')).to.equal('Android');
      expect(suggestPasskeyName('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari/605.1.15')).to.equal('Mac');
      expect(suggestPasskeyName('Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/140.0')).to.equal('Windows');
    });

    it('falls back to a plain name', () => {
      expect(suggestPasskeyName('curl/8.0')).to.equal('Passkey');
    });
  });

  describe('describePasskeyError', () => {
    it('explains a closed prompt', () => {
      const cause = Object.assign(new Error('denied'), { name: 'NotAllowedError' });
      expect(describePasskeyError(Object.assign(new Error('x'), { cause }))).to.equal(
        'The passkey prompt was closed or timed out.',
      );
    });

    it('explains an address that cannot use passkeys', () => {
      expect(describePasskeyError({ code: 'ERROR_INVALID_RP_ID', message: 'x' })).to.match(/over HTTPS/);
    });

    it('explains a device that already holds a passkey', () => {
      expect(describePasskeyError({ code: 'ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED' })).to.match(/already holds/);
    });

    it('passes other messages through', () => {
      expect(describePasskeyError(new Error('Something else'))).to.equal('Something else');
    });
  });
});
