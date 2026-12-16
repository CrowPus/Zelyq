# App Store and Google Play

Ops can put a mobile app (an app on the **Expo — React Native** stack) on Apple's App Store and
Google Play. It writes the listing, draws the screenshots, builds and signs the app, uploads it,
puts it in testing and sends it for review. Then it watches the review and tells you when the
answer comes. You give the keys only a person can make, look at what will be published, and
approve it.

- [What you need](#what-you-need)
- [Step by step](#step-by-step)
- [The Store page](#the-store-page)
- [Screenshots](#screenshots)
- [Building: the Mac, and Android](#building-the-mac-and-android)
- [What only a person can do in the stores](#what-only-a-person-can-do-in-the-stores)
- [Safety: what Ops may and may not do](#safety-what-ops-may-and-may-not-do)
- [New versions, and a rejection](#new-versions-and-a-rejection)
- [Troubleshooting](#troubleshooting)

## What you need

| | App Store | Google Play |
|---|---|---|
| Account | Apple Developer Program membership | Google Play developer account |
| Key for Zelyq | An **App Store Connect API key** with the Admin role (a `.p8` file, its key id and issuer id) | A **service account** JSON key, invited in Play Console with release rights |
| Signing | Handled by Xcode on your Mac, with the API key | An **upload key**: Zelyq makes it for you |
| Machine | **A Mac your team provides**, joined to Zelyq as a machine, with Xcode, CocoaPods and Node | Any Linux or macOS machine with Java 17 (the Android tools are installed on first use) |
| In Ops → Access | The app's store listings: *Manage*; its code: *Look*; the Mac: *Manage* | The app's store listings: *Manage*; its code: *Look* |

Apple builds only on a Mac. Zelyq never sends your app to someone else's Mac: the team provides
one, and on a self-hosted Zelyq the admin team looks after it.

## Step by step

1. **Make the app store-ready.** In the app's chat, ask the agent *"Make this app store-ready"*.
   It adds a 1024×1024 icon with no transparency, a privacy policy page, and a demo mode so every
   screen shows real-looking content for screenshots (see [Screenshots](#screenshots)).
2. **Add the keys.** Open the app, then **App stores** in its sidebar. A team admin adds the App
   Store Connect API key and the Google Play service account. Each is checked with Apple or Google
   before it is kept, and only in the team's Vault. Press **Make an upload key** for Android.
3. **Give Ops access** in Ops → Access → *App Store and Google Play* (and the Mac, for the App
   Store).
4. **Ask Ops.** Press **Ask Ops to do it** on the Store page, or tell Ops *"Put Shop on the App
   Store and Google Play"*. It checks what is ready, writes the listing, chooses the screens and
   draws the screenshots, and asks you for anything only you can give (Apple's team id, for
   example).
5. **Approve.** Look at the screenshots and the listing on the Store page and press **Approve for
   the stores**. Nothing goes to a store before this.
6. **Approve Ops's plan.** Ops shows the exact steps: register the bundle id, create the build
   pipelines, build, put the build in testing, send the listing, submit for review. Sending for
   review is confirmed on its own.
7. **Do the few things only you can do in the stores' own consoles** (Ops lists them, see
   [below](#what-only-a-person-can-do-in-the-stores)).

## The Store page

Open an app built on Expo and choose **App stores** in its sidebar.

- **Where it stands** in each store: the state of the version, the newest test build, and what you
  still have to do there. Press **Ask the store** to ask Apple and Google now.
- **Ready for the stores?**: every check, and who does each part: *Ops*, *you*, or *the app's
  agent* (anything that changes the app's code).
- **Store keys** (admins): the App Store Connect API key, the Google Play service account, and the
  Android upload key.
- **Demo account**: the account App Review signs in with, which the screenshots use too. Its
  password goes straight into the team's Vault from here (admins); never send it in a message.
- **Approve what goes to the stores**: what is still missing, or the approval button. You approve
  the listing, screenshots and details exactly as they are; any change afterwards asks again.
- **Screenshots**, **App details** (bundle id, package, version, addresses, category, the contact
  for App Review), and the **Store listing** for each store and language, with each store's
  character limits.

## Screenshots

Ops draws them like a designer would. Each store screenshot is a real screen of the app, captured
at the device's own size and resolution, placed in a device frame with a status bar, on a
background in the app's colours, with a short caption. You choose nothing by hand unless you want
to: Ops picks 4 to 6 screens that tell the app's story, writes the captions, and looks at the
result before showing you.

| Set | Size | Store |
|---|---|---|
| iPhone 6.9" | 1290 × 2796 | App Store (required; Apple scales it for smaller iPhones) |
| iPad 13" | 2048 × 2732 | App Store, only when the app runs on iPad |
| Android phone | 1080 × 1920 | Google Play, 2 to 8 |
| Feature graphic | 1024 × 500 | Google Play |

### Apps with a sign-in

Screenshots must show the app's real screens, not its sign-in or splash screen. There are two ways:

- **The screenshots sign in** (no change to the app). On the Store page, under **Demo account**,
  give the demo account's email and its password, and turn on *The screenshots sign in first*.
  Ops fills in how the sign-in screen looks from the app's code; you can correct it (the boxes'
  labels or placeholders, the button's words). Zelyq signs in once for each phone size, then takes
  every screen signed in. Use an account made for this, with sample content in it.
- **The app has a demo mode.** Screens are opened with `?store-demo=1`; an app made store-ready
  fills its screens with sample content and skips sign-in when it sees that.

*Ready for the stores?* says when an app asks to sign in and the screenshots have neither.

Each drawing is checked: a screen showing only a logo, a loading or sign-in screen, or the same
as another screen, is listed under **Screenshots** on the Store page. The screenshots cannot be
approved until they are drawn again with nothing wrong. Screens are taken in each listing's
language, so an app that follows the phone's language shows it.

## Building: the Mac, and Android

Ops writes a pipeline for each store from building blocks only (no free commands). It runs on
your machines like any pipeline, and you can open it in Pipelines. Its build step is
[`expo-build`](./pipelines.md#expo-build-an-expo-app-from-its-own-easjson): it reads the app's own
`eas.json` (the `production` profile) and app config, as `eas build` does, with the store's ids,
version and build number from the Store page. Nothing is sent to Expo's servers.

- **App Store**: runs on the Mac (a machine with the label `macos`). Expo prepares the native
  project, then Xcode archives, signs (automatic signing, with the API key) and uploads the build
  to App Store Connect. Apple processes it for a few minutes; Ops then puts it in TestFlight.
- **Google Play**: builds a signed `.aab` with the upload key from Vault. On this server it runs in
  Zelyq's Android image (Java and the Android SDK ready, 8 GB of memory); on another machine the
  Android command-line tools are installed the first time. Ops uploads the build to internal testing.
  **For a brand-new app, Google requires the first upload by hand**: download the `.aab` from the
  Store page and upload it in Play Console → Testing → Internal testing.

Secrets reach the build only from Vault, as `vault://` references; they are never written into the
pipeline, the app's code or its logs.

## What only a person can do in the stores

Apple's and Google's APIs do not cover everything. Ops tells you exactly what is left, and when:

- **Create the app** once: in App Store Connect (Apps → + → New App, with the bundle id Ops
  registered) and in Play Console (Create app, with the package name).
- **App Store**: the App Privacy answers. Ops tells you what to answer (`store_privacy_answers`).
- **Google Play**, in App content: Privacy policy, Data safety, Content rating, Target audience,
  Ads, and App access (the demo account).
- New personal Google Play developer accounts must run a **closed test with at least 12 testers
  for 14 days** before going to production.
- When Apple rejects a version, read App Review's message in App Store Connect (Resolution Center)
  and paste it to Ops: Apple's API does not give it.

## Safety: what Ops may and may not do

- Ops **never changes the app's code**. Anything in the app (icon, privacy page, demo mode) is the
  app's agent's work, which you ask for.
- Ops sees **secret names, never values**. Only a person adds the store keys and the demo
  account's password. A password is refused anywhere in the kit (the notes for App Review
  included); App Review gets it from Vault in its own field.
- **Nothing reaches a store without a person's approval** of the exact listing and screenshots,
  and every store step is part of a plan you approve. **Submitting for review** and **releasing**
  are always confirmed on their own. An outside agent can only ask.
- Every step is **proven** against the store's own answer (a build Apple processed, a release in
  Google's track), and recorded in the team's audit log.

## New versions, and a rejection

Ask Ops *"Ship version 1.3 of Shop to both stores"*. It raises the version, writes what's new,
redraws screenshots if the screens changed (you approve again), builds, and submits. Google Play
releases can go out gradually (for example to 20% first). When Apple approves a version that waits
for you, Ops asks before releasing it.

Ops watches each store every 15 minutes. A rejection opens an alert (email, Telegram, Slack or
Discord, as your team set up); the next approval closes it.

## Troubleshooting

| What you see | What it means |
|---|---|
| *Apple did not accept this key* | The `.p8`, key id and issuer id do not belong together, or the key was revoked. Make a new key with the Admin role. |
| *Not created in App Store Connect* | Create the app there with the bundle id shown; Apple's API cannot. |
| *Not created in Play Console* | Create the app, then upload the first `.aab` by hand. |
| *The team already has an Android upload key* | Google knows your apps by it. A new one needs Google's upload key reset in Play Console. |
| The App Store build is refused before it starts | iOS builds need a Mac machine (`macos` label), not Windows or a container. |
| *This is a sign-in screen* or *Almost nothing shows* under Screenshots | The screenshots did not get past the app's sign-in or splash screen. Set up the Demo account (or a demo mode), then ask Ops to draw them again. |
| *Signing in did not work* | The demo account's email or password is wrong, or the sign-in screen's words differ: the message quotes what the screen said. |
| Build *not processed yet* | Apple is still processing the upload; Ops waits up to 25 minutes, then asks you to try again later. |
