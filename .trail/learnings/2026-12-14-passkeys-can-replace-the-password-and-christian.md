---
title: "Passkeys can replace the password, and every change to the sign-in needs a fresh confirmation"
author: Christian
date: 2026-12-14
branch: master
cost: { minutes: 50, tokens: 495047 }
id: l-a5cacf3e
scope: repo
status: active
src: agent
touches:
  - lib/storage/migrations/015.passkeys.js
  - lib/storage/passkeyStorage.js
  - lib/config.js
  - lib/security/passkeys.js
  - lib/transport/router.js
  - test/helpers/softAuthenticator.js
  - test/api.passkeys.test.js
  - src/services/passkeys.js
  - src/components/settings/IdentityCheck.jsx
  - src/components/settings/SignInSettings.jsx
---

## Decided
- Passkeys (WebAuthn, @simplewebauthn) can replace the password: once one exists, the password sign-in can be switched off. Recovery is AUTH_FORCE_PASSWORD_LOGIN=1 in .env, so only someone with shell access gets the password back.
- The switch lives in the settings table, not in .env: it applies at once without a restart, and backups leave it out (a restored "off" on a server without passkeys would lock the admin out). Passkeys are not backed up either, they belong to the host name.
- The relying party comes from the request host (req.hostname, X-Forwarded-Host with TRUST_PROXY). Safe because the browser binds a passkey to its site; each passkey stores its rp_id and only signs in there.
- Every change of the sign-in (add/remove passkey, the switch, new password, a changed AUTH_* key in General settings, a backup restore whose .env changes an AUTH_* key) needs a confirmation from the last 5 minutes. Signing in counts. Confirming only works with what signs in: with the password off, only a passkey.
- Turning the password off needs a passkey confirmation (proves one works on this address) and ends every other session.
- Password changes moved from General settings to their own route, min 12 chars.
The attempt window (LOGIN_MAX_REQUESTS per LOGIN_WINDOW_MS) counts every sign-in, successful ones too. A success now clears it along with the failure lockout. Someone who only guesses never succeeds, so the reset gives an attacker nothing.

## Tried and ruled out
- Passkey as second factor or as plain alternative: the alternative adds no security while the password still works, 2FA was judged too much friction for a single admin.
- Counting failed passkey sign-ins toward the 12 h IP lockout: a signature cannot be guessed, and a passkey still in the browser after it was deleted here would lock the admin out for nothing.

## Watch out
- A backup restore with settings rewrites every .env key including AUTH_PASSWORD_HASH. That is why the restore route checks for AUTH_* changes; any new path that writes Hawkeye's .env needs the same gate.
- Confirmation refusals answer 403 needsConfirmation or 422, never 401: the client sends every 401 to the login page.
- Browsers offer passkeys only over HTTPS or on localhost. The dev server on http://localhost:3042 works for testing.

In the code: lib/security/passkeys.js, lib/security/session.js (confirmedUntil, destroyOtherSessions), requireConfirmation in lib/transport/router.js, restoreChangesSignIn in lib/service/restoreService.js, migration 015.passkeys.js, src/components/settings/SignInSettings.jsx and IdentityCheck.jsx, test/helpers/softAuthenticator.js (software passkey with real ES256 signatures for tests).
With a strict local limit (LOGIN_MAX_REQUESTS=2 in the maintainer's dev .env), "sign in, sign out, sign in" ended in a 429 that looked like a broken passkey. The state is in memory: a backend restart clears it.

In the code: clearLoginAttempts in lib/security/auth.js (was clearFailedAttempts), called by the password login, the passkey login and the password confirmation in lib/transport/router.js.
