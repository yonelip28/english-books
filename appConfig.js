// The ONLY settings file of the app. You do not edit it by hand: use the commands
//   npm run ads:test   (Google TEST ads - for testing on your own phone)
//   npm run ads:real   (asks for your AdMob IDs and switches to REAL ads - for the build you upload to the stores)

// Full address of the website on Netlify (no "/" at the end). Already filled in.
export const NETLIFY_SITE_ORIGIN = "https://englishbook28.netlify.app";

export const ADMOB_SETTINGS = {
  // true = Google's TEST ads. false = real ads. Never tap real ads yourself.
  testing: true,

  // AdMob App IDs (Google's public SAMPLE IDs until you run "npm run ads:real").
  androidAppId: "ca-app-pub-3940256099942544~3347511713",
  iosAppId: "ca-app-pub-3940256099942544~1458002511",

  // AdMob "Native advanced" ad unit IDs (used only when testing is false).
  android: { units: {"loading":"","library":"","search":"","games":""} },
  ios: { units: {"loading":"","library":"","search":"","games":""} },
};
