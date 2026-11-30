# 12. Use a phone-call OTP for OneZero sign-in

- **Status:** Active
- **Date:** 2026-02-08
- **Area:** Providers and patches
- **Original title:** OneZero OTP: CALL_OTP over SMS/Email (2026-02-08)

**Decision:** Use phone call OTP for OneZero authentication bootstrap

**Rationale:**
- SMS_OTP blocked by Twilio for the phone number prefix
- EMAIL_OTP tokens are rejected by `getIdToken` endpoint (only SMS/CALL tokens work as long-term tokens)
- CALL_OTP reliably provides a valid long-term token
