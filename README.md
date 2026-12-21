# strap-web

A small web page that talks to a Whoop 4.0 strap over Web Bluetooth: connect, live heart rate, and download of the data the strap stores (with the strap's clock set on every sync).

- Works in browsers with Web Bluetooth: Chrome/Edge on desktop and Android, and the Bluefy browser on iPhone. Safari does not support it.
- All data stays in the browser (IndexedDB). Nothing is uploaded.
- `whoop.js` is a JavaScript port of the [OpenStrap protocol](https://github.com/OpenStrap/protocol) package and is licensed AGPL-3.0, like the rest of this repository.

Not affiliated with WHOOP. For use with your own strap only.
