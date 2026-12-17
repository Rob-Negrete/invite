locals {
  cf_workers = {
    prod = {
      script_name = "xv-invite"
      hostname    = var.domain_name
      secrets     = local.prod_secrets
    }
    preview = {
      script_name = "xv-invite-preview"
      hostname    = "preview.${var.domain_name}"
      secrets     = local.preview_secrets
    }
  }
}

resource "cloudflare_workers_secret" "worker_origin_token" {
  for_each    = local.cf_workers
  account_id  = var.cloudflare_account_id
  script_name = each.value.script_name
  name        = "WORKER_ORIGIN_TOKEN"
  secret_text = each.value.secrets["WORKER_ORIGIN_TOKEN"]
}

resource "cloudflare_workers_secret" "api_key" {
  for_each    = local.cf_workers
  account_id  = var.cloudflare_account_id
  script_name = each.value.script_name
  name        = "API_KEY"
  secret_text = each.value.secrets["API_KEY"]
}

resource "cloudflare_workers_domain" "custom_domain" {
  for_each    = local.cf_workers
  account_id  = var.cloudflare_account_id
  zone_id     = var.cloudflare_zone_id
  hostname    = each.value.hostname
  service     = each.value.script_name
  environment = "production"
}