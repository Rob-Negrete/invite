locals {
  github_secrets = {
    CLOUDFLARE_API_TOKEN = local.prod_secrets["CLOUDFLARE_API_TOKEN"]
    RENDER_API_KEY       = local.prod_secrets["RENDER_API_KEY"]
    CLASPRC_JSON         = local.prod_secrets["CLASPRC_JSON"]
  }

  github_variables = {
    CLOUDFLARE_ACCOUNT_ID      = var.cloudflare_account_id
    API_ORIGIN                 = local.prod_secrets["API_ORIGIN"]
    API_ORIGIN_PREVIEW         = local.preview_secrets["API_ORIGIN"]
    TURNSTILE_SITE_KEY         = local.prod_secrets["TURNSTILE_SITE_KEY"]
    TURNSTILE_SITE_KEY_PREVIEW = coalesce(try(local.preview_secrets["TURNSTILE_SITE_KEY"], ""), local.prod_secrets["TURNSTILE_SITE_KEY"])
    RENDER_SERVICE_ID          = render_web_service.api["production"].id
    RENDER_SERVICE_ID_PREVIEW  = render_web_service.api["preview"].id
    GAS_SCRIPT_ID_PROD         = local.prod_secrets["GAS_SCRIPT_ID"]
    GAS_SCRIPT_ID_PREVIEW      = local.preview_secrets["GAS_SCRIPT_ID"]
    GAS_SCRIPT_ID_DEV          = local.dev_secrets["GAS_SCRIPT_ID"]
    GAS_DEPLOYMENT_ID_PROD     = local.prod_secrets["GAS_DEPLOYMENT_ID"]
    GAS_DEPLOYMENT_ID_PREVIEW  = local.preview_secrets["GAS_DEPLOYMENT_ID"]
    GAS_DEPLOYMENT_ID_DEV      = local.dev_secrets["GAS_DEPLOYMENT_ID"]
  }
}

resource "github_actions_secret" "managed" {
  for_each = local.github_secrets

  repository      = var.github_repo
  secret_name     = each.key
  value = each.value
}

resource "github_actions_variable" "managed" {
  for_each = local.github_variables

  repository    = var.github_repo
  variable_name = each.key
  value         = each.value
}