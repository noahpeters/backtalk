import { Miniflare } from "miniflare";
import { readdirSync, readFileSync } from "node:fs";
import type { Env } from "../src/shared";
export async function fixture(
  resourcePersistencePath?: string,
  reopen = false,
) {
  const mf = new Miniflare({
    cf: false,
    resourcePersistencePath,
    telemetry: { enabled: false },
    workers: [
      {
        config: {
          name: "fixture",
          compatibilityDate: "2026-06-01",
          manifest: {
            mainModule: "fixture.mjs",
            modulesRoot: process.cwd(),
            modules: {
              "fixture.mjs": {
                type: "esm",
                contents: "export default {fetch:()=>new Response()}",
              },
            },
          },
          env: {
            DB: { type: "d1", id: "DB" },
            FILES: { type: "r2", name: "FILES" },
          },
        },
      },
    ],
  });
  const db = (await mf.getD1Database("DB")) as unknown as D1Database;
  for (const path of (reopen ? [] : readdirSync("migrations"))
    .filter((f) => f.endsWith(".sql"))
    .sort()) {
    const sql = readFileSync("migrations/" + path, "utf8")
      .replace(/--[^\n]*/g, "")
      .replace(/\s+/g, " ");
    const statements = sql.match(/\s*CREATE TRIGGER\b.*?\bEND\s*;|[^;]+;/gi);
    if (statements) await db.batch(statements.map((s) => db.prepare(s.trim())));
  }
  const pending: Promise<unknown>[] = [];
  const env = {
    DB: db,
    FILES: await mf.getR2Bucket("FILES"),
    BOOTSTRAP_SECRET: crypto.randomUUID(),
    DELIVERY_SECRET: btoa(crypto.randomUUID()),
    EVENTS: { send: async () => {} },
  } as unknown as Env;
  const ctx = {
    waitUntil: (p: Promise<unknown>) => pending.push(p),
  } as unknown as ExecutionContext;
  return {
    env,
    db,
    ctx,
    dispose: async () => {
      await Promise.allSettled(pending);
      await mf.dispose();
    },
  };
}
