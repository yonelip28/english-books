// Sets the AdMob values in src/appConfig.js by asking you questions - you never edit code by hand.
//   node tools/set-ads.mjs test   -> Google TEST ads again (testing = true), keeps every ID
//   node tools/set-ads.mjs real   -> asks for the 2 App IDs + 8 ad unit IDs, then switches to REAL ads (testing = false)
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";

const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "appConfig.js");
const mode = process.argv[2];
if (mode !== "test" && mode !== "real") {
  console.log("Usage: node tools/set-ads.mjs test|real");
  process.exit(1);
}
const { NETLIFY_SITE_ORIGIN, ADMOB_SETTINGS: cur } = await import(pathToFileURL(file).href + "?t=" + Date.now());
const next = JSON.parse(JSON.stringify(cur));

const APP_ID = /^ca-app-pub-\d{16}~\d{10}$/;
const UNIT_ID = /^ca-app-pub-\d{16}\/\d{10}$/;

if (mode === "real") {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: false });
  const lines = [];
  const waiters = [];
  let closed = false;
  rl.on("line", (l) => (waiters.length ? waiters.shift()(l) : lines.push(l)));
  rl.on("close", () => { closed = true; while (waiters.length) waiters.shift()(""); });
  const question = (q) => {
    process.stdout.write(q);
    return new Promise((res) => (lines.length ? res(lines.shift()) : closed ? res("") : waiters.push(res)));
  };
  async function ask(label, current, re, hint) {
    for (let tries = 0; tries < 20; tries++) {
      const shown = current ? " [Enter = keep " + current + "]" : "";
      const a = (await question(label + " (" + hint + ")" + shown + ": ")).trim();
      const v = a || current;
      if (re.test(v)) return v;
      console.log("\n  That does not look right. Expected: " + hint);
    }
    console.log("Too many wrong answers - nothing was changed.");
    process.exit(1);
  }
  const appHint = "ca-app-pub-<16 digits>~<10 digits>";
  const unitHint = "ca-app-pub-<16 digits>/<10 digits>";
  const isSample = (v) => !v || v.startsWith("ca-app-pub-3940256099942544");
  next.androidAppId = await ask("Android App ID", isSample(cur.androidAppId) ? "" : cur.androidAppId, APP_ID, appHint);
  next.iosAppId = await ask("iOS App ID", isSample(cur.iosAppId) ? "" : cur.iosAppId, APP_ID, appHint);
  for (const p of ["android", "ios"]) {
    for (const u of ["loading", "library", "search", "games"]) {
      next[p].units[u] = await ask(p + " ad unit '" + u + "'", cur[p].units[u], UNIT_ID, unitHint);
    }
  }
  rl.close();
  next.testing = false;
} else {
  next.testing = true;
}

const out = `// The ONLY settings file of the app. You do not edit it by hand: use the commands
//   npm run ads:test   (Google TEST ads - for testing on your own phone)
//   npm run ads:real   (asks for your AdMob IDs and switches to REAL ads - for the build you upload to the stores)

// Full address of the website on Netlify (no "/" at the end). Already filled in.
export const NETLIFY_SITE_ORIGIN = ${JSON.stringify(NETLIFY_SITE_ORIGIN)};

export const ADMOB_SETTINGS = {
  // true = Google's TEST ads. false = real ads. Never tap real ads yourself.
  testing: ${next.testing},

  // AdMob App IDs (Google's public SAMPLE IDs until you run "npm run ads:real").
  androidAppId: ${JSON.stringify(next.androidAppId)},
  iosAppId: ${JSON.stringify(next.iosAppId)},

  // AdMob "Native advanced" ad unit IDs (used only when testing is false).
  android: { units: ${JSON.stringify(next.android.units)} },
  ios: { units: ${JSON.stringify(next.ios.units)} },
};
`;
fs.writeFileSync(file, out, "utf8");
console.log("src/appConfig.js updated: " + (next.testing ? "TEST ads" : "REAL ads") + ".");
console.log("Now run:  npm run cap:android   (and/or  npm run cap:ios  on the Mac)");
