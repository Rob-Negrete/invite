resource "cloudflare_turnstile_widget" "prod" {
  account_id = var.cloudflare_account_id
  name       = "XV Invite - Production"
  domains    = ["los-xv-de-lory.online"]
  mode       = "managed"
}

resource "cloudflare_turnstile_widget" "preview" {
  account_id = var.cloudflare_account_id
  name       = "XV Invite - Preview"
  domains    = ["preview.los-xv-de-lory.online"]
  mode       = "managed"
}