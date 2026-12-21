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
