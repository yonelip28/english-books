// Raises the store version number by 1 before every new upload (Google Play / App Store reject a repeated number).
//   node tools/bump-version.mjs android   (versionCode in android/app/build.gradle)
//   node tools/bump-version.mjs ios       (build number in ios/App/App.xcodeproj/project.pbxproj)
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const platform = process.argv[2];
let file, re, label;
if (platform === "android") {
  file = path.join(root, "android", "app", "build.gradle");
  re = /(versionCode\s+)(\d+)/;
  label = "versionCode";
} else if (platform === "ios") {
  file = path.join(root, "ios", "App", "App.xcodeproj", "project.pbxproj");
  re = /(CURRENT_PROJECT_VERSION = )(\d+)(;)/g;
  label = "build number";
} else {
  console.log("Usage: node tools/bump-version.mjs android|ios");
  process.exit(1);
}
if (!fs.existsSync(file)) {
  console.log("Not found: " + file + ' - create the native project first (npx cap add ' + platform + ").");
  process.exit(1);
}
let n = 0;
const text = fs.readFileSync(file, "utf8").replace(re, (m, a, v, c) => {
  n = Number(v) + 1;
  return a + n + (typeof c === "string" ? c : "");
});
if (!n) {
  console.log("Could not find the " + label + " in " + file);
  process.exit(1);
}
fs.writeFileSync(file, text, "utf8");
console.log(platform + " " + label + " is now " + n + ".");
