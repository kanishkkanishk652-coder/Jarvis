# Jarvis Stage 10.0 — Android Design System Adaptation Specification (Phase C)

> **Status:** Specification only. **No Android Kotlin/XML source files were modified during Stage 10.0 Phases A & B.**  
> This document defines the exact visual, typographic, spacing, and navigation parity mapping from the redesigned Web/Tauri shell (`src/index.css`, `src/components/navigation/navConfig.ts`) to the native Jetpack Compose client (`android/app/`).

---

## 1. Scope & Safety Rules

- Apply changes strictly to the Android UI/theme layer (`ui/theme/`, `ui/screens/`, and navigation chrome in `MainActivity.kt`).
- Do **not** alter:
  - Firebase Auth, FCM token handling (`FcmPushCoordinator.kt`, `JarvisFirebaseMessagingService.kt`), or WorkManager sync.
  - Stage 9.2A task contracts (`CloudTaskType` wire values, `requiresLocalApproval`, `DESKTOP_ACTION_BATCH`, `BROWSER_ACTION`).
  - Stage 9.2B intelligence parsing (`JarvisJsonParser.kt`, rolling conversation summary, SSE metadata).
  - Existing deep links targeting `JarvisNavTab.Tasks`, `JarvisNavTab.Devices`, or `JarvisNavTab.Notifications`.

---

## 2. Color Token Mapping (`ui/theme/Theme.kt`)

Stage 10.0.1 restores the original **Smoked Bronze** palette across Web (`src/index.css`), matching the existing Android `JarvisColors` (`Theme.kt`). Keep the Smoked Bronze theme intact on Android and align only missing container/surface tokens:

| Semantic Role | Web CSS Token (`src/index.css`) | Hex | Android `JarvisColors` Property | Compose `darkColorScheme` Slot |
|---|---|---|---|---|
| Canvas / Background | `--color-background` / `--color-surface` | `#141312` | `BgCanvas` | `background` |
| Lowest Surface / Chrome | `--color-surface-container-lowest` | `#0F0E0D` | `SurfaceLowest` (align from `#191716`) | (Bottom bar / drawer bg) |
| Card / Container Low | `--color-surface-container-low` | `#1D1B1A` | `SurfaceCard` | `surface` |
| Container Default | `--color-surface-container` | `#211F1E` | `SurfaceContainer` | — |
| Container High | `--color-surface-container-high` | `#2B2A28` | `SurfaceHigh` | `surfaceVariant` |
| Container Highest | `--color-surface-container-highest` | `#363433` | `SurfaceHighest` | — |
| Primary Accent | `--color-primary` | `#FFD165` | `PrimaryGold` | `primary` |
| On Primary | `--color-on-primary` | `#3F2E00` | `OnPrimaryGold` | `onPrimary` |
| Primary Container | `--color-primary-container` | `#EAB308` | `PrimaryContainer` | `primaryContainer` |
| On Primary Container | `--color-on-primary-container` | `#251A00` | `OnPrimaryContainer` | `onPrimaryContainer` |
| Secondary (Nominal) | `--color-secondary` | `#4FDBC8` | `SecondaryTeal` | `secondary` |
| On Secondary | `--color-on-secondary` | `#003731` | `OnSecondary` | `onSecondary` |
| Tertiary (Ice Blue) | `--color-tertiary` | `#ADDDFF` | `TertiaryIce` | `tertiary` |
| On Tertiary | `--color-on-tertiary` | `#00344C` | `OnTertiary` | `onTertiary` |
| Error | `--color-error` | `#FFB4AB` | `ErrorRed` | `error` |
| On Error | `--color-on-error` | `#690005` | `OnError` | `onError` |
| Text Primary | `--color-on-surface` | `#E6E1DF` | `TextPrimary` | `onBackground`, `onSurface` |
| Text Muted | `--color-on-surface-variant` | `#D3C5AC` | `TextMuted` | `onSurfaceVariant` |
| Hairline Border | `--color-outline-variant` | `#382F1E` | `OutlineHairline` | `outlineVariant` |
| Control Outline | `--color-outline` | `#9B8F79` | `OutlineControl` | `outline` |

### Visual Restraint Rules
- Use **1 dp hairline borders** (`OutlineHairline`) on cards instead of thick colored left-edge stripes.
- Reserve `PrimaryGold` (`#FFD165`) for primary actions, active navigation indicators, and focused inputs, and `SecondaryTeal` (`#4FDBC8`) for Focus Shield / nominal status.
- Avoid pill badges for static metadata; display statuses as quiet colored text labels or monospace captions.
- No decorative pulsing dots or glowing shadow halos behind static cards.

---

## 3. Typography Mapping

Web uses `Mona Sans` (display/headline/title), `Commissioner` (body/label), and `Red Hat Mono` (metrics/IDs/code). On Android, either bundle variable `.ttf` fonts under `res/font/` or fall back cleanly to system `FontFamily.SansSerif` / `FontFamily.Monospace` with matching optical weights and `fontFeatureSettings = "tnum"` on numeric metrics:

