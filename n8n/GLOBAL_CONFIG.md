# Global Configuration (Community Edition)

Central config for Horizon n8n workflows **without** paid n8n Variables for app settings.

## What was created

| Piece | Location |
|-------|----------|
| Data Table `global_config` | Same personal n8n project as your VAPI workflows |
| Sub-workflow **Get Global Config** | VAPI folder — [open](https://securespace.app.n8n.cloud/workflow/1beTdI09wFEYvlB9) |
| Wired into | **Horizon Outbound Automation**, **Call Completed → AI Transcript & Interest** |

## Data Table columns

| Column | Type | Purpose |
|--------|------|---------|
| `key` | string | Config name |
| `value` | string | Config value |
| `description` | string | Optional note |

### Seeded keys (non-secret)

| key | Example purpose |
|-----|-----------------|
| `BASE_URL` | CRM Heroku API base URL |
| `VAPI_ASSISTANT_ID` | Default Vapi assistant |
| `VAPI_PHONE_NUMBER_ID` | Default Vapi phone number |
| `QUEUE_LIMIT` | Leads per outbound poll |
| `DIAL_WAIT_SECONDS` | Pause between dials |

### Do **not** store in the Data Table

- `VAPI_API_KEY`
- `N8N_SHARED_SECRET` / `x-n8n-secret`
- OpenAI API keys

Use **n8n Credentials** (or existing `$vars.VAPI_API_KEY` until you migrate to a Credential).

## How to retrieve config

### From another workflow (recommended)

1. Add node **Execute Sub-workflow**
2. Select **Get Global Config**
3. Inputs:
   - `mode` = `all` → returns `{ config: { KEY: value, ... } }`
   - `mode` = `one` and `key` = `BASE_URL` → returns that key only

### Use in expressions

```text
{{ $('Load Global Config').first().json.config.BASE_URL }}
{{ $('Load Global Config').first().json.config.VAPI_ASSISTANT_ID }}
{{ Number($('Load Global Config').first().json.config.DIAL_WAIT_SECONDS || 3) }}
```

### Error behavior

The sub-workflow throws clear errors for:

- Empty table / read failure
- Duplicate keys
- Missing required keys (`BASE_URL`, `VAPI_ASSISTANT_ID`, `VAPI_PHONE_NUMBER_ID`)
- `mode=one` with missing/empty key

## Add a new variable

1. Open **Data Tables** → `global_config`
2. Insert a row: `key`, `value`, `description`
3. Next run of any workflow that calls **Get Global Config** picks it up
4. Reference it as `config.YOUR_KEY`

## Update an existing value

1. Edit the row’s `value` in `global_config`
2. No workflow republish needed — next execution uses the new value

## Secrets setup (required)

1. In n8n → **Variables** (or Credentials), set `VAPI_API_KEY` to your Vapi private key  
2. Keep `x-n8n-secret` equal to Heroku `N8N_SHARED_SECRET` (default in workflows: `change-me-n8n-secret`)  
3. Preferred long-term: create Credentials  
   - **Vapi API** → Header `Authorization: Bearer <key>`  
   - **CRM n8n Secret** → Header `x-n8n-secret: <secret>`  
   then attach them on the HTTP Request nodes

## Related workflows

- Horizon Outbound: loads config once per run, then dials  
- Call Completed AI: loads config on end-of-call path before CRM writeback  
