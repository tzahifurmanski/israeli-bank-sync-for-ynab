# 2. Store all credentials in 1Password and read them with the CLI

- **Status:** Amended by [#55](0055-keep-every-credential-in-one-1password-note-read-once-at-boot.md)
- **Date:** 2026-02-05
- **Area:** Credentials and security
- **Original title:** 1Password for Credentials
- **Since then:** The app now reads one consolidated note, once, at boot ([#55](0055-keep-every-credential-in-one-1password-note-read-once-at-boot.md)). The per-field read described here remains for the MCP servers and the fallback scripts.

**Decision:** Store all credentials in 1Password, retrieve via CLI

**Rationale:**
- Secure credential storage
- No secrets in code or environment files
- Easy rotation without code changes
- Multi-account support via separate items

**Implementation:**
- `op read "op://vault/item/field"` at runtime
- Configurable vault name via environment variable
