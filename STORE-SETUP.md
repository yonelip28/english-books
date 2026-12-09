# Native apps (Android / iOS) — short reference

The full step-by-step guide is the Claude Doc "חדר קריאה — מדריך סופי". This file is only a reminder of how the pieces fit.

## What is automated
`npm run cap:android` / `npm run cap:ios` do: build the web app -> `cap sync` -> `node tools/apply-native-config.mjs <platform>` -> open Android Studio / Xcode.
The script (safe to run again) writes into the generated native projects:
- Android: notification icon + colour, notification channel, AdMob App ID (AndroidManifest.xml).
- iOS: `AppDelegate.swift` (Firebase Messaging), `pod 'FirebaseMessaging'`, AdMob App ID, tracking text, SKAdNetwork, Google sign-in URL scheme (Info.plist).

## No code is edited by hand
- `npm run ads:test` / `npm run ads:real` (asks for the AdMob IDs) write `src/appConfig.js` for you.
- `npm run bump:android` / `npm run bump:ios` raise the store version number before each new upload.

## What still needs your hands (Apple / Google / Firebase consoles and Xcode)
- Android: `google-services.json` -> `android/app/`; SHA-1 fingerprints (debug, upload key, Google Play signing key) in Firebase.
- iOS: `GoogleService-Info.plist` -> `ios/App/App/` (and added to the Xcode target); Xcode Signing & Capabilities: Push Notifications, Background Modes -> Remote notifications, Sign in with Apple; APNs key (.p8) in Firebase.
- Firebase Authentication: Google (and Apple) enabled.
- Privacy policy for the stores: https://<your-site>/privacy.html
- iOS project must be created with CocoaPods: `npx cap add ios --packagemanager CocoaPods`.
