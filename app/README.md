# SSSB Laundry — iOS app

A native iOS app for browsing and booking laundry timeslots in SSSB student housing. Built with SwiftUI. The backend it talks to is [`../api`](../api) in this same repo.

## Features

- View the full week of laundry timeslots for your apartment
- Book or cancel 1–2 groups per timeslot in a single action
- Filter the list to active hours and to a subset of laundry groups (useful when an object number covers several buildings)
- Show the booking rules SSSB publishes for your laundry room, picked by street address
- Add bookings to the system calendar with a reminder at the timeslot start
- A Live Activity in the hour before a booking, counting down to the start and then through the 15 minutes before it is released
- Pull-to-refresh and infinite scroll into future weeks
- Jump straight to a date with the calendar button, instead of paging a week at a time
- Long press a timeslot to book, cancel, add it to Calendar or copy the time without opening the sheet
- Haptic feedback when a booking action lands, telling a clean result from a partial one
- Invite the rest of the apartment with one link, shared or shown as a QR code, which signs
  them in on the spot if they have the app and survives a TestFlight install on the
  clipboard if they don't

## Requirements

- Xcode 26+
- iOS 26.0+
- A valid SSSB object number (format: `1234-5678-901`)
- The backend running at the URL set in `SSSBLaundry/Config.swift` (default: `https://sssb-laundry.eliasf.se`). Run it locally with `cd ../api && bun run dev`; its routes are documented in [`../api/README.md`](../api/README.md).

## Getting started

1. Open `SSSBLaundry.xcodeproj` in Xcode (from the repo root: `open app/SSSBLaundry.xcodeproj`).
2. Select an iOS 26 simulator or device and run the `SSSBLaundry` scheme.
3. On first launch, enter your object number. It is stored in `UserDefaults` and sent as the `X-Object-Id` header on every request.

## Project layout

```
SSSBLaundry/
  SSSBLaundryApp.swift     App entry point
  RootView.swift           Switches between sign-in and main view
  WeekView.swift           Weekly timeslot list, pagination, filters
  TimeslotRow.swift        Single timeslot row
  BookingSheet.swift       Book/cancel sheet for one timeslot
  TimeslotPlaceholder.swift  Redacted stand-in rows for a list that is still loading
  CalendarEventFlow.swift  Add-to-Calendar, shared by the sheet and the week list
  BookingFeedback.swift    Haptic and alert for a finished book/cancel
  LaundryFormat.swift      Day and time strings, always Europe/Stockholm
  EventEditView.swift      Calendar event editor wrapper
  SettingsView.swift       Object number, laundry room, visible groups, active hours, dibs
  DibsPriorityView.swift   Dibs and bookings in one list, ranked most wanted first
  LaundryRoomPicker.swift  Street-address picker for the laundry room rules
  LaundryRooms.swift       SSSB's per-room rules, transcribed from sssb.se
  BookingRules.swift       What Aptus refuses, and what SSSB only publishes
  ObjectIdSetupView.swift  First-run sign-in, and the paste that accepts an invite
  InviteLink.swift         Building and reading the one link the app shares
  QRCodeView.swift         That link as a QR code, for the invite sheet
  GroupChip.swift          Group status chip
  APIClient.swift          HTTP client (URLSession)
  Models.swift             Decodable DTOs and settings helpers
  LaundryStore.swift       @Observable store (week loading, actions)
  CalendarService.swift    EventKit integration
  LiveActivityService.swift App side of the booking Live Activity
  PushService.swift        APNs registration and preference sync
  AppDelegate.swift        APNs token callback, foreground banners, silent pushes
  NotificationSettings.swift  Reminder offsets and their @AppStorage keys
  ErrorPresenter.swift     Shared error alert presentation
  ObjectIdStore.swift      UserDefaults wrapper for the object id
  Config.swift             Base URL
Shared/
  LaundryActivityAttributes.swift  ActivityKit model, built into both targets
  Assets.xcassets/                 AccentColor, likewise shared by both targets
SSSBLaundryWidgets/
  SSSBLaundryWidgetsBundle.swift   Widget extension entry point
  LaundryLiveActivity.swift        Lock Screen and Dynamic Island views
Tools/
  GenerateAppIcon.swift            Regenerates the three AppIcon variants
```

## Vocabulary

