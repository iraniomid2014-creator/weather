/* Skyview — site settings. This is the only file a site owner edits for the data relay.

   RELAY is the address of the data relay on the SAME site as the app. Upload the `relay/` folder next to
   `skyview/` (or inside it) and keep this path matching the file you uploaded:

       export const RELAY = 'relay/relay.php';   // PHP (most shared hosts)
       export const RELAY = 'relay/relay.mjs';   // Node (if you run the Node relay)

   The app asks BOTH routes (direct + relay); the first answer wins and is remembered on this device.
   Lines that cannot reach Open-Meteo still get data via your server; lines that can still use direct.

   Empty string ('') disables the relay and only uses the public APIs.

   A relay on another domain needs that origin in connect-src in index.html (and BUILD raised in sw.js).
   After uploading relay files, open  …/relay/relay.php?s=check  — it must show the upstream services as OK.
   The installation guide (README-INSTALL-FA.txt, section 12) has the full steps. */

// Default: same-folder PHP relay. On GitHub Pages (static only, PHP cannot run) the relay is skipped automatically;
// elsewhere, if the file is missing or unusable, it is disabled for the session after the first failure and direct still works.
export const RELAY = 'relay/relay.php';