| Style Role | Web Font & Size | Android `Typography` Slot | Size / Line Height / Weight | Notes |
|---|---|---|---|---|
| Page Title | `Mona Sans` 24px / 30px | `headlineSmall` | `22.sp` / `28.sp`, `SemiBold` | Tight tracking `-0.2.sp` |
| Card Title | `Mona Sans` 15px | `titleMedium` | `15.sp` / `22.sp`, `SemiBold` | Single-line where possible |
| Body Copy | `Commissioner` 14px / 20px | `bodyMedium` | `14.sp` / `20.sp`, `Normal` | Subtle `+0.1.sp` tracking for dark bg |
| Navigation / Button | `Commissioner` 13px | `labelLarge` | `13.sp` / `18.sp`, `Medium` | Max 1 line, no wrap |
| Telemetry / IDs / Time | `Red Hat Mono` 11px | `labelMedium` | `11.sp` / `16.sp`, `Medium`, `Monospace` | Apply `fontFeatureSettings = "tnum"` |

---

## 4. Shape & Spacing Tokens

| Token | Web Value | Android Compose Equivalent |
|---|---|---|
| Control / Button / Input radius | `8px` (`--radius-control`) | `RoundedCornerShape(8.dp)` |
| Card radius | `12px` (`--radius-card`) | `RoundedCornerShape(12.dp)` |
| Sheet / Modal radius | `16px` (`--radius-panel`) | `RoundedCornerShape(16.dp)` |
| Outer screen padding | `16px` mobile / `24px` desktop | `16.dp` horizontal, `16.dp` vertical |
| Section vertical gap | `24px` | `Arrangement.spacedBy(16.dp)`–`20.dp` |
| Card internal padding | `16px`–`20px` | `16.dp` |
| Minimum touch target | `44px` | `48.dp` (`Modifier.heightIn(min = 48.dp)`) |

---

## 5. Information Architecture & Navigation Mapping

The Web shell now organizes Jarvis into **9 sections** (`NavSection` in `src/types/jarvis.ts`). The existing Android enum `JarvisNavTab` (`android/app/src/main/java/com/jarvis/commandcenter/data/Models.kt`) has **7 tabs**: `Dashboard`, `Chat`, `Voice`, `Tasks`, `Devices`, `Notifications`, `Settings`.

To stay native on small screens (max 5 bottom-bar destinations) and match the Stage 10.0 hierarchy:

| Web Section (`NavSection`) | Android Primary Bottom Bar Slot | Existing Android Screen / Mapping |
|---|---|---|
| `overview` | **1. Overview** (`Dashboard`, label `"Overview"`) | `DashboardScreen` — KPI strip (`SurfaceCard` with hairline dividers), active device summary, pending tasks, quick actions |
| `assistant` | **2. Assistant** (segmented toggle: **Chat** \| **Voice**) | Combines `Chat` + `Voice` tabs behind a top `SegmentedTabs` control while keeping both screens intact |
| `workspace` | **3. Tasks** (`Tasks`) | `Tasks` screen — task list, cloud task dispatch, and `supervisorHistory` |
| `devices` | **4. Devices** (`Devices`) | `Devices` screen — registered Windows/Android/Web devices, online status, revoke/rotate info |
| `notifications`, `settings`, plus Windows-only pointers | **5. More** (ModalBottomSheet) | Houses `Notifications` (with unread dot), `Settings` (Account, AI Providers, Connection), and optional read-only status rows for Windows-only `Computer Control`, `Automation`, and `Social Studio` |

> **Compatibility Note:** Keep `JarvisNavTab.Dashboard`, `Chat`, `Voice`, `Tasks`, `Devices`, `Notifications`, and `Settings` enum entries unchanged during the first visual pass so all deep links, notification intents, and unit tests continue to compile without migration churn.

---

## 6. Recommended Phase C Implementation Order

1. Update `JarvisColors` and `JarvisColorScheme` in `android/app/src/main/java/com/jarvis/commandcenter/ui/theme/Theme.kt` to match the hex table above.
2. Add shared Compose primitives (`JarvisSurfaceCard`, `JarvisMetricRow`, `JarvisSectionHeader`, `JarvisSegmentedTabs`, `JarvisEmptyState`) mirroring `src/components/ui/SectionPrimitives.tsx`.
3. Restyle `DashboardScreen`, `NotificationsScreen`, and `SettingsScreen` to remove thick borders/glows and apply hairline `OutlineHairline` dividers + `tnum` metrics.
4. Migrate `MainActivity.kt` bottom bar from 7 crowded tabs to 4 primary tabs + `More` modal bottom sheet (keeping `Chat` & `Voice` accessible via segmented switch inside `Assistant`).
5. Run `./android/gradlew -p android :app:testDebugUnitTest` and verify on a physical device or CI runner (avoiding gVisor resource-processing stalls).
