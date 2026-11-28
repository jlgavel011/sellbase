# 0014 — Report the resolved notification sender

## Decision

`Deps.notificationSender` is an optional method returning the default email From header for a store, or null when unknown. The Edge runtime uses the same resolver for this method and its notification adapter factory, preserving the existing environment override and store fallback behavior.

The existing owner/admin or scoped-token `GET /integrations` response includes optional, nullable `notification_sender`. It exposes only this derived display value. It does not return environment objects, provider credentials, or secret references, and retrieving it does not construct a notification adapter or decrypt credentials.

The SDK inherits the field from the shared route contract. The admin displays unknown/server-configured text when the field is absent or null, so older servers and custom dependencies remain usable without a guessed address. No schema or new endpoint is required.
