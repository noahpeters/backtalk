// Run in Workers Builds on the production branch. Use the pinned local CLI.
import { spawnSync } from "node:child_process";
function wrangler(args, optional = false) {
  const proc = spawnSync("wrangler", args, {
    encoding: "utf8",
    env: {
      ...process.env,
      CI: "true",
      WRANGLER_HIDE_BANNER: "true",
      NO_COLOR: "1",
    },
  });
  if (proc.error) throw proc.error;
  if (!optional || proc.status === 0) {
    process.stdout.write(proc.stdout);
    process.stderr.write(proc.stderr);
  }
  if (proc.status !== 0 && !optional) process.exit(proc.status || 1);
  return proc;
}
if (process.env.WORKERS_CI_BRANCH && process.env.WORKERS_CI_BRANCH !== "main")
  throw Error("Only main deploys to production");
const info = wrangler(["d1", "info", "DB"], true);
if (info.status !== 0) {
  if (
    !/couldn't find a D1 DB named 'backtalk'|database.*not found|does not exist/i.test(
      info.stderr + info.stdout,
    )
  )
    throw Error(info.stderr || info.stdout);
  wrangler(["d1", "create", "backtalk", "--no-update-config"]);
}
wrangler(["d1", "migrations", "apply", "DB", "--remote"]);
const deployed = wrangler(["deploy", "--keep-vars"]);
const url =
  deployed.stdout.match(
    /https:\/\/backtalk\.[a-z0-9-]+\.workers\.dev\b/i,
  )?.[0] ?? process.env.BACKTALK_URL;
if (!url)
  throw Error(
    "No workers.dev address in Wrangler output. Set BACKTALK_URL and run npm run smoke.",
  );
process.argv[2] = url;
const version = deployed.stdout.match(/Version ID:\s*([0-9a-f-]{36})/i)?.[1];
if (version) process.env.EXPECTED_VERSION = version;
await import("./smoke.mjs");
