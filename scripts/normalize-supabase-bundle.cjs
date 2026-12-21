const fs = require("node:fs");

const bundlePath = "supabase-client.bundle.js";
const bundle = fs.readFileSync(bundlePath, "utf8");
const original = "fs=` \t\n\\r=`";
const escaped = "fs=`\\x20\\t\\n\\r=`";

if (!bundle.includes(original)) {
  throw new Error("Expected whitespace sequence not found in generated Supabase bundle.");
}

fs.writeFileSync(bundlePath, bundle.replace(original, escaped));
