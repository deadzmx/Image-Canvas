# Database Schema

Generated documentation for the SQLite schema defined in `apps/api/src/infrastructure/schema.ts`.

Last reviewed: 2026-05-11.

## `projects`

Stores the saved tldraw project snapshot.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | text | Primary key. |
| `name` | text | Required project name. |
| `snapshot_json` | text | Required serialized project snapshot. |
| `created_at` | text | Required ISO timestamp. |
| `updated_at` | text | Required ISO timestamp. |

## `assets`

Stores generated and reference asset metadata.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | text | Primary key. |
| `file_name` | text | Required stored filename. |
| `relative_path` | text | Required path relative to `DATA_DIR`. |
| `mime_type` | text | Required asset MIME type. |
| `width` | integer | Required image width. |
| `height` | integer | Required image height. |
| `cloud_provider` | text | Optional cloud provider ID. |
| `cloud_bucket` | text | Optional cloud bucket. |
| `cloud_region` | text | Optional cloud region. |
| `cloud_object_key` | text | Optional object key. |
| `cloud_status` | text | Optional cloud upload status. |
| `cloud_error` | text | Optional cloud upload error. |
| `cloud_uploaded_at` | text | Optional upload timestamp. |
| `cloud_etag` | text | Optional cloud ETag. |
| `cloud_request_id` | text | Optional cloud request ID. |
| `cloud_endpoint` | text | Optional S3-compatible endpoint used for fallback reads. |
| `cloud_force_path_style` | integer | Optional S3-compatible path-style flag. |
| `created_at` | text | Required ISO timestamp. |

## `storage_configs`

Stores optional Tencent Cloud COS or S3-compatible backup configuration.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | text | Primary key. |
| `provider` | text | Required storage provider. |
| `enabled` | integer | Required boolean flag stored as integer. |
| `secret_id` | text | Optional COS SecretId or S3 access key ID. |
| `secret_key` | text | Optional COS SecretKey or S3 secret access key. |
| `bucket` | text | Optional bucket. |
| `region` | text | Optional region. |
| `key_prefix` | text | Optional object key prefix. |
| `endpoint_mode` | text | Optional S3 endpoint mode (`r2-account` or `custom`). |
| `account_id` | text | Optional Cloudflare R2 Account ID. |
| `endpoint` | text | Optional S3-compatible endpoint URL. |
| `force_path_style` | integer | Optional S3-compatible path-style flag. |
| `created_at` | text | Required ISO timestamp. |
| `updated_at` | text | Required ISO timestamp. |

## `provider_configs`

Stores image provider source order and local OpenAI-compatible settings.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | text | Primary key. |
| `source_order_json` | text | Required serialized provider source order. |
| `local_api_key` | text | Optional local API key. |
| `local_base_url` | text | Optional OpenAI-compatible base URL. |
| `local_model` | text | Optional image model. |
| `local_timeout_ms` | integer | Optional image timeout in milliseconds. |
| `created_at` | text | Required ISO timestamp. |
| `updated_at` | text | Required ISO timestamp. |

## `agent_llm_configs`

Stores Agent planning model configuration.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | text | Primary key. |
| `api_key` | text | Optional Agent LLM API key. |
| `base_url` | text | Required OpenAI-compatible base URL. |
| `model` | text | Required planning model. |
| `timeout_ms` | integer | Required timeout in milliseconds. |
| `supports_vision` | integer | Required boolean flag stored as integer. |
| `created_at` | text | Required ISO timestamp. |
| `updated_at` | text | Required ISO timestamp. |

## `agent_skills`

Stores local-first Agent planning skills, including built-in seeded skills and user-created/imported skills.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | text | Primary key. |
| `slug` | text | Required stable skill slug; unique index. |
| `name` | text | Required display name. |
| `description` | text | Required summary shown in the Skill Library. |
| `version` | text | Optional skill version. |
| `source` | text | Optional source URL or source note. |
| `enabled` | integer | Required boolean flag stored as integer. |
| `built_in` | integer | Required boolean flag for seeded skills. |
| `is_required` | integer | Required boolean flag; required skills cannot be disabled. |
| `trigger_mode` | text | Required trigger mode (`always` or `auto`). |
| `trigger_keywords_json` | text | Required serialized keyword array for user-defined auto triggers. |
| `files_json` | text | Required serialized map of `SKILL.md` and optional `references/**` text files. |
| `created_at` | text | Required ISO timestamp. |
| `updated_at` | text | Required ISO timestamp. |

## `agent_conversations`

Stores local Agent conversation history and resumable context snapshots.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | text | Primary key. |
| `title` | text | Required conversation title shown in history. |
| `messages_json` | text | Required serialized Agent transcript and optional benchmark trace payload. |
| `context_json` | text | Required serialized resumable Agent context. |
| `revision` | integer | Non-negative transcript revision for multi-tab optimistic concurrency; context-only writes do not increment it. |
| `created_at` | text | Required ISO timestamp. |
| `updated_at` | text | Required ISO timestamp; indexed with `id` for stable latest-first history pagination. |

## `codex_oauth_tokens`