The app uses SSSB's own words, with Aptus's labels wherever Aptus is what the
resident sees on screen:

| Term            | Means                                                              |
| --------------- | ------------------------------------------------------------------ |
| laundry room    | The room, at the address SSSB lists for your building               |
| session         | One booked time — what SSSB counts and what "max future bookings" caps |
| group           | Aptus's own `Grupp 1` / `Grupp 2` within a room; a booking covers 1–2 |
| timeslot        | A bookable window in the week list, before it is anyone's session   |
| object number   | The `1234-5678-901` from the rental agreement; sign-in              |
| Aptus tag       | The fob you tag in with, within 15 minutes of the start             |

SSSB's "time after booking" is how long your tag still opens the laundry room once
the session has ended — 60 minutes at all but eight addresses, none at six of them.
The app shows it as "access after a session".

Not "machine" (a group is several), not "object id" (SSSB says number), and never
"category" — those are deliberately hidden from the client.

## Branding

The accent colour is SSSB's brand blue, `#064A88`, with `#3E8BC8` — the lighter blue
from the same palette — as the dark-appearance variant, because `#064A88` on a black
background falls below any usable contrast ratio.

The app icon is the `washer` SF Symbol at its default `.regular` weight, white on the
brand blue. It is generated rather than drawn:

```sh
swift Tools/GenerateAppIcon.swift
```

That writes all three variants into `AppIcon.appiconset`. The light one is opaque (App
Store validation rejects a marketing icon with an alpha channel); the dark and tinted
ones are transparent, because iOS supplies its own backdrop behind those and only uses
the glyph.

## Tests

`SSSBLaundryTests` and `SSSBLaundryUITests` targets are scaffolded but currently empty.

## Things that will bite you

- **Times are pinned to Europe/Stockholm** (`LaundryStore.todayInStockholm()`,
  `addDays`). Falling back to the device timezone skips or duplicates days. Slots can
  span midnight, so any time-window filter has to wrap around — `ActiveHoursSetting`
  treats `start > end` as wrap-around and `start == end` as "no filter", not an empty
  range.
- **`startAt`/`endAt` may or may not carry fractional seconds.**
  `CalendarService.parseISO8601` retries without `.withFractionalSeconds`; keep that
  fallback.
- **Push preferences: `@AppStorage` is the source of truth, the server is a mirror**
  that `PushService.syncToServer()` overwrites. Deregister on toggle-off, sign-out and
  `authFailed` — otherwise the server keeps pushing a stranger's bookings to this phone.
  Reminders are entirely server-driven; a local `UNTimeIntervalNotificationTrigger`
  implementation was reverted on purpose (`1e5429a`), don't reintroduce it.
- **A silent push needs `UIBackgroundModes`, and there is no build setting for it.**
  `SSSBLaundry/Info.plist` exists only to carry `remote-notification`; every other key is
  still generated from `INFOPLIST_KEY_*` and merged on top of it. Being inside a
  file-system-synchronized group, it needs the same
  `PBXFileSystemSynchronizedBuildFileExceptionSet` the widget's does, or the build fails
  with "Multiple commands produce .../Info.plist". Without the background mode the
  cancellation push is simply dropped whenever the app is not in the foreground, and a
  reminder for a booking that no longer exists stays on the Lock Screen.
- **Notifications are removed by matching `startAt`, not the thread id.** The thread id
  carries the group ids and moves when the slot's groups change;
  `PushService.removeDelivered(forBookingStartingAt:)` compares the parsed `startAt` from
  each delivered notification's `userInfo`. The cancelling phone calls it directly rather
  than waiting for its own copy of the server's push.
- **The notification permission prompt sleeps 700 ms and hangs off the
  `NavigationStack`**, not `content`. An alert raised while the booking sheet is
  dismissing is dropped without a trace, and SwiftUI silently drops a second alert on a
  view that already has one.
- **The widget extension shares `Shared/` as a third source root.** All three roots are
  file-system-synchronized groups; `Shared/` is a member of both targets, so anything the
  app and the widget share goes there rather than being copied.
  `SSSBLaundryWidgets/Info.plist` is excluded from the extension's Copy Bundle Resources
  by a `PBXFileSystemSynchronizedBuildFileExceptionSet` — without it the build fails with
  "Multiple commands produce .../Info.plist".
