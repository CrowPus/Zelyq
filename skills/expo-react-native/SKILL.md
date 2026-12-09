---
name: expo-react-native
description: Build and change a React Native app on Expo (managed workflow) with Expo Router and NativeWind. Use for any project on the "Expo — React Native" stack — screens, navigation, styling, state, lists, platform APIs. It is NOT a web project; the rules below are what keep that true.
---

# React Native on Expo — how this project works

This project renders with **React Native**, not the DOM. It previews in a
browser through Expo web (react-native-web), but the code is native RN: the
same files run on iOS and Android. Writing it like a web app produces
something that renders nothing on device and usually nothing on web either.

## Primitives — MUST

- Build UI from `react-native`: `View`, `Text`, `Pressable`, `ScrollView`,
  `Image`, `TextInput`, `FlatList`, `SectionList`, `Modal`, `Switch`,
  `ActivityIndicator`, `KeyboardAvoidingView`.
- **NEVER** `div`, `span`, `p`, `button`, `a`, `img`, `ul`/`li`, `input`,
  `<form>`, or any HTML element. There is no `onClick` (`onPress`), no `href`
  (`<Link href>` from `expo-router`), no `className`-less DOM.
- **All text lives inside `<Text>`.** A bare string in a `<View>` throws
  "Text strings must be rendered within a <Text> component".
- No `window`, `document`, `localStorage`, `navigator`, `alert`, DOM events,
  `URL`/`fetch`-to-same-origin assumptions, or web-only npm packages
  (`react-router-dom`, `framer-motion`, `@mui/*`, anything importing `react-dom`
  directly). `fetch` itself is fine.

## Navigation — MUST

- Routes are files under `app/`. `app/index.tsx` is `/`, `app/settings.tsx`
  is `/settings`, `app/item/[id].tsx` is a dynamic route.
- Layouts are `app/_layout.tsx` (and nested `_layout.tsx`) exporting a `<Stack>`,
  `<Tabs>`, or `<Drawer>` from `expo-router`.
- Navigate with `<Link href="/settings">` or
  `import { router } from "expo-router"; router.push("/item/42")`. Read params
  with `useLocalSearchParams()`.
- Do not hand-roll a router, a history stack, or conditional screen rendering
  in one component.

## Styling — MUST

- Prefer NativeWind: `className="flex-1 items-center gap-4 bg-background"`. It
  is wired (`global.css`, `metro.config.js`, `tailwind.config.js`, the babel
  preset). `StyleSheet.create({...})` is the alternative; both are fine, do
  not mix three systems.
- The project has a design system: colours are roles in `global.css`
  (`background`, `foreground`, `card`, `primary`, `muted`, `accent`,
  `destructive`, `border`), light and dark. Use the role
  (`bg-primary`, `text-muted-foreground`), never a raw colour like
  `bg-white`; give the app its identity by changing the values in
  `global.css` and the same ones in `lib/theme.ts`.
- Build from `components/ui/` (React Native Reusables): `Button`, `Text`,
  `Input`, `Label`, `Textarea`, `Card`, `Badge`, `Separator`, `Checkbox`,
  `Switch`, `RadioGroup`, `Select`, `Dialog`, `AlertDialog`, `Tabs`, `Alert`,
  `Progress`, `Skeleton`, `Avatar`, `Popover`, `DropdownMenu`, `Tooltip`,
  `Toggle`, `Icon`. Text inside a `Button` is `<Text>` from
  `@/components/ui/text`, so it takes the button's style. A project made before
  this may not have `components/ui/`; then style with NativeWind directly.
- No `.css` files beyond `global.css`. No cascading, no `:hover`, no
  descendant selectors, no `@media` — use `Pressable`'s state
  (`className="active:opacity-80"` or the `({ pressed }) =>` style prop) and
  `useWindowDimensions()` / `Platform` for conditionals.
- Layout is **Flexbox only**, and `flexDirection` defaults to **`column`**,
  not `row`. `gap` works. There is no `display: grid`, no `float`, no
  `position: sticky`.
- Respect notches: wrap screens in `SafeAreaView` from
  `react-native-safe-area-context` (the template already sets up the
  provider), or use `useSafeAreaInsets()`.

## Lists, images, input — MUST

- Long or data-driven lists: `FlatList` / `SectionList` / `FlashList`, not
  `.map()` inside a `ScrollView`. Give `keyExtractor`.
