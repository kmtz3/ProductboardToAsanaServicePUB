# Productboard → Asana Service

This service connects Productboard with Asana using the Productboard Plugin Integrations API.  
You can explore it with Postman or by following the official Productboard documentation.  

## Getting Started

1. Deploy this repository to your hosting environment (Cloud Run, Heroku, etc.).
2. Copy `.env.example` to `.env` and fill in the required values.
3. Start the service — it will handle communication between Productboard and Asana.

## Environment Variables

| Variable                   | Description                                                                  |
|----------------------------|------------------------------------------------------------------------------|
| `PRODUCTBOARD_API_TOKEN`   | API token for your Productboard workspace.                                   |
| `PB_ACTION_AUTH`           | Authorization secret you defined when creating the plugin integration.       |
| `ASANA_PAT`                | Personal Access Token for your Asana workspace.                              |
| `ASANA_PROJECT_GID`        | GID of the Asana project where new tasks should be created.                  |
| `ASANA_CF_PB_URL_GID`      | GID of the custom Asana text field where the Productboard item URL is stored.|
| `PB_PLUGIN_INTEGRATION_ID` | UUID of the created Productboard plugin integration.                         |
| `ASANA_WEBHOOK_SECRET`     | The `X-Hook-Secret` returned from the Asana webhook subscription response.   |
