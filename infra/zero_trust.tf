locals {
  preview_allowed_emails = [
    for email in split(",", lookup(local.preview_secrets, "PREVIEW_ALLOWED_EMAILS", "")) :
    trimspace(email)
    if trimspace(email) != ""
  ]
}

resource "cloudflare_zero_trust_access_application" "preview" {
  zone_id                   = var.cloudflare_zone_id
  name                      = "XV Preview"
  domain                    = "preview.los-xv-de-lory.online"
  type                      = "self_hosted"
  session_duration          = "24h"
  auto_redirect_to_identity = false
}

resource "cloudflare_zero_trust_access_policy" "preview_allowlist" {
  zone_id        = var.cloudflare_zone_id
  application_id = cloudflare_zero_trust_access_application.preview.id
  name           = "Allow preview testers"
  precedence     = 1
  decision       = "allow"

  include {
    email = local.preview_allowed_emails
  }
}