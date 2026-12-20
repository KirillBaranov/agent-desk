## Summary

<!-- Describe what this PR changes and why. -->

## Type of Change

- [ ] Bug fix (`fix`)
- [ ] New feature (`feat`)
- [ ] Security hardening (`security`)
- [ ] Documentation / examples (`docs`)
- [ ] CI / tooling / maintenance (`chore`)

## Verification

- [ ] `npx tsc --noEmit`
- [ ] `npm run build`
- [ ] `bash -n install.sh` (if installer changed)
- [ ] `npm test`
- [ ] `npm run bench` (if browser/desktop/security/SSE/UI behavior changed)

<!-- Paste relevant test/benchmark output or screenshots for UI changes. -->

## Security & Privacy Checklist

- [ ] No tokens, cookies, passwords, or personal local paths added to code, logs, fixtures, or screenshots.
- [ ] No wildcard CORS (`*`) or weakened loopback `Host` / `Origin` checks.
- [ ] `deniedApps` password-manager protections remain intact.
- [ ] Any new files written under `~/.agent-desk` use private permissions (`0700` dirs / `0600` files).
