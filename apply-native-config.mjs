// Run AFTER "npx cap add android" / "npx cap add ios" (it is safe to run again any time):
//     node tools/apply-native-config.mjs android
//     node tools/apply-native-config.mjs ios
// It writes into the generated native projects everything the app needs (notification icon, AdMob App ID, Firebase Messaging,
// tracking text, Google sign-in URL scheme) so none of it has to be typed by hand. It reads the AdMob App IDs from src/appConfig.js.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const platform = process.argv[2];
const { ADMOB_SETTINGS } = await import(pathToFileURL(path.join(root, "src", "appConfig.js")).href);

const read = (f) => fs.readFileSync(f, "utf8");
const write = (f, t) => fs.writeFileSync(f, t, "utf8");
const say = (m) => console.log("  " + m);
const warn = (m) => console.log("  !! " + m);

function copyDir(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const e of fs.readdirSync(from, { withFileTypes: true })) {
    const a = path.join(from, e.name);
    const b = path.join(to, e.name);
    if (e.isDirectory()) copyDir(a, b);
    else fs.copyFileSync(a, b);
  }
}

function androidSetup() {
  const androidDir = path.join(root, "android");
  const manifestPath = path.join(androidDir, "app", "src", "main", "AndroidManifest.xml");
  if (!fs.existsSync(manifestPath)) throw new Error('android/ not found. Run "npx cap add android" first.');

  copyDir(path.join(root, "android-notification-assets", "res"), path.join(androidDir, "app", "src", "main", "res"));
  say("notification icon + colour copied");

  let xml = read(manifestPath);
  const names = [
    "com.google.firebase.messaging.default_notification_icon",
    "com.google.firebase.messaging.default_notification_color",
    "com.google.firebase.messaging.default_notification_channel_id",
    "com.google.android.gms.ads.APPLICATION_ID",
  ];
  for (const n of names) xml = xml.replace(new RegExp('[ \\t]*<meta-data[^>]*android:name="' + n.replace(/\./g, "\\.") + '"[^>]*/>\\r?\\n?', "g"), "");
  const block =
    '        <meta-data android:name="com.google.firebase.messaging.default_notification_icon" android:resource="@drawable/ic_stat_book" />\n' +
    '        <meta-data android:name="com.google.firebase.messaging.default_notification_color" android:resource="@color/notification_accent" />\n' +
    '        <meta-data android:name="com.google.firebase.messaging.default_notification_channel_id" android:value="book_ready" />\n' +
    '        <meta-data android:name="com.google.android.gms.ads.APPLICATION_ID" android:value="' + ADMOB_SETTINGS.androidAppId + '" />\n';
  const m = xml.match(/<application\b[^>]*>\r?\n?/);
  if (!m) throw new Error("<application> tag not found in AndroidManifest.xml");
  xml = xml.replace(m[0], m[0] + block);
  write(manifestPath, xml);
  say("AndroidManifest.xml updated (notification meta-data + AdMob App ID " + ADMOB_SETTINGS.androidAppId + ")");

  if (!fs.existsSync(path.join(androidDir, "app", "google-services.json"))) warn("android/app/google-services.json is missing - put the file from Firebase there (Google sign-in and notifications need it).");
}

function plistSet(xml, key, valueXml) {
  const re = new RegExp("[ \\t]*<key>" + key + "</key>\\s*(<string>[\\s\\S]*?</string>|<array>[\\s\\S]*?</array>|<true/>|<false/>)\\s*", "g");
  xml = xml.replace(re, "");
  return xml.replace(/<\/dict>\s*<\/plist>\s*$/, "\t<key>" + key + "</key>\n\t" + valueXml + "\n</dict>\n</plist>\n");
}

function iosSetup() {
  const appDir = path.join(root, "ios", "App");
  const delegate = path.join(appDir, "App", "AppDelegate.swift");
  const plistPath = path.join(appDir, "App", "Info.plist");
  const podfile = path.join(appDir, "Podfile");
  if (!fs.existsSync(plistPath)) throw new Error('ios/ not found. Run "npx cap add ios --packagemanager CocoaPods" first.');
  if (!fs.existsSync(podfile)) throw new Error('ios/App/Podfile not found. The iOS project must be created with: npx cap add ios --packagemanager CocoaPods');

  fs.copyFileSync(path.join(root, "tools", "ios", "AppDelegate.swift"), delegate);
  say("AppDelegate.swift replaced (Firebase Messaging)");

  let pod = read(podfile);
  if (!/pod ['"]FirebaseMessaging['"]/.test(pod)) {
    pod = pod.replace(/(target 'App' do\r?\n)/, "$1  pod 'FirebaseMessaging'\n");
    write(podfile, pod);
    say("Podfile: FirebaseMessaging added");
  } else say("Podfile: FirebaseMessaging already there");

  let plist = read(plistPath);
  plist = plistSet(plist, "GADApplicationIdentifier", "<string>" + ADMOB_SETTINGS.iosAppId + "</string>");
  plist = plistSet(plist, "NSUserTrackingUsageDescription", "<string>המזהה ישמש להצגת פרסומות מותאמות אישית.</string>");
  plist = plistSet(plist, "SKAdNetworkItems", "<array>\n\t\t<dict>\n\t\t\t<key>SKAdNetworkIdentifier</key>\n\t\t\t<string>cstr6suwn9.skadnetwork</string>\n\t\t</dict>\n\t</array>");
  const gsi = path.join(appDir, "App", "GoogleService-Info.plist");
  if (fs.existsSync(gsi)) {
    const rev = (read(gsi).match(/<key>REVERSED_CLIENT_ID<\/key>\s*<string>([^<]+)<\/string>/) || [])[1];
    if (rev) {
      plist = plistSet(plist, "CFBundleURLTypes", "<array>\n\t\t<dict>\n\t\t\t<key>CFBundleURLSchemes</key>\n\t\t\t<array>\n\t\t\t\t<string>" + rev + "</string>\n\t\t\t</array>\n\t\t</dict>\n\t</array>");
      say("Info.plist: Google sign-in URL scheme set");
    } else warn("REVERSED_CLIENT_ID not found in GoogleService-Info.plist");
  } else warn("ios/App/App/GoogleService-Info.plist is missing - copy it there, then run this command again (Google sign-in needs it).");
  write(plistPath, plist);
  say("Info.plist updated (AdMob App ID " + ADMOB_SETTINGS.iosAppId + ", tracking text, SKAdNetwork)");

  if (process.platform === "darwin") {
    say("running pod install ...");
    const r = spawnSync("pod", ["install"], { cwd: appDir, stdio: "inherit" });
    if (r.status !== 0) warn('"pod install" failed - run it yourself in ios/App (CocoaPods must be installed).');
  } else warn('Run "pod install" in ios/App on the Mac.');
}

console.log("apply-native-config: " + platform);
if (platform === "android") androidSetup();
else if (platform === "ios") iosSetup();
else {
  console.log("Usage: node tools/apply-native-config.mjs android|ios");
  process.exit(1);
}
console.log("done.");
