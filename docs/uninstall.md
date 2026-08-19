# Uninstall

Do not remove the package first if the wizard created Cloudflare resources.

1. Open the local `/remote/` page and revoke all paired devices.
2. In HTTPS setup, provide the same scoped Token or configured Keychain source
   and choose **Safe rollback**.
3. Confirm the result says `rolled-back`. OTP identity providers, logs, and the
   setup journal are intentionally retained.
4. Remove the package from the profile:

   ```bash
   dsh plugin --profile web remove @ruby1304/dsh-remote
   ```

5. Restart the profile and confirm `/m/`, `/remote/`, and
   `/api/dsh-remote/status` are no longer registered.

If rollback reports drift or ambiguous ownership, it deliberately deletes
nothing. Inspect the named resources shown by the UI in Cloudflare, resolve the
drift manually, and retry. Never delete resources by a guessed name.
