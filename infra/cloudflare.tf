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

resource "cloudflare_ruleset" "waf_skip_whatsapp_media" {
  zone_id     = var.cloudflare_zone_id
  name        = "default"
  description = "WAF custom rules for ${var.domain_name}"
  kind        = "zone"
  phase       = "http_request_firewall_custom"

  rules {
    action = "skip"
    action_parameters {
      ruleset = "current"
      phases = [
        "http_ratelimit",
        "http_request_firewall_managed",
      ]
      products = [
        "bic",
        "hot",
        "ratelimit",
        "securityLevel",
        "uablock",
        "waf",
        "zonelockdown",
      ]
    }
    expression  = "(http.host eq \"${var.domain_name}\" and http.request.uri.path eq \"/assets/images/envelope-preview.jpg\")"
    description = "Skip WAF/challenges for Meta WhatsApp crawler fetching envelope preview image"
    enabled     = true
  }
}