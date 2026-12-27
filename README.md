# Unplayed Cleanup for Aurral

[![Aurral latest](https://github.com/edgedalmacio/aurral-unplayed-cleanup/actions/workflows/aurral-latest.yml/badge.svg)](https://github.com/edgedalmacio/aurral-unplayed-cleanup/actions/workflows/aurral-latest.yml)
[![Aurral nightly](https://github.com/edgedalmacio/aurral-unplayed-cleanup/actions/workflows/aurral-nightly.yml/badge.svg)](https://github.com/edgedalmacio/aurral-unplayed-cleanup/actions/workflows/aurral-nightly.yml)
[![Release](https://img.shields.io/github/v/release/edgedalmacio/aurral-unplayed-cleanup)](https://github.com/edgedalmacio/aurral-unplayed-cleanup/releases/latest)
[![Downloads](https://img.shields.io/github/downloads/edgedalmacio/aurral-unplayed-cleanup/total)](https://github.com/edgedalmacio/aurral-unplayed-cleanup/releases)

Finds songs nobody has played for a long time, lists them as **Leaving Soon**, and can delete them after a waiting period. Like [Maintainerr](https://github.com/Maintainerr/Maintainerr), for music in [Aurral](https://github.com/lklynet/aurral).

**Deleted files are gone for good** unless you set a recycle folder, because Aurral has no recycle bin. Deleting is off until you turn it on.

## Install

You need [Plex](https://www.plex.tv/) with your music in it. [Tautulli](https://github.com/Tautulli/Tautulli) is optional and adds older plays.

1. In Aurral, open **Settings > Plugins > Install from link** and paste this repository's URL.
2. Enter your Plex URL and the server owner's token, and your Tautulli URL and API key if you use it. Select **Test**.
3. Turn the plugin on, leaving **Admin access** on. Open **Library > Leaving Soon** and select **Check now**.
4. When the list looks right, turn on **Delete songs when their time is up**.

## Rules

A song joins the list when nobody has played it for **Days without a play**, counted from its last play or from the day Plex added it. It is deleted after **Days in Leaving Soon**. The defaults, 335 and 30, add up to one year.

A song that isn't in Plex has no such date, so its time starts at the first check that misses it. If Plex finds the song later, that is forgotten and the Plex date counts.

The plugin checks once a day and deletes up to 500 songs each time; set **Most songs to delete per day** to 0 for no limit. A check stops deleting after 8 minutes and the next one continues.

These always stay:

- Songs played by anyone in Plex, Tautulli or Aurral within the limit
- Songs in anyone's Aurral playlists or favorites (checked just before deleting)
- Songs, not albums or artists, that the server owner rated in Plex
- Artists, albums and songs you **Keep** on the Leaving Soon pages

If Plex, Tautulli or Aurral doesn't answer in full, or has no plays at all, nothing changes.

## Recycle folder

Set **Recycle folder** to keep deleted songs for a while, as in Radarr, Sonarr and Lidarr. Leave it empty to delete for good.

- Create the folder first, then choose it in the settings. In Docker, it must be in a folder that Aurral has mounted.
- You can choose the recycle bin of a NAS or Windows share (`#recycle`, `@Recycle` or `$RECYCLE.BIN`), even inside your music library. The plugin uses a hidden folder in it, `.aurral-unplayed-cleanup`, because Aurral skips those and would otherwise add the songs again. It also adds a `.plexignore` file for Plex. Emptying the bin is fine at any time.
- Any other folder must be outside the music library, or have a name that starts with a dot.
- Outside a recycle bin, songs go to `Unplayed Cleanup/<date>/<artist>/<album>` in that folder; in one, the hidden folder has the same layout. After **Days to keep recycled songs**, 7 by default, that day's folder is deleted. The plugin never deletes anything else there.
- If the folder is missing or full, nothing is deleted, and the Leaving Soon page says why.
- Recycled songs still take up space until they are deleted. Covers, `.nfo` and lyrics files are not kept.
- To restore a song, move it back to your Library folder, scan, and select **Keep song** if it returns to the list.
- Songs you delete in Aurral yourself don't go here.

## The list

**Library > Leaving Soon** shows album covers, with what leaves first at the top, then the largest. You can also sort by size alone. Open an album to see its songs, play them, and keep a song, the album or the artist.

To show the list in Plex too, turn on **Show the list in Plex**. The plugin then keeps a collection of these albums in your Plex music library, updated at each check. It is called **Leaving Soon in Music** unless you change **Plex collection name**.

- An album is in the collection even when only some of its songs are leaving. Playing a song saves that song.
- Songs that aren't in Plex show only in Aurral.
- The plugin only changes a collection it made. If the name is taken, it says so on the page and leaves Plex alone.
- Turning the setting off removes the collection at the next check. Turn it off and select **Check now** before you remove the plugin.

## Good to know

- Songs that Aurral and Plex name differently are matched by file path, so both need to see the music at the same path. Otherwise those songs count as not in Plex. In a large Library, looking up every file can take a few checks, and songs not looked up yet stay.
- **Plex playlists don't protect songs.** Plex doesn't show one person's playlists to another, so the plugin can't see them all.
- When an album has no songs left, its folder goes too if it holds only covers, `.nfo` and lyrics files. The same goes for the artist's folder. Any other file or folder keeps it.
- Plays are matched by title and artist, so playing one copy of a song keeps every copy.
- After a deletion, Aurral's monitoring won't download the song again, but anyone can still request it.
- Everyone in Aurral can see the list and play what's on it. Only admins can keep songs or start a check. Anyone with access to the music library can see the Plex collection.
- Aurral gets covers from the [Cover Art Archive](https://coverartarchive.org/), using the album's MusicBrainz ID. Some albums have none.

The list and the Plex collection have run on a real Library of about 12,600 songs. Deleting has been tested in Aurral 3.5.2's server with sample songs, so check the first batch it deletes. Aurral's plugin API is in beta and can change.

## Development

`npm test` needs Node 26, the version Aurral uses, and has no dependencies. `node compat/run.mjs` tries the plugin in a real, temporary Aurral and needs Docker. GitHub runs it every day against Aurral's latest release and its nightly build.

To release, raise `version` in `manifest.json` and `package.json` and push to `main`. GitHub tests it and publishes the zip that Aurral installs.

## Credits

The idea comes from [Maintainerr](https://github.com/Maintainerr/Maintainerr), which does this for movies and TV. This is a separate project, not affiliated with Maintainerr, Aurral, Plex or Tautulli, and shares no code with them.

MIT license.
