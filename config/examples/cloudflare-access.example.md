# Cloudflare Access example

Create a self-hosted application for the full hostname, but route only `/m` in
the tunnel. Configure exactly one `onetimepin` identity provider and enable
automatic redirect to it.

The Allow policy should use both:

```json
{
  "decision": "allow",
  "include": [{ "email": { "email": "you@example.com" } }],
  "require": [{ "login_method": { "id": "OTP_IDENTITY_PROVIDER_ID" } }]
}
```

Do not use `Everyone`, `Bypass`, an email-domain wildcard, or a service token for
the phone PWA. Do not publish `/api`, `/remote`, or a catch-all origin rule.
