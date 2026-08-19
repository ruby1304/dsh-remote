# DSH Remote project map

## Goal

Build an independent, installable phone PWA that controls the same local DSH
process. It is not a second DSH and it is not a public mirror of the desktop
API.

## Provenance boundary

- Repository history starts here and contains no upstream remote-plugin commits.
- Implementation may use public DSH packages and their documented TypeScript
  interfaces.
- Upstream remote-plugin source, assets, prose, tests, emitted bundles, and
  internal names are excluded implementation inputs.
- Previously observed product behavior and security failures are rewritten as
  implementation-neutral acceptance criteria in `docs/product-contract.md`.

## Runtime path

```text
Phone PWA
  -> user-owned HTTPS identity gate
  -> user-owned tunnel or reverse proxy exposing only /m
  -> @ruby1304/dsh-remote inside the existing DSH process
  -> ctx.apiProxy
  -> the same sessions and agents running on this machine
```

## Code areas

| Path | Responsibility |
| --- | --- |
| `src/index.ts` | DSH plugin entry and lifecycle |
| `src/http.ts` | loopback/public request trust checks and headers |
| `src/pairing.ts` | one-time pairing, device credential digests, expiry, revocation |
| `src/contract.ts` | strict phone request schemas |
| `src/bridge.ts` | allowlisted calls into public `ctx.apiProxy` methods |
| `src/routes.ts` | `/m` and loopback control-plane handlers |
| `src/client/` | independent mobile application source |
| `src/setup/` | provider-optional setup contract and Cloudflare adapter |
| `assets/` | generated mobile bundle and static PWA shell |
| `tests/` | contract, auth, stream, recovery, build, and release checks |

## Non-negotiable security properties

- DSH remains bound to `127.0.0.1`.
- Public ingress exposes only `/m` and preserves the external Host header.
- Device cookies are Secure, HttpOnly, SameSite=Strict, and scoped to `/m`.
- Phone requests use an explicit method allowlist plus exact payload schemas.
- Phone-created sessions cannot select an arbitrary working directory.
- Phone prompts are text-only and cannot invoke slash commands.
- Approvals are allow-once or reject only; question answers echo the Host rpcId.
- Revocation and expiry close live streams.
- APIs and pairing material are never cached by the Service Worker.
- Model-authored markup is rendered as text in v1; no external image loads.
- Normal runtime does not download software, run a package manager, start a
  tunnel, update itself, or modify DSH trust settings.
