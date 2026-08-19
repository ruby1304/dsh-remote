# Contributing

1. Read `docs/clean-room-provenance.md` and `docs/product-contract.md`.
2. Do not copy or adapt another remote plugin's source, generated files,
   documentation, tests, or assets.
3. Add focused tests for every authorization, payload, persistence, or rollback
   change.
4. Run `pnpm check` before opening a pull request.
5. Never commit credentials, real hostnames, identities, pairing links, cookies,
   device state, session content, Tunnel credentials, or Cloudflare tokens.
