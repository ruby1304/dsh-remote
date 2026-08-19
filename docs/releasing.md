# Releasing

1. Start from a clean worktree and run `pnpm install --frozen-lockfile`.
2. Update `package.json` and `src/version.ts` together.
3. Run `pnpm release:check`.
4. Inspect the complete `npm pack --dry-run --ignore-scripts` file list and
   unpack the real tarball into a temporary directory.
5. Install that tarball into a disposable DSH profile bound to loopback on a
   non-production port. Verify `/remote/`, `/m/`, strict API rejection, pairing,
   session list/history/prompt/cancel, approvals/questions, stream revocation,
   and uninstall.
6. Publish the exact verified commit and tarball. Never publish from a dirty
   tree or from an output directory that was not cleaned by the build.
7. Create a GitHub release with the tarball checksum and the verification
   summary.

Cloudflare live verification uses a disposable hostname and rollback. Creating
or deleting persistent Cloudflare resources is a separate operator-confirmed
step; unit tests use a fake API and never touch an account.
