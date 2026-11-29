# DSP408 shared UI

Edit the shared screens, styles, icons and translations in `web/`. This repository
owns the console used by OpenWrt, Python, Electron and Java. Each host owns its
transport, permissions and device adapter. The C50 Wi-Fi setup belongs in OpenWrt.

Run `make test` and `make test-browser` for UI changes. Commit the source, then
export that commit to the affected hosts using the commands in the README.
The host checkouts carry the generated files so installations work offline.
