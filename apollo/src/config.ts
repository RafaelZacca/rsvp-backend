/**
 * Reads a boolean flag from the environment.
 * Accepts true/false/1/0 (case-insensitive); unset or empty uses the fallback.
 * Any other value is a configuration error and stops the server at startup.
 */
function envFlag(name: string, fallback: boolean): boolean {
  const raw = process.env[name]?.trim().toLowerCase();
  if (raw === undefined || raw === '') return fallback;
  if (raw === 'true' || raw === '1') return true;
  if (raw === 'false' || raw === '0') return false;
  throw new Error(`Invalid value for ${name}: "${process.env[name]}". Use "true" or "false".`);
}

/**
 * Apollo features that are useful in development but should be opted into elsewhere.
 * Both default to on outside production and off when NODE_ENV=production.
 */
export function getApolloConfig() {
  // Read at call time so values loaded by dotenv.config() are seen.
  const isProduction = process.env.NODE_ENV === 'production';
  return {
    introspection: envFlag('APOLLO_INTROSPECTION', !isProduction),
    landingPage: envFlag('APOLLO_LANDING_PAGE', !isProduction),
  };
}

const DEFAULT_WEB_APP_URL = 'http://localhost:5173';

/**
 * Where the web app is served, without a trailing slash: the only place a sign-in returns to, and
 * the only origin that may exchange a sign-in code. Unset or empty uses the default. Anything but
 * an absolute http(s) URL without query, fragment or user info is a configuration error and stops
 * the server at startup.
 */
export function getWebAppUrl(): { url: string; origin: string } {
  const raw = process.env.WEB_APP_URL?.trim() || DEFAULT_WEB_APP_URL;
  if (/^https?:\/\/[^?#]+$/i.test(raw) && URL.canParse(raw)) {
    const { origin, pathname, username, password } = new URL(raw);
    if (!username && !password) return { url: origin + pathname.replace(/\/+$/, ''), origin };
  }
  // The value isn't shown, because it could hold a password.
  throw new Error(
    'Invalid value for WEB_APP_URL. Use an absolute http or https URL without query, fragment or user info.'
  );
}