Stores local Codex OAuth session state.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | text | Primary key. |
| `access_token` | text | Optional access token. |
| `refresh_token` | text | Optional refresh token. |
| `id_token` | text | Optional ID token. |
| `email` | text | Optional account email. |
| `account_id` | text | Optional account ID. |
| `expires_at` | text | Optional token expiry timestamp. |
| `refreshed_at` | text | Optional refresh timestamp. |
| `unavailable_at` | text | Optional unavailable timestamp. |
| `unavailable_reason` | text | Optional unavailable reason. |
| `created_at` | text | Required ISO timestamp. |
| `updated_at` | text | Required ISO timestamp. |

## `generation_records`

Stores one generation request and its overall status.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | text | Primary key. |
| `mode` | text | Required generation mode. |
| `prompt` | text | Required user prompt. |
| `effective_prompt` | text | Required prompt after preset composition. |
| `preset_id` | text | Required style preset ID. |
| `width` | integer | Required output width. |
| `height` | integer | Required output height. |
| `quality` | text | Required image quality. |
| `output_format` | text | Required output format. |
| `count` | integer | Required requested output count. |
| `status` | text | Required generation status. |
| `error` | text | Optional generation error. |
| `reference_asset_id` | text | Optional legacy reference to `assets.id`. |
| `mask_asset_id` | text | Optional reference to the normalized PNG mask stored in `assets.id`. |
| `mask_used` | integer | Optional flag: 1 when the edit used a mask; NULL or 0 means no mask. |
| `transparent_background` | integer | Optional flag: 1 when the request asked for a transparent background; NULL or 0 means opaque/default. |
| `agent_plan_id` | text | Optional Agent plan ID used as the Gallery batch key. |
| `agent_run_id` | text | Optional Agent run ID for diagnostics. |
| `agent_job_id` | text | Optional Agent job ID for diagnostics. |
| `created_at` | text | Required ISO timestamp. |

## `generation_outputs`

Stores individual output status and asset linkage for a generation.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | text | Primary key. |
| `generation_id` | text | Required reference to `generation_records.id`; cascades on delete. |
| `status` | text | Required output status. |
| `asset_id` | text | Optional reference to `assets.id`. |
| `error` | text | Optional output error. |
| `created_at` | text | Required ISO timestamp; combined with `status` and `id` in the Gallery pagination index. |

## `generation_reference_assets`

Stores multiple reference assets used by one generation.

| Column | Type | Notes |
| --- | --- | --- |
| `generation_id` | text | Required reference to `generation_records.id`; cascades on delete. |
| `asset_id` | text | Required reference to `assets.id`. |
| `position` | integer | Required reference ordering. |
| `created_at` | text | Required ISO timestamp. |

## `gallery_item_meta`

Stores user-managed Gallery metadata and soft-deletion state for one output.

| Column | Type | Notes |
| --- | --- | --- |
| `output_id` | text | Primary key; references `generation_outputs.id` with cascade delete. |
| `title` | text | Optional user title. |
| `notes` | text | Optional user notes. |
| `favorite` | integer | Required boolean store; indexed with `deleted_at`. |
| `deleted_at` | text | Optional ISO timestamp; set while the item is in the 30-day Gallery trash. |
| `created_at` | text | Required ISO timestamp. |
| `updated_at` | text | Required ISO timestamp. |

## `gallery_tags` / `gallery_item_tags`

Normalized user tags and their many-to-many relation to Gallery outputs.

| Table | Column | Notes |
| --- | --- | --- |
| `gallery_tags` | `id` | Primary key. |
| `gallery_tags` | `name` | Required, case-insensitive unique index. |
| `gallery_tags` | `created_at` | Required ISO timestamp. |
| `gallery_item_tags` | `output_id` | References `generation_outputs.id`; cascades on delete. |
| `gallery_item_tags` | `tag_id` | References `gallery_tags.id`; cascades on delete. |

The `gallery_item_tags` primary key is `(output_id, tag_id)`.

## `gallery_collections` / `gallery_collection_items`

User collections and their many-to-many relation to Gallery outputs.

| Table | Column | Notes |
| --- | --- | --- |
| `gallery_collections` | `id` | Primary key. |
| `gallery_collections` | `name` | Required, case-insensitive unique index. |
| `gallery_collections` | `created_at` | Required ISO timestamp. |
| `gallery_collections` | `updated_at` | Required ISO timestamp. |
| `gallery_collection_items` | `collection_id` | References `gallery_collections.id`; cascades on delete. |
| `gallery_collection_items` | `output_id` | References `generation_outputs.id`; cascades on delete. |
| `gallery_collection_items` | `added_at` | Required ISO timestamp. |

The `gallery_collection_items` primary key is `(collection_id, output_id)`.

## Relations

- `generation_records` has many `generation_outputs`.
- `generation_records` has many `generation_reference_assets`.
- `generation_records.reference_asset_id` optionally references `assets.id`.
- `generation_records.mask_asset_id` optionally references the stored mask in `assets.id`.
- `generation_outputs.generation_id` references `generation_records.id` with cascade delete.
- `generation_outputs.asset_id` optionally references `assets.id`.
- `generation_reference_assets.generation_id` references `generation_records.id` with cascade delete.
- `generation_reference_assets.asset_id` references `assets.id`.

