# When something goes wrong

What to do when a release does harm, or the database holds something it shouldn't. In order: stop it, undo it, then
repair what it did.

**The database can only go back 7 days** (Cloudflare's free plan; 30 on the paid one), so don't leave a data problem for
later. There is no older copy.

| What's wrong | Do first | Then |
| --- | --- | --- |
| One feature does harm (Telegram, AI and so on) | Turn it off: `/admin`, Developer feature flags. Apps follow within 5 minutes | Fix it, release, turn it on |
| A version of an app does harm | Pause it: `/admin`, Paused app versions. The server takes none of its changes within a minute | [Undo an Android or Mac release](#undo-an-android-or-mac-release) |
| The website or server broke after a release | [Put the last version back](#undo-a-web-release), about a minute | Revert it on `main` |
| Entries lost or changed for many people | Stop what does it (the rows above) | [Take the database back](#take-the-database-back) |
| Entries lost or changed for one person | Look in the app's Trash and the entry's history | Only then the database, as it goes back for everyone |
| Photos or files deleted from Google Drive | [Drive's own trash](#photos-and-files), 30 days | |

`npx wrangler` commands need `npx wrangler login` once, by the owner, and run in this repository's folder. An agent may
look things up with them, but undoes a release or takes the database back only when the owner says so.

## Undo a web release

This puts back the website and the server as they were. It doesn't touch the database.

1. See the last versions, newest at the bottom. Each has its release as its tag, like `web-v2026.12.30.2`
   (those from before 2026-12-30 only have their time):

   ```bash
   npx wrangler versions list
   ```

2. Put one back:

   ```bash
   npx wrangler rollback <version-id> --message "why"
   ```

   Without a terminal: Cloudflare's dashboard, Workers & Pages, notes-app, Deployments, the version's `⋯`, Rollback.
3. **Revert the change on `main` too**, with a pull request. Otherwise the next release brings it back.

A release's database changes stay, so the older version runs on the newer database. That's fine when the release's
files in `migrations/` only add tables and columns, as most do. If one drops or renames something, release a fix instead.

If a range of web versions is paused, check that the one put back isn't in it.

## Undo an Android or Mac release

An installed app can't be put back to an older version: both only take a newer one. So the old code goes out under a new
number.

1. Pause the bad version (`/admin`, Paused app versions), with its first and last bad numbers. Leave the last one empty
   only while no fixed version is out, or the fix is paused as well. What people write meanwhile stays on their device
   and goes up later. Versions from before 2026-12-30 don't say which they are, and can only be paused all together.
2. Stop more people getting it, by taking down the file apps read to find updates. Each release puts it back:

   ```bash
   gh release delete-asset app-updates android.json --yes
   ```

   For the Mac, `mac.xml`.
3. Revert the change with a pull request. Merging it releases the old code as the newest version, in about 10 minutes.
4. Set the pause's last bad version to the one before the fix. Paused apps ask to be updated by themselves.

An iPhone gets its app from Xcode, so build and install it again.

## Take the database back

This takes **everyone's** entries, settings and accounts back to one moment: whatever the server received after it is
gone from it, and stays only on the device it was written on. For a few entries, prefer the Trash and each entry's history.

1. Stop what does the harm first, or it happens again. On a device that has entries written since then, use
   Settings, Download backup, to bring them back with Restore from backup once this is over.
2. Pick the moment just before it started, in UTC, and look it up. This changes nothing:

   ```bash
   npx wrangler d1 time-travel info notes-app --timestamp="2026-12-30T04:00:00+00:00"
   ```

3. Keep a copy of how it is now. The server answers no one while this runs:

   ```bash
   npx wrangler d1 export notes-app --remote --output="$HOME/notes-app-before-restore.sql"
   ```

   It holds everyone's entries: keep it out of the repository, and delete it once it's over.
4. Go back, with the bookmark step 2 gave:

   ```bash
   npx wrangler d1 time-travel restore notes-app --bookmark=<bookmark>
   ```

   **Write down the bookmark it answers with:** going back to that one undoes this.
5. If a release changed the database after that moment, its changes are gone as well. Run the release again, which
   applies them: GitHub, Actions, Web release, Run workflow.
6. Open the app on two devices and check that both show the same, and that something new written on one reaches the other.

A device that had synced past that moment notices, and gets everything again (since 2026-12-29). One opened only days
later may not, once the server has taken as many changes as were undone: if it lacks entries others have, download a
backup there first, then sign out and in.

## Photos and files

The database knows of photos and files; the files are in the space owner's Google Drive.

- **Deleted by the app** (since 2026-12-30): in Drive's trash for 30 days. The owner of the space opens
  [Drive's trash](https://drive.google.com/drive/trash), and restores them. What was in view-once, disappearing and
  since-encrypted entries isn't there: it's erased at once.
- For the app to show them again, its database has to know them too, so take the database back to before they were
  deleted as well, if it was many.

## Afterwards

Write in PLAN.md what happened and what now stops it from happening again, and see "What can't be taken back" in
AGENTS.md.