- **`Color.accentColor` resolves against the *running* bundle**, which for a Live Activity
  is the widget extension, not the app. That is why `AccentColor` lives in
  `Shared/Assets.xcassets` and why both targets set
  `ASSETCATALOG_COMPILER_GLOBAL_ACCENT_COLOR_NAME`; with the colour in
  `SSSBLaundry/Assets.xcassets` alone the Lock Screen and Dynamic Island silently fall
  back to SwiftUI's default blue.
- **The Live Activity's phase flip is driven by `staleDate`, not by an update.** The app
  is normally suspended by the time the slot starts, so the widget resolves
  `state.phase == .grace || context.isStale`; the in-app supervisor task is the fast
  path, not the mechanism. `Activity.request` needs the foreground, which is why opening
  the app inside the lead hour is what starts it. Known limitation: the reminder pushes
  are visible alerts rather than silent ones, so if the app is never reopened the
  activity shows a spent countdown until the next launch reconciles it.
- **Calendar access is write-only** (`requestWriteOnlyAccessToEvents()`), so existing
  events can't be read. The `EKEventStore` must outlive the `EKEvent` — `PreparedEvent`
  carries both.
- **`LaundryRooms.all` is transcribed, not fetched.** SSSB fills the dropdown on
  <https://www.sssb.se/en/book-a-laundry-room/> from
  `wp-content/themes/sssb_pilot2/js/laundry.js`; that array is mirrored verbatim,
  their typos included, so a diff against the source stays readable. Nothing in the
  app is enforced from it — Aptus decides — and an unset room means the app shows no
  limits rather than asserting one, because "max future bookings" is 1 for 53 of the
  74 addresses and 2 for only 19.
- **`canBook`/`canCancel`, not `status`, decide what the app offers.** They are the
  presence of Aptus's own book button and unbook link, and the server refuses the action
  without them — so a group the portal gives no button for is disabled with a short
  reason rather than sent and bounced. A slot whose start has passed is the same answer
  one refresh later, so the app derives that itself. `GroupRestriction` in
  `BookingRules.swift` is the whole rule; `status` alone is not enough, and the per-room
  session quota is deliberately on the other side of the line — it warns, it never blocks.
- **`canBook` says nothing about the session limit.** Aptus keeps the button on every free
  slot and only refuses the booking, so the app works the limit out itself
  (`BookingRules.isAtSessionLimit`): the room's published maximum, a `BOOKING_LIMIT`
  refusal that still stands, or a dibs already open on a free slot. With dibs on, a free
  slot past it is offered as a dibs. Guessing wrong costs nothing, because the server
  books a free slot there and then when there turns out to be room.
- **The week list has an anchor, and it is not always today.** Jumping to a date
  throws away the loaded weeks and starts again at that day
  (`LaundryStore.anchorDate`), so held bookings live in `ownBookingsByWeek` rather than
  being read back out of `weeks` — the session limit and the Live Activity have to keep
  counting bookings the list no longer shows. A week response is the authority on its
  own dates, so refetching one replaces its entry and a cancellation drops out.
- **Aptus renders its weekly grid long past the last date it will book**, so the end of
  the list does not look like an empty response — it looks like a full week of slots
  with no book button on any of them (checked 2026-08-25: the horizon was 4 Oct, and the
  week after it still came back with 70 timeslots, every group `unavailable`). Paging on
  `timeslots.isEmpty` therefore never stops. `LaundryStore.isBarren` is the real test —
  nothing held, nothing still to come that is free — and `reachedEnd` wants two
  barren weeks running until a usable one has been seen, because late on a Sunday every
  slot left in the current week has already started.
- **Past the window and fully booked are the same bytes.** Both come back
  `status: "unavailable"`, `canBook: false`; nothing upstream separates "nobody may book
  this yet" from "somebody already did". `LaundryStore.EmptyReason` therefore reads the
  anchor, not the slots: a barren stretch on a date the user jumped to is the horizon,
  because a fortnight with every slot taken does not happen. Don't try to tell them
  apart from `status`.
- **A booking is never filtered out of the week list.** Active hours, the free-slots
  filter and the cut at today are all about what is worth browsing; a slot the user
  actually holds is shown whatever they are set to, stays on the list once it has
  started, and survives midnight when it began yesterday
  (`LaundryStore.belongsInList`, `Timeslot.hasOwnGroup`).