- Local images: `<Image source={require("../assets/x.png")} />`. Remote images
  need an explicit `width`/`height` (or a sized parent) or they render 0×0.
  For anything real, prefer `expo-image`'s `<Image>` (better caching).
- Text input is `<TextInput>` with `value` + `onChangeText`. There is no
  `<form>` and no native submit — wire a `Pressable` that calls your handler.

## Platform APIs — reach for an Expo module

`expo-image`, `expo-haptics`, `expo-linking`, `expo-constants`,
`expo-clipboard`, `expo-file-system`, `expo-image-picker`, `expo-location`,
`expo-notifications`, `expo-secure-store`, `expo-av`. Install with
`npx expo install <name>` (not plain `npm install` — `expo install` picks the
version that matches the SDK). **`expo-secure-store` is a no-op stub on web
preview** — build against it, but do not tell the user their secret is stored
securely until it runs on a device. Anything that needs a config plugin +
native prebuild (most Bluetooth, some camera/ML modules) is out of scope for
the web preview — say so rather than adding it.

## TypeScript gotchas — MUST

- **Timers are numbers here, not `NodeJS.Timeout`.** There is no `@types/node`
  in an Expo app. Type a timer as `ReturnType<typeof setTimeout>` (or
  `number`), never `NodeJS.Timeout` / `NodeJS.Timer` — that fails
  `tsc --noEmit` with "Namespace 'NodeJS' has no exported member".
- No `process.env` for app config — use `expo-constants`
  (`Constants.expoConfig?.extra`) or `EXPO_PUBLIC_*` vars read via
  `process.env.EXPO_PUBLIC_FOO` (the only `process.env` Metro inlines).
- Event handler types come from `react-native` (`GestureResponderEvent`,
  `NativeSyntheticEvent<…>`, `LayoutChangeEvent`), not from `react`'s DOM
  event types (`MouseEvent`, `ChangeEvent`, `KeyboardEvent`).
- `require()` for a local asset returns a number (an asset id), not a string.

## Scope — MUST

- Build the screens and interaction that were asked for. Do **not** spend the
  turn reverse-engineering assets: decoding PNG frames pixel by pixel with
  inline `node -e` scripts, measuring sprite sheets, or profiling image data
  is almost never the task and it burns the whole step budget. If you need a
  frame count or a dimension, read it once, cheaply, and move on. If an asset
  genuinely can't be used without analysis you cannot do quickly, say so and
  ask — don't grind.

## Store readiness — when asked to make the app store-ready

Zelyq's Ops engineer puts the app on the App Store and Google Play: it writes
the listing, draws the screenshots from the app's own screens and builds it.
It never changes code. What only the app itself can give is yours:

- **Icon**: `assets/icon.png`, exactly 1024×1024, PNG, **no transparency**
  (Apple refuses an alpha channel), no rounded corners (the stores round it).
  Set `expo.icon` to it in `app.json`. Also `expo.android.adaptiveIcon`
  with a `foregroundImage` (1024×1024, the mark inside the middle 66%) and a
  `backgroundColor`. Draw a real mark from the app's identity, never a
  placeholder: App Review rejects placeholder icons.
- **Privacy policy page**: a screen at `/privacy` written for this app (what
  it collects, why, how to ask for deletion, a contact). Both stores require
  a public address for it. If the app has sign-in, also a way to **delete the
  account** inside the app; Apple requires it.
- **Screenshot-ready content**: screenshots are taken from the web preview at
  phone size. Every screen people would want to see must show real-looking
  content without a sign-in: when the URL has `?store-demo=1`, fill the
  screens with believable sample data (names, prices, photos via the Studio)
  and skip onboarding. Never lorem ipsum, never "Test 1".
- **App Review access**: if signing in is required, a demo account that works
  (tell the person to keep its password in Vault as
  `STORE_REVIEW_DEMO_PASSWORD`).
- Leave `ios.bundleIdentifier`, `android.package`, `version` and build
  numbers alone: Zelyq sets them for each store build from the store kit.
- Nothing that only works on web: the store builds run the native app.

## Definition of done

- `npm run typecheck` is clean (`tsc --noEmit`).
- The Expo web preview renders the real screen on **every** route you added or
  changed — not a blank page, not a red Metro error overlay. Start the
  preview and look.
- No HTML elements, no `document`/`window`, in any `.tsx` under `app/` or
  `components/`.
- New screens are reachable through `expo-router` (a `<Link>`, a tab, or a
  `router.push`), not mounted conditionally inside another screen.
