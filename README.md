# strap-web

A small web page that talks to a Whoop 4.0 strap over Web Bluetooth: connect, live heart rate, and download of the data the strap stores (with the strap's clock set on every sync).

- Works in browsers with Web Bluetooth: Chrome/Edge on desktop and Android, and the Bluefy browser on iPhone. Safari does not support it.
- All data stays in the browser (IndexedDB). Nothing is uploaded.
- `whoop.js` is a JavaScript port of the [OpenStrap protocol](https://github.com/OpenStrap/protocol) package and is licensed AGPL-3.0, like the rest of this repository.

Not affiliated with WHOOP. For use with your own strap only.

## The app

`app/` is the phone app built on top of `whoop.js`: Home (recovery, strain and sleep rings, activities), Sleep, Strain, Trends and Journal. Open `/app/` in Bluefy and tap Connect each morning. It shares the stored data with the test page. Recovery, strain and sleep are our own first models (`app/scores.js`), computed in the browser.
