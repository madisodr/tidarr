export const ROOT_PATH = "/tidarr";
export const CONFIG_PATH = "/shared";
export const PROCESSING_PATH = "/shared/.processing";
export const NZB_DOWNLOAD_PATH = "/shared/nzb_downloads";
// Overridable so the e2e tests can point the backend at a fake Tidal API
export const TIDAL_API_URL =
  process.env.TIDAL_API_URL || "https://api.tidal.com";
export const TIDAL_OPENAPI_URL =
  process.env.TIDAL_OPENAPI_URL || "https://openapi.tidal.com";
export const SYNC_DEFAULT_CRON = "0 3 * * *";
