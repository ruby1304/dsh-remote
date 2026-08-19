# Product contract

This document is deliberately implementation-neutral. It records what the
community plugin must do without importing another remote plugin's source,
layout, prose, assets, or tests.

## User outcome

A phone can install a PWA, authenticate through the owner's HTTPS identity
layer, pair once with a short-lived link generated on the computer, browse the
computer's existing DSH sessions, read conversation history, send text, stop an
active turn, answer approval prompts, and answer structured questions.

All work continues inside the existing DSH process and its existing sessions.

## Phone capabilities

- List non-blank sessions with running state and available title metadata.
- Create a session using the Host's configured default directory only.
- Load bounded history pages and reconcile after reconnecting.
- Send one non-empty text prompt in queue or steer mode.
- Stop the current turn without deleting queued work.
- Answer an approval with `allowed-once` or `rejected`.
- Answer one complete structured-question batch using the original Host rpcId.
- Receive live session, status, queue, approval, and question frames.

## Explicit exclusions

- No arbitrary native `/api` forwarding.
- No working-directory picker or phone-supplied cwd.
- No model/provider or permission-mode mutation in v1.
- No slash commands, attachments, downloads, file browsing, settings, secrets,
  plugin installation, update execution, or shell endpoint.
- No multi-user tenancy. One DSH owner may pair multiple explicitly named
  devices.

## Pairing and revocation

- Only a loopback, same-origin desktop request may mint or revoke pairing state.
- A pairing secret is random, single-use, expires quickly, and is placed in the
  URL fragment rather than the HTTP query.
- A device receives a different random credential. Only its SHA-256 digest and
  metadata are persisted.
- Device credentials have absolute expiry and can be revoked individually or
  all at once.
- Revocation or expiry aborts every active event stream for that device.

## Public boundary

- A user-owned identity-aware proxy is the outer authentication layer.
- The proxy forwards exactly `/m` and descendants, with a final 404 rule.
- The proxy must not publish desktop control routes or native DSH `/api`.
- The public Host header must reach DSH unchanged and must never be added to
  DSH `trusted-host` configuration.

## Setup wizard

The optional Cloudflare adapter is an explicit local desktop action:

1. Preflight the local DSH binding, `cloudflared` binary, account access, zone,
   hostname, identity, launchd availability, and existing resources.
2. Show an immutable plan and ownership boundaries.
3. Require confirmation before apply.
4. Create isolated tunnel, DNS, Access app, and policy resources; only reuse an
   existing account-level OTP identity provider. Record durable intent before
   every creation.
5. Verify local routing, ingress, DNS, Access OTP, PWA shell, and final 404.
6. Roll back only unchanged resources proven to have been created by the
   wizard. Retain account-global identity providers.

The token may be supplied for one request or read from an explicitly configured
macOS Keychain item. It is never persisted, reflected, or logged.
