resource "cloudflare_pages_project" "invite" {
  account_id        = var.cloudflare_account_id
  name              = var.cloudflare_pages_project_name
  production_branch = "main"

  deployment_configs {
    production {
      environment_variables = {
        COMING_SOON        = "true"
        API_ORIGIN         = local.prod_secrets["API_ORIGIN"]
        TURNSTILE_SITE_KEY = try(local.prod_secrets["TURNSTILE_SITE_KEY"], "")
      }
    }

    preview {
      environment_variables = {
        COMING_SOON        = "false"
        API_ORIGIN         = local.preview_secrets["API_ORIGIN"]
        TURNSTILE_SITE_KEY = try(local.preview_secrets["TURNSTILE_SITE_KEY"], "")
      }
    }
  }
}
