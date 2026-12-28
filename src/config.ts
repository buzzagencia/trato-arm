function req(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Falta la variable de entorno ${name}`);
  return v;
}
const opt = (name: string, def: string) => process.env[name] || def;

export const config = {
  get databaseUrl() { return req("DATABASE_URL"); },
  get metaAppSecret() { return req("META_APP_SECRET"); },
  get verifyToken() { return req("WA_VERIFY_TOKEN"); },
  get encryptionKey() { return req("ENCRYPTION_KEY"); },
  get anthropicKey() { return req("ANTHROPIC_API_KEY"); },
  consoleKey: opt("TEST_CONSOLE_KEY", ""),
  testPhoneNumberId: opt("TEST_PHONE_NUMBER_ID", "111111"),
  waApiVersion: opt("WA_API_VERSION", "v23.0"),
  waDryRun: opt("WA_DRY_RUN", "true") !== "false",
  model: opt("ANTHROPIC_MODEL", "claude-sonnet-5-5"),
  maxTokensPerBrandDay: Number(opt("MAX_TOKENS_PER_BRAND_DAY", "400000")),
  port: Number(opt("PORT", "3000")),
};
