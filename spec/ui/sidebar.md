---
status: draft
code:
  - src/ui/App.tsx
  - src/ui/FilterPanel.tsx
  - src/ui/AccountBadge.tsx
  - src/ui/sidebarState.ts
  - src/ui/folderScope.ts
  - src/ui/vaultSeen.ts
  - src/ui/useSpaceLayoutSeen.ts
  - src/domain/chatFolders.ts
  - src/domain/lockedDisplay.ts
screens:
  - journal
  - today
  - reminders
  - locked-space
---
# Sidebar, and the phone's Spaces page

## Purpose

The way around the app: a chat-style list of spaces, the views across spaces ("More"), and the account. On desktop
(860px and up) it's a column beside every page. On a phone there's no sidebar or drawer: the same panel is the first page.

## Layout

**Desktop**, a 248px column, top to bottom. Only the list in 4 scrolls.

1. "Notes", with the Hide sidebar icon at its right.
2. New note, the primary button, full width.
3. Search, with a ⌘K / Ctrl K hint. Opens the command palette.
4. The tab picked: Spaces or More.
5. Tabs: Spaces, More. Icon over label.
6. Account photo, name and email (opens the account menu), and a Settings gear.

**Phone.** The title is the tab's name: Spaces, More or Account. The title bar has the sync icon and Search. The tabs are
fixed at the bottom; Account's icon is the account photo. New note floats at the bottom right, above the tabs. The tabs
show on this page only: a space or view opens full screen, with a back arrow.

**Spaces tab.** Folder pills stay at the top and scroll sideways, with "+ New" and "Edit" fixed at their right. Below:
the space rows, then Archived.

**A space's row.** Avatar with the online dot. First line: name (bold when unread), muted bell, pin mark, time. Second
line: a one-line preview, then the unread badge. The open space has the soft accent background.

**Avatar**, the first that applies: padlock (locked, Locked style); chosen emoji (the cover's while disguised); Telegram
photo; the other person's (two members, and the space is named after them); a coloured initial (shared); an icon (the
default layout's, else chat, Quick notes or a plain space).

**More tab**, in order: Today, Reminders, Feeds, History, Calendar, Timeline, Map, Photos, Links, Files, Archive, Trash.
Reminders, Archive and Trash show a grey count above 0. Calendar and Timeline need the planning feature on.

**Account tab** (phone): the account, "Switch to" others, Lock private spaces (if any is unlocked), Add another account,
then the Settings list.

## Wording

- Folders: "All", "Feeds", "Shared", "Personal", then the account's own.
- A space's menu: "Pin to top" / "Unpin", "Archive space" / "Unarchive space", "Mark as read" / "Mark as unread",
  "Lock now", "Space settings".
- Previews: "No messages yet", "No posts yet", "Sensitive posts hidden", "Locked", "Waiting to be let in",
  "Set a PIN to view", "View-once photo", "View-once video", "View-once message".
- "Archived (3)", "No spaces in this folder."
- Account menu: "Switch to", "Lock private spaces", "Add another account", "Settings", "Send feedback", "Sign out"
  ("Sign out of Ann" with more than one account).
- Times: "now", "5m", the time (today), "Yesterday", "Mon" (under 6 days), "Nov 12".

## Behavior

- **Tapping a space** opens its default layout, or its unlock screen. A Feed Space, or one whose default is List, opens as it was
  left, with its filters and any open post, until the app restarts or a private space locks. Tapping the one that's open
  goes back to its default; in a Feed Space it closes the post, at the same place in the list.
- **Right-click, or a 450ms hold on touch,** opens the space's menu. Letting go doesn't open the space. Lock now shows
  only for an unlocked PIN space; Space settings not while locked; Mark as unread not while waiting to be let in, or to set a PIN.
- **Order:** pinned (latest pin first), then newest entry. Rows can't be dragged.
- **Folder pills** show with 2 or more spaces. Feeds shows if there's a Feed Space; Shared and Personal if any space is
  shared. All has every space, Feed Spaces too. Personal is the spaces only you are in, without Feed Spaces.
- **The folder picked** is kept on the device for each account. It also limits the views under More, except Feeds and
  Reminders, and the Search page; desktop's palette searches every space. On touch, a sideways swipe moves to the next one.
- **More's Feeds** is one list of posts from all Feed Spaces, whatever folder is picked. The Feeds pill only filters spaces.
- **Archived** is at the end of All only, closed each time. Its rows are dimmed, with no badge, pin or bell.
- **Hiding the sidebar** (desktop): the icon, ⌘\ / Ctrl+\ or the command palette. It goes completely, leaving a Show icon
  at the top left. Kept on the device.
- **The tab** is kept on the device. It starts on Spaces with 2 or more spaces, else More.
- **Back on a phone:** from a space to this page, never to another space; then the first tab; then out of the app.
- **Back on desktop** never returns to the space before.
- **New note** goes to the open space if it can be written to, else Quick notes.
- **Unread badge:** what others added since the space was last read, synced across devices within seconds. Counted for shared
  spaces, muted ones too; and, once opened a first time, for Telegram and WhatsApp chats and Feed Spaces.
  - A feed's posts count by when they reached the space, not when they were published, since it was last opened, clicked again
    or refreshed (and 15 seconds after). Left open, a feed doesn't keep marking new ones seen.
  - A space that opens as Photos, Files, Links, Map, Calendar or Timeline is seen once opened there.
  - Not counted: archived spaces, Saved Messages, Feed Spaces in Calm mode, and posts already read, muted or sensitive.
  - Marked unread by hand shows at least 1, even in Calm mode.
  - The Spaces tab shows the total, "99+" at most. While on More with nothing unread, a dot there means a space is open.
- **Preview:** the newest entry, translated if the space is. Groups start it with "Ann: " or "You: "; chats between two
  don't. An empty space shows its description. A Feed Space shows its top unread post that isn't sensitive or muted, or the newest
  unread one if its default view is Latest; a read one only once all are read. The time is that post's, but the row's place
  goes by the newest post.
- **Online dot:** someone else in a shared, unlocked space is online, or a Telegram contact is.

## States

- **Loading:** blank until the device's own data is read. **Offline:** everything works, and syncs later.
- **Session ended:** a banner over the page, "Your session ended. Your notes are safe here, but they won't sync until you
  sign in again.", with "Sign in again".
- **Locked:** the time and badge stay. Discreet (the default) keeps the name and avatar, but never a Telegram
  photo, with a blank preview. Disguise
  shows the cover's name, emoji and preview, and no sign of a lock. Locked shows the name, a padlock and "Locked".
- **Hidden and locked:** not in the list, counts or badges. If it locks while open, the app leaves it at once.

## Deliberate choices

- Feed Spaces aren't in Personal, so it stays about your own notes; All still has everything.
- A locked space looks ordinary by default, with its badge, but its preview is blank.
- A Telegram import starts with no unread badge, so years of old messages don't show as new.
- The pin is a mark, not a button: a button on every row was tried and removed.
- A phone has no tab bar inside a space. Search and New note aren't on Account.
- Hiding the sidebar leaves no strip of icons: that would be a second sidebar to keep in step.
- Folders move with arrows in Edit, not by dragging: the same everywhere, and easier on a phone.
- A shared space shows its own initial, not a member's face, unless it's named after the only other member.

## Platform differences

- Mac: a space can also open in a new tab or window, by Cmd-click or from its menu.
- iPhone and Android: folders are pages that follow the finger as you swipe.
