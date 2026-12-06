# Harness iOS app

Generate the Xcode project from `project.yml` before opening it:

```sh
xcodegen generate --spec project.yml --project .
```

## Install on a personal iPhone

Sign in to Xcode with the Apple ID that owns the free Personal Team, connect and trust the iPhone, and replace the placeholders below. `HARNESS_BUNDLE_ID` must be a unique reverse-DNS identifier. The selected device UDID and team ID are available in Xcode's Devices and Simulators window and account settings.

```sh
DERIVED_DATA_DIR="/tmp/HarnessDerivedData"
DEVICE_UDID="<DEVICE_UDID>"
PERSONAL_TEAM_ID="<PERSONAL_TEAM_ID>"
HARNESS_BUNDLE_ID="com.<unique>.harness"

xcodebuild \
  -project Harness.xcodeproj \
  -scheme Harness \
  -destination "platform=iOS,id=$DEVICE_UDID" \
  -derivedDataPath "$DERIVED_DATA_DIR" \
  -allowProvisioningUpdates \
  -allowProvisioningDeviceRegistration \
  HARNESS_TEAM_ID="$PERSONAL_TEAM_ID" \
  HARNESS_BUNDLE_ID="$HARNESS_BUNDLE_ID" \
  build

xcrun devicectl device install app \
  --device "$DEVICE_UDID" \
  "$DERIVED_DATA_DIR/Build/Products/Debug-iphoneos/Harness.app"

xcrun devicectl device process launch \
  --device "$DEVICE_UDID" \
  "$HARNESS_BUNDLE_ID"
```

The first launch requires trusting the developer profile on the iPhone: open **Settings > General > VPN & Device Management**, select the developer profile, and trust it. Builds signed with a free Personal Team expire after 7 days and must be rebuilt and reinstalled.

Push notifications are disabled by default so Personal Team builds remain signable. To opt in, build with `HARNESS_PUSH=1` and use a team and provisioning profile that include the Push Notifications capability. Debug builds receive the `development` APNs entitlement; Release builds receive `production`. The app asks for notification permission after pairing, registers its APNs token with the paired host, and opens the referenced record when a notification is tapped.

## Chat interface

The Action suite opens Inbox and Agents. Creative opens one Creator surface with copilot chat. The root header shows the suite selector and Settings icon. Full conversations hide both controls. Agent chats expose the computer's native browser through an encrypted remote view. Project tools retain sessions, assets, generations, changes, and worker output.

On Action roots, an icon-only Liquid Glass pill switches Inbox and Agents at the bottom center. The pill hides inside conversations.

`Features/Chat` owns the native message, avatar, transcript, and composer views. Their layout follows the desktop shadcn message and input patterns. SwiftUI owns keyboard behavior, text selection, and accessibility.

`Features/PersonalWorkspace` supplies live agents, Teams, automations, skills, and integrations through encrypted Link. Teams preserve member snapshots and actual child runs on the computer. Repeated submissions reuse durable receipts. `Features/Inbox` supplies explicit preview conversations. Production shows pairing until a compatible computer advertises live Inbox support.

Creator supports media import, verified downloads, native image and text edits, audio and video trim, portrait export, and timed captions. Brief approval pins a version. Handoffs carry those references into generation or copilot chat. Generation uses discovered models and an estimate before explicit confirmation. Uncertain submissions retain their receipt across restarts.

The matching Mac companion must expose `personal.inbox.v1` for live Inbox and `creator.workspace.v1` for Creator workspace operations. Generation submission requires a connected provider and `generation.submit.v1`. Personal Team builds disable push notifications by default.

Run `bash ios/scripts/test.sh` for the native build and behavior checks. The script uses random loopback ports and an isolated simulator. Inspect the visible chat flows through the shared device tools before accepting layout changes.