- **A group's `location` can be `null` upstream** — Aptus labels a single-room group on
  one line — and `LaundryGroup` decodes that as empty, which the rest of the app already
  reads as "no location to show". Making it non-optional again fails the whole week's
  decode with `BAD_RESPONSE`.
- **"Max future bookings" counts sessions, not groups, and only future ones.** One
  booked time is one session however many groups it covers (`BookedSlot`), and a
  session that has already started stops counting — the machines may still be
  running, but the next slot can be booked. `LaundryStore.maxGroupsPerBooking` is a
  different limit: Aptus's own cap of two groups in one booking action.
- **The week list's loading states are redacted rows, not spinners.**
  `TimeslotPlaceholder` builds throwaway `Timeslot`s dated 2099 so `TimeslotRow` doesn't
  dim them as already started, and the pagination `.task` hangs off each placeholder row
  — `LaundryStore.loadMoreIfNeeded` is what collapses those into a single fetch. Drawing
  the real row and redacting it is deliberate: a second set of shapes would drift, and
  the placeholder has to be exactly as tall as what replaces it.
- **A long-press action has no sheet to report into.** The row spins (`TimeslotRow`'s
  `isBusy`), the haptic on `store.lastOutcome` is the confirmation, and a failure is
  pushed into `store.lastError` so the list's one alert says it. The haptic sits on the
  week list rather than in `BookingSheet` because the sheet is already dismissing by the
  time a success lands — and a long press never opens one.
- **Only one destructive action asks first.** Cancelling releases the session back to
  everyone immediately and there is no undo, so the long-press cancel goes through a
  confirmation. It is a `.confirmationDialog` on the `List`, not on `content`, which
  already owns the error alert; likewise `CalendarEventFlow`'s alert.
- **An invite is a universal link, and the object number is in the fragment.**
  `https://sssb-laundry.eliasf.se/invite#1234-5678-901` — the fragment because no browser
  sends one to a server, and the number is username *and* password upstream. The three
  places that have to agree are `InviteLink.path`, the `applinks:` entry in
  `SSSBLaundry.entitlements`, and `api/site/apple-app-site-association`; the App ID in
  that last one is `$(DEVELOPMENT_TEAM).$(PRODUCT_BUNDLE_IDENTIFIER)`. Universal links
  reach SwiftUI two ways depending on whether the app was already running, so `RootView`
  handles `onOpenURL` *and* `onContinueUserActivity(NSUserActivityTypeBrowsingWeb)` —
  wiring only one of them works right up until the other case.
- **The deferred half of the invite is the clipboard, and iOS will not let us read it.**
  Someone without the app lands on `api/site/invite.html`, which copies the link before
  sending them to TestFlight. Reading `UIPasteboard.general.string` on the far side would
  raise the system's "Allow Paste?" alert, so `ObjectIdSetupView` instead asks
  `detectedPatterns(for:)` — which reports *shapes* without a prompt or the contents —
  and offers a `PasteButton`, where the tap is the permission. Don't swap that for a
  plain read.
- **Signing out and switching go through `ObjectIdStore.replace(with:)`.** The server
  pushes per object id, so the old registration has to be dropped and any Live Activity
  ended before the new number is stored, or the phone keeps getting reminders for an
  apartment it has left. The object number is deliberately not editable in Settings —
  copy it or sign out, and an invite link is the only other way in.
- **Hidden groups are stored as a comma-separated string of ids**
  (`activeGroups.hiddenIds`), because `@AppStorage` can't hold a `Set<Int>`. Go through
  `ActiveGroupsSetting.parse`/`encode` rather than rolling your own.

## Publishing an update to TestFlight

The app ships via TestFlight under bundle id `se.floreteng.SSSBLaundry`. Each upload needs a unique build number; the marketing version only needs to change for user-visible releases. TestFlight builds expire 90 days after upload — refreshing an expired build is just a build-number bump and a re-upload.

`CURRENT_PROJECT_VERSION` in the pbxproj is the *next* build number to use only if every past upload was committed. If an upload fails with `ENTITY_ERROR.ATTRIBUTE.INVALID.DUPLICATE` ("The bundle version must be higher than the previously uploaded version"), check the actual latest build in App Store Connect and bump past it.

