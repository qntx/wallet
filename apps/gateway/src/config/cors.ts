const DESKTOP_ORIGIN = "app://meowl";

/** The reviewed browser origins each deployment may answer. RN sends no Origin and is unaffected. */
export const CORS_ORIGINS = {
  staging: [
    // Meowl web `vite` dev server: apps/web/vite.config.ts sets no server.port, so Vite's 5173.
    "http://localhost:5173",
    // Meowl web `vite preview`, Playwright's PREVIEW_PORT default (apps/web/playwright.config.ts).
    "http://localhost:4173",
    // Meowl's Expo/Metro dev server port (tools/gallery.ts DEFAULT_METRO_PORT).
    "http://localhost:8081",
    // Meowl web staging site (apps/web/wrangler.jsonc env.staging.routes).
    "https://staging.meowl.xyz",
  ],
  production: ["https://meowl.xyz", DESKTOP_ORIGIN],
} as const;

const ipv4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const isIpLiteral = (host: string): boolean => ipv4.test(host) || host.startsWith("[");
const isLocalhost = (host: string): boolean => host === "localhost" || host.endsWith(".localhost");

/**
 * The CORS origin list's problems, one human-readable line each. An origin must be exactly `new
 * URL(origin).origin` — scheme, host and port only, so no wildcard, userinfo, trailing slash or
 * path. Production is non-empty HTTPS (plus the reviewed desktop origin `app://meowl`) and never
 * localhost or an IP literal; staging allows plain HTTP only for localhost/127.0.0.1 development
 * servers.
 */
export function corsProblems(
  env: "staging" | "production",
  origins: ReadonlyArray<string>,
): string[] {
  const problems: string[] = [];
  if (env === "production" && origins.length === 0) {
    problems.push("production CORS origins must not be empty");
  }
  for (const value of origins) {
    if (env === "production" && value === DESKTOP_ORIGIN) {
      continue;
    }
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      problems.push(`${env} CORS origin "${value}" is not a URL`);
      continue;
    }
    if (value.includes("*")) {
      problems.push(`${env} CORS origin "${value}" must not contain a wildcard`);
      continue;
    }
    if (value !== url.origin) {
      problems.push(`${env} CORS origin "${value}" is not exactly scheme + host + port`);
      continue;
    }
    const host = url.hostname;
    if (env === "production") {
      if (url.protocol !== "https:") {
        problems.push(`production CORS origin "${value}" must use https`);
      }
      if (isLocalhost(host) || isIpLiteral(host)) {
        problems.push(`production CORS origin "${value}" must not be localhost or an IP literal`);
      }
    } else if (
      url.protocol !== "https:" &&
      !(url.protocol === "http:" && (isLocalhost(host) || host === "127.0.0.1"))
    ) {
      problems.push(`staging CORS origin "${value}" must be https or localhost http`);
    }
  }
  return problems;
}
