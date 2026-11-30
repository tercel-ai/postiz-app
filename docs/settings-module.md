# Settings Module

## Overview

Generic key-value configuration store backed by the `Settings` table in PostgreSQL. Supports any JSON-compatible value type. Designed to be a unified place for application configuration, similar to aisee_orchestrator's `config_service`.

## Database Schema

```prisma
model Settings {
  id          String   @id @default(uuid())
  key         String   @unique
  type        String   @default("string") // string, number, boolean, object, array
  required    Boolean  @default(false)
  description String?
  value       Json?
  default     Json?    @map("default_value")
  createdAt   DateTime @default(now())
  updatedAt   DateTime @updatedAt
}
```

## Service API

### SettingsService

| Method | Description |
|--------|-------------|
| `get<T>(key)` | Get value by key (falls back to default if value is null) |
| `set(key, value, options?)` | Create or update a setting |
| `delete(key)` | Delete a setting (returns `boolean`) |
| `listByPrefix(prefix)` | List all settings with key starting with prefix |
| `paginate({ page, pageSize, keyword, type })` | Paginated query with search |

### SettingsRepository

Handles all Prisma operations. Uses `upsert` for set, `deleteMany` for safe delete (no throw on missing key).

## Usage Example

```typescript
// Inject
constructor(private _settingsService: SettingsService) {}

// Read
const pricing = await this._settingsService.get<AiModelPricingConfig>('ai_model_pricing');

// Write
await this._settingsService.set('my_feature_flag', true, {
  type: 'boolean',
  description: 'Enable my feature',
});
```

## Auto-Seeded Settings

These keys are initialized automatically on application startup (`OnModuleInit`) — only created if the key does not already exist.

| Key | Type | Default | Seeded by | Description |
|-----|------|---------|-----------|-------------|
| `ai_model_pricing` | object | See [ai-pricing-module.md](./ai-pricing-module.md) | `AiPricingService` | AI model pricing config (credits per token/image) |
| `post_send_overage_cost` | number | `25` | `PostOverageService` | Credits deducted per post when monthly send limit is exceeded |

## Admin API

See [admin-api.md](./admin-api.md) for REST endpoints.

### Engage score and retention overrides

Create or update numeric overrides with `PUT /admin/settings/:key` and a
body such as `{"type":"number","value":10}`. The application reads them at
runtime. Delete an override to resume using the environment variable and its
built-in default.

| Settings key | Environment fallback | Built-in default | Effect |
|---|---|---:|---|
| `engage_min_score` | `ENGAGE_MIN_SCORE` | 60 | Minimum score for unattended scan results and back-attribution to be stored. |
| `engage_list_default_min_score` | `ENGAGE_LIST_DEFAULT_MIN_SCORE` | 60 | Minimum score for opportunity list, count and locate when the caller omits `minScore`. The same threshold drives low-score cleanup. |
| `engage_low_score_retention_days` | `ENGAGE_LOW_SCORE_RETENTION_DAYS` | 30 | Minimum age in days for low-score cleanup. Set to `0` to disable it. |

Scores are integers from 0 through 105. Invalid score values fall through to the
next source. Retention accepts nonnegative integers and an invalid configured
retention value disables cleanup. See the [Engage startup checklist](./engage/startup-checklist.md)
for the housekeeping policy.

## Key Files

- `libraries/nestjs-libraries/src/database/prisma/settings/settings.repository.ts`
- `libraries/nestjs-libraries/src/database/prisma/settings/settings.service.ts`
- `libraries/nestjs-libraries/src/database/prisma/schema.prisma` — `Settings` model