Steps 1 and 2 also have a workflow: `.github/workflows/bump-build.yml` bumps
`CURRENT_PROJECT_VERSION`, commits it and cuts a GitHub release tagged
`v<MARKETING_VERSION>-<CURRENT_PROJECT_VERSION>`. Run it from the Actions tab when an
update is ready; it also runs itself once the latest release is 80 days old, so an
expiring TestFlight build has a fresh build number waiting before the 90 days are up.
Xcode Cloud's "SSSB Laundry new version" workflow archives every tag for TestFlight, so
steps 3–4 are the fallback on a Mac. The same tag also ships the Android app to Play's
closed testing (`.github/workflows/android-release.yml`, see `android/README.md`).

1. **Bump the version** in the `SSSBLaundry` target → General, or directly in `SSSBLaundry.xcodeproj/project.pbxproj`:
   - `CURRENT_PROJECT_VERSION` — increment for every upload (e.g. `1` → `2`).
   - `MARKETING_VERSION` — bump for user-visible releases (e.g. `1.0` → `1.1`).
2. **Commit** the version bump so the archive matches a tagged state. Optionally `git tag v<MARKETING_VERSION>-<CURRENT_PROJECT_VERSION>`.
3. **Archive** in Xcode:
   - Select destination **Any iOS Device (arm64)** (not a simulator).
   - Product → Archive. The Organizer opens when it finishes.
4. **Upload** from the Organizer:
   - Select the new archive → Distribute App → TestFlight & App Store → Upload.
   - Let Xcode manage signing.
5. **Wait for processing** in [App Store Connect](https://appstoreconnect.apple.com/) (usually 5–30 min). You'll get an email when the build is ready.
6. **Release to testers**:
   - Internal testers get the build automatically once processing finishes.
   - External testers need the build added to their group. The first build of a new `MARKETING_VERSION` triggers Beta App Review (typically <24h); subsequent build-number-only bumps within the same version skip review.

### Uploading from the command line

Instead of the Organizer, steps 3–4 can be done headlessly with the App Store Connect account already signed in to Xcode:

```sh
xcodebuild archive -project SSSBLaundry.xcodeproj -scheme SSSBLaundry \
  -destination 'generic/platform=iOS' -archivePath /tmp/SSSBLaundry.xcarchive \
  -allowProvisioningUpdates

# ExportOptions.plist: method=app-store-connect, destination=upload,
# teamID=XQ9HKBVB36, signingStyle=automatic, manageAppVersionAndBuildNumber=false
env PATH=/usr/bin:/bin:/usr/sbin:/sbin xcodebuild -exportArchive \
  -archivePath /tmp/SSSBLaundry.xcarchive -exportOptionsPlist ExportOptions.plist \
  -exportPath /tmp/export -allowProvisioningUpdates
```

The stripped `PATH` matters: Xcode's IPA packaging step runs `/usr/bin/rsync` (openrsync) with `-E`, and if Homebrew's rsync is earlier on `PATH` it serves the other end of the transfer and rejects `--extended-attributes`, failing the export with a bare `error: exportArchive Copy failed`. The real cause is only visible in the `.xcdistributionlogs` bundle printed at the top of the output.

### Things to keep working

- The Associated Domains capability must stay on the App ID, or the entitlement fails to
  sign. Xcode's automatic signing adds it with `-allowProvisioningUpdates`; a universal
  link that suddenly opens Safari instead of the app is the symptom of it having been
  dropped. iOS caches `apple-app-site-association` at install time, so a change to it
  only reaches an existing install on the next update.
- `NSCalendarsWriteOnlyAccessUsageDescription` must stay set (via `INFOPLIST_KEY_NSCalendarsWriteOnlyAccessUsageDescription` in the pbxproj) — App Review rejects builds that prompt for calendar access without it.
- The backend at the URL in `Config.swift` must be reachable during Beta App Review.
- App Store Connect → App Review Information should list the demo object number, `0000-0000-000`, so reviewers can get past the sign-in screen. The server answers it with sample data kept in memory — booking with it touches no real account (see `api/README.md`).
- Encryption export compliance: `ITSAppUsesNonExemptEncryption` should remain `NO` (HTTPS-only, no custom crypto). Set it in Info.plist to skip the per-build prompt.
