variable "infisical_project_id" {
  description = "Infisical Cloud project (workspace) ID."
  type        = string
}

variable "infisical_client_id" {
  description = "Infisical Universal Auth machine identity client ID."
  type        = string
  sensitive   = true
}

variable "infisical_client_secret" {
  description = "Infisical Universal Auth machine identity client secret."
  type        = string
  sensitive   = true
}

variable "github_owner" {
  description = "GitHub repository owner or organization."
  type        = string
}

variable "github_repo" {
  description = "GitHub repository name."
  type        = string
}

variable "cloudflare_account_id" {
  description = "Cloudflare account ID."
  type        = string
}

variable "cloudflare_zone_id" {
  description = "Cloudflare DNS Zone ID for los-xv-de-lory.online."
  type        = string
}

variable "cloudflare_access_team_domain" {
  description = "Cloudflare Zero Trust team domain for Access JWT verification."
  type        = string
  default     = "soft-meadow-80c5.cloudflareaccess.com"
}

variable "domain_name" {
  description = "Root domain name for the invitation."
  type        = string
  default     = "los-xv-de-lory.online"
}

variable "render_owner_id" {
  description = "Render owner (user or team) ID."
  type        = string
}

variable "render_region" {
  description = "Render deployment region."
  type        = string
  default     = "oregon"
}

variable "render_plan" {
  description = "Render web service plan."
  type        = string
  default     = "free"
}