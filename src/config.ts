export interface RelayConfig {
  /** Public HTTPS base URL agents connect to (no trailing slash). */
  publicUrl: string;
  /** Local listen port. */
  port: number;
  /** Owner password for the consent screen and spike status page. */
  ownerPassword: string;
  /** Optional JSON file for spike state persistence. */
  dataFile?: string;
}

export function configFromEnv(env: NodeJS.ProcessEnv = process.env): RelayConfig {
  const port = Number(env.PORT ?? 3000);
  const publicUrl = (env.PUBLIC_URL ?? `http://localhost:${port}`).replace(/\/+$/, "");
  const ownerPassword = env.OWNER_PASSWORD ?? "";
  if (!ownerPassword) {
    throw new Error("OWNER_PASSWORD is required (see .env.example)");
  }
  return { publicUrl, port, ownerPassword, dataFile: env.DATA_FILE || undefined };
}
