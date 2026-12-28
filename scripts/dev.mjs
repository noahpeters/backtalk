import { randomBytes } from "node:crypto";
import { writeFileSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
if (!existsSync(".dev.vars")) {
  const secret = () => randomBytes(36).toString("base64url");
  writeFileSync(
    ".dev.vars",
    "BOOTSTRAP_SECRET=" + secret() + "\nDELIVERY_SECRET=" + secret() + "\n",
    { flag: "wx", mode: 0o600 },
  );
  console.log(
    "Local secrets generated in .dev.vars. Use BOOTSTRAP_SECRET for owner setup.",
  );
}
execFileSync("wrangler", ["d1", "migrations", "apply", "DB", "--local"], {
  stdio: "inherit",
});
