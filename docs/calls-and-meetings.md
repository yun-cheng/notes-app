# Calls & Meetings — Ideas & Roadmap

`notes-app` already includes built-in **WebRTC 1:1 and group voice/video calls**, screen sharing, docked side-by-side mode (take notes while on a call), push-to-talk, per-participant volume, network signal indicators, live captions & translation, call history cards, and shareable guest `/call/:token` links.

This doc tracks high-value ideas from **Discord Voice, Google Meet, Zoom, Slack Huddles, Loom, Granola, and Otter** to guide future call & meeting upgrades.

---

## 1. High Value (Strongest Fit with `notes-app`)

| Inspiration | Feature | How it fits `notes-app` |
| --- | --- | --- |
| **Granola / Otter** | **AI Meeting Notes + Action Items** | Combine the notes you typed in the docked Space during the call with the call's live transcript to generate a structured summary card + clickable **Todos** (`[] @owner @due`) right in the Space (opt-in; never on encrypted Spaces) |
| **Discord Voice / Slack Huddles** | **Drop-In Voice Lounge (No Ringing)** | Show an always-available voice presence indicator in the Space sidebar (*"Sam, Alex in voice"*) so members can hop in and out casually with 1 click instead of ringing everyone |
| **Loom / Telegram** | **Async Screen & Video Clips** | 1-click record camera + screen (or quick round video note) right from the composer to send async walkthroughs/updates without scheduling a live call |
| **Google Meet / Zoom** | **Scheduled Meeting Cards** | Create a meeting entry with time, agenda, `.ics` calendar export, automatic pre-call reminder (via `entry_reminders`), and a 1-click **Join** button directly on the bubble |
| **Google Meet / Discord** | **On-Device Noise Suppression** | Run lightweight WebAssembly noise cancellation (e.g. RNNoise `AudioWorklet`) locally on the microphone track — cleaner voice in cafes/home offices with zero server cost |
| **Otter / Zoom** | **Call Recording to Google Drive + Timestamped Bookmarks** | Save audio/video recordings directly into the Space's Google Drive, let participants press a hotkey to "Mark moment" during a call, and link each bookmark to the exact timestamp in the synced transcript |

---

## 2. Call Experience & Controls (Meet / Zoom / Discord)

| Inspiration | Feature | Details |
| --- | --- | --- |
| **Google Meet / Zoom** | **Floating Reactions & Raise Hand** | Non-disruptive floating emoji bursts (`👏`, `👍`, `❤️`, `😂`) and a **Raise hand** queue in group calls |
| **Google Meet / Zoom** | **Background Blur & Virtual Backgrounds** | On-device webcam segmentation to blur messy rooms without uploading video frames |
| **Discord** | **Simultaneous Multi-Screen Share** | Allow multiple participants to share screens at once and let viewers pick which stream to focus or picture-in-picture |
| **Discord / Zoom** | **System / Tab Audio Sharing** | Share browser tab or desktop audio cleanly during screen shares (for demos, music, or watching videos together) |
| **Zoom / Google Meet** | **Host & Guest Moderation Controls** | Waiting room / knock-to-join approval for `/call/:token` guest links, **Mute all**, lock room, and co-host handoff |
| **Discord** | **Push-to-Mute & Audio Device Hot-Swap** | Quick mic/speaker/camera switcher with live audio preview before joining (green-room lobby) and instant AirPods/headset switchover without dropping the call |
| **Slack Huddles / Google Meet** | **Collaborative Drawing / Cursor Overlay on Screen Share** | Let viewers point or draw temporary annotations on top of a shared screen during design/code reviews |

---

## 3. Infrastructure & Scale (Future)

| Area | Feature | Why it matters |
| --- | --- | --- |
| **SFU Upgrade (Cloudflare Realtime / LiveKit)** | Selective Forwarding Unit for >6 participants | P2P mesh works great for 2–6 people; an SFU unlocks smooth 10–50 person calls with simulcast adaptive bitrates |
| **Mobile & Network Handoff** | Seamless ICE restart on Wi-Fi ↔ 5G switch | Keeps calls alive when walking out of the house without manually rejoining |
| **E2EE Insertable Streams** | True media end-to-end encryption for SFU calls | Extends `notes-app`'s E2EE Space guarantees to group calls if/when routed through an SFU |
| **Call Polls & Q&A** | Quick in-call polls saved straight to the Space | Reuses chat Poll cards so meeting votes remain part of the permanent Space record |
