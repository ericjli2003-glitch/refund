# Shopify offline token diagnostics

Filter application logs for `Shopify offline token`. These events cover
`unauthenticated.admin` calls, including directory maintenance. They exclude
interactive authentication, webhook authentication and customer OAuth.
Routine reuse of a valid token is silent. Events omit shop identifiers,
session data and error bodies.

| Outcome | What to check |
| --- | --- |
| `refreshed` | The SDK obtained a replacement and storage confirmed the save. |
| `load_failed` | Check database connectivity and session schema compatibility. |
| `missing_session` | Check for uninstall or incomplete installation before requesting reauthorization. |
| `missing_refresh_token` | Access expires within five minutes or has expired and the SDK lacks a refresh token. Check the refresh columns and ask an installed merchant to reopen the app if needed. |
| `refresh_failed` | If `refreshExpired` is true, the stored refresh expiry has passed. Reauthorize the installation. Otherwise check connectivity and app configuration. An absent expiry flag means the timestamp was unavailable. |
| `store_failed` | Check database writes promptly. A rotated token may have been lost and reauthorization may be necessary. |
| `admin_failed` | Context creation failed outside the identified load and refresh steps. Inspect the calling job's failure counts. |

The SDK handles refresh and can mask upstream errors as HTTP 500. A failed
refresh alone does not establish uninstall. Avoid logging token payloads or
manually replaying refresh requests. When upgrading the SDK, verify its
five-minute refresh window against the diagnostic classifier and run the
mocked rotation test.
