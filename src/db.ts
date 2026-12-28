import pg from "pg";
import { config } from "./config.js";

let pool: pg.Pool | null = null;

export function db(): pg.Pool {
  if (!pool) pool = new pg.Pool({ connectionString: config.databaseUrl, max: 8, ssl: { rejectUnauthorized: false } });
  return pool;
}

export async function closeDb() {
  await pool?.end();
  pool = null;
}
