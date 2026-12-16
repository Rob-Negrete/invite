terraform {
  required_version = ">= 1.10.0"

  backend "s3" {
    bucket                      = "xv-invite-tfstate"
    key                         = "terraform.tfstate"
    region                      = "auto"
    use_lockfile                = true
    skip_credentials_validation = true
    skip_metadata_api_check     = true
    skip_region_validation      = true
    skip_requesting_account_id  = true
    use_path_style              = true
  }

  required_providers {
    infisical = {
      source  = "Infisical/infisical"
      version = "~> 0.15"
    }
    cloudflare = {
      source  = "cloudflare/cloudflare"
      version = "~> 4.52"
    }
    render = {
      source  = "render-oss/render"
      version = ">= 1.9.2"
    }
    github = {
      source  = "integrations/github"
      version = "~> 6.6"
    }
  }
}

provider "infisical" {
  auth = {
    universal = {
      client_id     = var.infisical_client_id
      client_secret = var.infisical_client_secret
    }
  }
}

provider "cloudflare" {
  api_token = try(local.prod_secrets["CLOUDFLARE_API_TOKEN"], null)
}

provider "render" {
  api_key  = try(local.prod_secrets["RENDER_API_KEY"], null)
  owner_id = var.render_owner_id
}

provider "github" {
  owner = var.github_owner
  token = try(local.prod_secrets["GITHUB_TOKEN"], null)
}
