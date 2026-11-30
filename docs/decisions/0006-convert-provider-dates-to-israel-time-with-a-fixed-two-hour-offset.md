# 6. Convert provider dates to Israel time with a fixed two-hour offset

- **Status:** Superseded by [#34](0034-compute-israel-dates-with-intl-not-a-hand-coded-offset.md)
- **Date:** 2026-02-05
- **Area:** Sync and matching
- **Original title:** UTC→Israel Timezone Handling
- **Since then:** The fixed two-hour offset dated every summer row one day early. Dates now follow the real time-zone rules ([#34](0034-compute-israel-dates-with-intl-not-a-hand-coded-offset.md)).

**Decision:** Add 2-hour offset to convert UTC dates

**Rationale:**
- israeli-bank-scrapers returns dates with "Z" (UTC) suffix
- 22:00 UTC = 00:00 Israel time (next day)
- Simple offset works for most cases
- ±1 day matching window handles edge cases
