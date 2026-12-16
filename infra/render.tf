// render.tf
locals {
  render_environments = {
    production = {
      service_name = "invite"
      branch       = "main"
      secrets      = local.prod_secrets
    }
    preview = {
      service_name = "xv-invite-api-preview"
      branch       = "preview"
      secrets      = local.preview_secrets
    }
  }
}

resource "render_web_service" "api" {
  for_each = toset(["production", "preview"])

  name              = local.render_environments[each.key].service_name
  plan              = var.render_plan
  region            = var.render_region
  health_check_path = "/api/health"
  start_command     = "npm start"

  runtime_source = {
    native_runtime = {
      auto_deploy   = false
      branch        = local.render_environments[each.key].branch
      build_command = "npm ci"
      repo_url      = "https://github.com/${var.github_owner}/${var.github_repo}"
      runtime       = "node"
    }
  }

  lifecycle {
    ignore_changes = [
      runtime_source,
      env_vars,
    ]
  }
}

resource "render_env_group" "api" {
  for_each = toset(["production", "preview"])

  name = "${local.render_environments[each.key].service_name}-env"

  env_vars = {
    for key in local.render_secret_keys :
    key => {
      value = local.render_environments[each.key].secrets[key]
    }
    if contains(keys(local.render_environments[each.key].secrets), key)
  }
}

resource "render_env_group_link" "api" {
  for_each = toset(["production", "preview"])

  env_group_id = render_env_group.api[each.key].id
  service_ids  = [render_web_service.api[each.key].id]
}