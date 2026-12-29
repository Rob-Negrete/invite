data "infisical_secrets" "prod" {
  env_slug     = "prod"
  workspace_id = var.infisical_project_id
  folder_path  = "/"
}

data "infisical_secrets" "preview" {
  env_slug     = "preview"
  workspace_id = var.infisical_project_id
  folder_path  = "/"
}

data "infisical_secrets" "dev" {
  env_slug     = "dev"
  workspace_id = var.infisical_project_id
  folder_path  = "/"
}

locals {
  prod_secrets    = { for k, s in data.infisical_secrets.prod.secrets : k => s.value }
  preview_secrets = { for k, s in data.infisical_secrets.preview.secrets : k => s.value }
  dev_secrets     = { for k, s in data.infisical_secrets.dev.secrets : k => s.value }

  # Canonical Render/Node keys consolidated from .env.example
  # (eliminates duplicate aliases such as WHATSAPP_TOKEN vs WHATSAPP_ACCESS_TOKEN
  # and WHATSAPP_VERIFY_TOKEN vs WHATSAPP_WEBHOOK_VERIFY_TOKEN).
  render_secret_keys = [
    "NODE_ENV",
    "PORT",
    "HOST",
    "API_ONLY",
    "PUBLIC_BASE_URL",
    "API_KEY",
    "WORKER_ORIGIN_TOKEN",
    "PHONE_ENCRYPTION_KEY",
    "SESSION_SECRET",
    "JWT_SECRET",
    "HOST_ACCESS_CODE",
    "ADMIN_ACCESS_CODE",
    "TURNSTILE_SECRET",
    "OTP_MODE",
    "INVITATION_PUBLIC",
    "PREVIEW_ACCESS_KEY",
    "GAS_RSVP_URL",
    "GAS_RSVP_SECRET",
    "META_APP_SECRET",
    "WHATSAPP_ACCESS_TOKEN",
    "WHATSAPP_PHONE_NUMBER_ID",
    "WHATSAPP_API_VERSION",
    "WHATSAPP_TEMPLATE_NAME",
    "WHATSAPP_TEMPLATE_LANG",
    "WHATSAPP_INVITATION_TEMPLATE_NAME",
    "WHATSAPP_INVITATION_TEMPLATE_LANG",
    "WHATSAPP_INVITATION_HEADER_IMAGE_URL",
    "WHATSAPP_EVENT_NAME",
    "WHATSAPP_WEBHOOK_VERIFY_TOKEN",
    "WHATSAPP_DISPLAY_PHONE",
    "MASS_START",
    "MASS_LOCATION",
    "MASS_MAPS_URL",
    "MASS_MAP_IMAGE",
    "RECEPTION_START",
    "RECEPTION_LOCATION",
    "RECEPTION_MAPS_URL",
    "RECEPTION_MAP_IMAGE",
  ]
}
