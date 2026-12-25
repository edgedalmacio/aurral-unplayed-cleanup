# Unplayed Cleanup for Aurral

Finds songs nobody has played for a long time, lists them as **Leaving Soon**, and can delete them after a waiting period. Like Maintainerr, for music.

**Deleted files are gone for good.** Aurral has no recycle bin. Deleting is off until you turn it on.

## Install

You need Plex with your music in it. Tautulli is optional and adds older plays.

1. In Aurral, open **Settings > Plugins > Install from link** and paste this repository's URL.
2. Enter your Plex URL and the server owner's token, and your Tautulli URL and API key if you use it. Select **Test**.
3. Turn the plugin on, leaving **Admin access** on. Open **Library > Leaving Soon** and select **Check now**.
4. When the list looks right, turn on **Delete songs when their time is up**.

## Rules

A song joins the list when nobody has played it for **Days without a play**, counted from its last play or from the day Plex added it. It is deleted after **Days in Leaving Soon**. The defaults, 335 and 30, add up to one year. It checks once a day and deletes up to 500 songs each time; set **Most songs to delete per day** to 0 for no limit. A check stops deleting after 8 minutes and the next one continues.

These always stay:

- Songs played by anyone in Plex, Tautulli or Aurral within the limit
- Songs in anyone's Aurral playlists or favorites (checked just before deleting)
- Songs, not albums or artists, that the server owner rated in Plex
- Artists you **Keep** on the Leaving Soon page
- Songs it can't match to Plex by title, artist and album

If Plex, Tautulli or Aurral doesn't answer in full, or has no plays at all, nothing changes.

## Good to know

- **Plex playlists don't protect songs.** Plex doesn't show one person's playlists to another, so the plugin can't see them all.
- Plays are matched by title and artist, so playing one copy of a song keeps every copy.
- After a deletion, Aurral's monitoring won't download the song again, but anyone can still request it.
- Only admins can see the page.

Tested with Aurral 3.5.2's server code and simulated Plex and Tautulli servers. Aurral's plugin API is in beta and can change.

## Development

`npm test` needs Node 22 or newer and has no dependencies. MIT license.
