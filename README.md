# DSP408 Console UI

The browser console for the Python, Electron, Java and OpenWrt DSP408 applications. Edit the screens, shared styles, symbols and German/English messages in `web/`. The device transports belong to the four host applications. This project starts from the MIT-licensed DSP408-on-OpenWrt console at revision d8191ec.

## Bundle the UI

From this repository, run `python3 tools/export_console.py /path/to/your/application/web`. Use `--ref COMMIT` to pin a release and `--check` to verify an existing copy. The exporter includes the digest of every shared asset and the source commit in `console-ui.json`. Installed apps can serve those files locally.

A host can supply a sibling ES module named `console-adapter.js` and mark the shared index body with `data-console-host="true"`. An Electron window can load the index with `?host=desktop`. The adapter supplies device and connection data to the same renderers. The C50 uses its existing HTTP service. The standalone router Wi-Fi tool belongs to DSP408-on-OpenWrt.

[Design](docs/design.md) · [Host adapter contract](docs/implementation.md)
