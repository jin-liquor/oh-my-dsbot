import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const dir = "packages/dsh";
const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
const problems = [];

function check(label, ok, detail = "") {
  if (!ok) problems.push(`${label}: ${detail}`);
}

// Manifest shape required by the bundle contract.
check("type module", pkg.type === "module", String(pkg.type));
check("dsh.bundle.patch", typeof pkg.dsh?.bundle?.patch === "string", "missing");
check("dsh.client", pkg.dsh?.client?.platform === "web", "missing web client");
check("./client export", pkg.exports?.["./client"] === "./client.js", "not exported");
check("./icon export", pkg.exports?.["./icon"] === "./icon.svg", "not exported");
check("locale export", pkg.exports?.["./locale/*.json"] === "./locale/*.json", "not exported");
check("client in files", (pkg.files ?? []).includes("client.js"), "client.js must ship");

// Patch: one insert row naming this exact package.
const patchPath = path.join(dir, pkg.dsh.bundle.patch);
check("patch exists", fs.existsSync(patchPath), patchPath);
const patch = fs.readFileSync(patchPath, "utf8");
check("patch inserts", /^\s*-\s*insert:/m.test(patch), "no insert key");
check("patch row id", /id:\s*oh-my-team\b/.test(patch), "row id missing");
check("patch names package", patch.includes(pkg.name), `must name ${pkg.name}`);
check("patch row has no config", !/config:/.test(patch), "row needs no config");

// Locale + detail document.
for (const locale of ["en", "zh"]) {
  const file = path.join(dir, `locale/${locale}.json`);
  check(`locale ${locale}`, fs.existsSync(file), file);
  const value = JSON.parse(fs.readFileSync(file, "utf8"));
  check(`locale ${locale} title`, typeof value.meta?.title === "string", "meta.title");
  check(`locale ${locale} description`, typeof value.meta?.description === "string", "meta.description");
  const detail = value.meta?.detail;
  check(
    `locale ${locale} detail`,
    typeof detail === "string" && fs.existsSync(path.join(dir, detail)),
    String(detail),
  );
}
check("HMR doc shipped", fs.existsSync(path.join(dir, "docs/HMR.md")), "docs/HMR.md");

// Icon limits: valid SVG markup under 256 KiB.
const iconPath = path.join(dir, "icon.svg");
const icon = fs.readFileSync(iconPath, "utf8");
check("icon size", Buffer.byteLength(icon) <= 256 * 1024, "icon exceeds 256 KiB");
check("icon is svg", icon.trimStart().startsWith("<svg"), "not SVG");

// Every shipped file exists, and every runtime module is listed.
for (const listed of pkg.files ?? []) {
  if (listed.includes("*")) continue;
  check(`files entry ${listed}`, fs.existsSync(path.join(dir, listed)), "listed but missing");
}
for (const required of ["index.js", "client.js", "lib"]) {
  check(`runtime ${required} in files`, (pkg.files ?? []).includes(required), "must ship");
}

// Syntax check every module the loader will import.
const modules = ["index.js", "client.js", ...fs.readdirSync(path.join(dir, "lib")).map((f) => `lib/${f}`)];
for (const module of modules) {
  try {
    execFileSync(process.execPath, ["--check", path.join(dir, module)], { stdio: "pipe" });
  } catch (error) {
    problems.push(`${module}: syntax error: ${error.stderr?.toString() ?? error.message}`);
  }
}

if (problems.length > 0) {
  console.error("BUNDLE PROBLEMS:\n- " + problems.join("\n- "));
  process.exit(1);
}
console.log(`bundle manifest ok (${modules.length} modules)`);