# DSP408 Console UI

The browser console for the Python, Electron, Java and OpenWrt DSP408 applications. Edit the screens, shared styles, symbols and German/English messages in `web/`. The device transports belong to the four host applications. This project starts from the MIT-licensed DSP408-on-OpenWrt console at revision d8191ec.

**Overview** shows the available level, dynamics, delay, matrix and GEQ pages.
Choose **Inputs** or **Outputs** in the left navigation, then a physical channel.
On a phone, open **Menu** to access the same navigation. The workspace heading
identifies the selected channel and the toolbar lists its available processors. The firmware, transport and
reported channel capabilities determine which editors and actions appear. Each bank
remembers its selected channel and editor.

In **Overview → Matrix**, each output has one row. Click **On** or **Off** to
toggle that input's route. Click its **dB value** to edit the crosspoint gain.
Press Enter or leave the field to send a valid value. Escape cancels the edit.
The matrix shows the assignments and gains read back from the selected DSP.

**Presets** opens the directory for connections that expose preset operations. Selecting
a slot changes the target for Load or Save. The directory marks the active slot when
the device identifies it and shows unknown occupancy when a host supplies only slot IDs.

**Overview → Faders** lets you configure virtual sliders and switches, combine their values
and apply the resulting offsets to DSP gain and limiter thresholds. Profiles can be edited
and moved between consoles as JSON. [Fader profiles and a reusable example](docs/fader-mappings.md)

**Control surfaces** opens the surface library. Use **Edit** to arrange
faders, buttons and displays in a grid and set DSP targets directly for each fader.
Preview changes in the editor and select **Save surface** to update the library.
Saved surfaces appear by name in the desktop sidebar and as tiles on the phone overview.
Select one to open its controls directly. Use **Unpin surface** or **Pin surface** in its
library card menu to choose which shortcuts appear on this browser. The menu also offers
duplication, JSON export and deletion.
[Surface JSON and example](docs/surface-layout.md)

In **PEQ**, the graph previews the response while you drag a point. Release it to send
the change to the DSP. The dashed trace also previews a selected bypassed band. Use
**Apply** for edits typed into the band controls.

## FIR Painter

Choose **Inputs** or **Outputs**, select a supported FIR408 channel and open **Channel → FIR → Draw filter**.
For a standalone design, open **Device settings → Tools → FIR Painter**. With no DSP connected,
**Tools** is on the connection screen. A bookmark ending in `#fir-painter` opens the standalone editor directly.
Drag a point on the logarithmic
frequency axis or enter its frequency and gain. The graph overlays the requested response and the
response calculated from the exported 512-tap, 96 kHz linear-phase filter. Its delay is 2.67 ms.
The editor keeps separate drafts for each channel while the page is open.

Load a 512-coefficient TXT file to compare another filter. A two-column Hz/dB measurement or a
FIR Tools response CSV adds measured and predicted response curves on their own level scale.
Export the design as a DSP-compatible TXT file. On a channel with verified upload support,
**Prepare channel transfer** places it in the channel import form. To use an existing TXT file,
choose **FIR → Import file** on that channel. Review the channel and filter name, then confirm
**Import FIR file** to write it.

## Multiple DSPs

On a host that supports parallel devices, connect the first DSP and use
**Add another DSP** or the host's device registry. When two or more devices
are listed, the overview shows each connection and the highest current input
and output level. A click on a device opens its individual settings.
If metering fails for one DSP, the other devices keep updating.

A multi-device adapter provides `listDevices()`, `selectDevice(id)` and
`readDeviceMeters(id, {signal})`. List entries carry a stable ID, display
label, transport and connection state. The selected device's description
provides `deviceId` and an opaque `identity`. The console passes both with
detail requests. The host checks the binding before a write. Device selection
only switches the editor and the assistant to the indicated device. Other
connections stay open.

## Chat and MCP

Open **Assistant**, enter an OpenAI API key and select **Start chat**. The console can read the selected device and show proposed crossover changes for local review. **Assistant settings → External MCP connection** lets you pair the optional companion with external MCP clients or use credentials on the companion computer. [Setup, key handling and tools](docs/assistant.md)

## Develop the UI

Open this project's `web/` to change the interface. Run `make test` for the export
and JavaScript checks. `make test-browser` also exercises the shared host and
landscape-phone EQ in Chromium. The browser tests require `playwright-core`
on Node's module path and either its Chromium installation or a system browser
specified by `CHROMIUM_PATH`.

Load `web/theme.css` first on every console or host page. It defines the palette,
fonts, control size, spacing, focus ring and native form controls. A plain button
uses the standard treatment. Use `button-primary`, `button-secondary` or
`button-danger` for a specific action and `button-link` for a navigation link
that should look like a button. A pair of choices uses `setting-choices`
and `aria-pressed`.

Keep the console layout in `web/style.css` and the channel and dynamics strips in
`web/output-channel.css`. Their gain and threshold faders share the touch and
keyboard controls in `web/db-fader.js`. Feature styles consume the theme's CSS custom
properties. For example, changing `--control-size` updates standard buttons,
fields and sliders across the four hosts. Meter and filter colors have their own
entries in the palette so their signal meanings can be adjusted independently.

To try the output-channel prototype, serve the shared assets with
`python3 -m http.server 8408 --bind 127.0.0.1 --directory web` and open
[the local channel preview](http://127.0.0.1:8408/prototypes/output-channel/).
The controls simulate one output and reset on reload. The desktop toolbar also
previews the phone layout. Host exports omit the prototypes directory.

## Bundle the UI

Run `python3 tools/release_status.py` with all eight checkouts side by side.
It reports the local commits and the last known upstream counts, then verifies
all four bundled manifests and files against the committed UI. It runs offline.
Missing checkouts, local edits, missing tracking information, outdated branches
or mismatched bundles produce a nonzero exit status. An ahead count indicates
local commits to publish. The report does not inspect installed devices.


From this repository, run `python3 tools/export_console.py /path/to/your/application/web`. Use `--ref COMMIT` to pin a release and `--check` to verify an existing copy. The exporter includes the digest of every shared asset and the source commit in `console-ui.json`. Installed apps can serve those files locally.

A host can supply a sibling ES module named `console-adapter.js` and mark the shared index body with `data-console-host="true"`. An Electron window can load the index with `?host=desktop`. The adapter supplies device and connection data to the same renderers. The C50 uses its existing HTTP service. The standalone router Wi-Fi tool belongs to DSP408-on-OpenWrt.

| Host | Export destination inside the host checkout |
| --- | --- |
| DSP408-on-OpenWrt | `web/` |
| dsp408-console-tkinter (Python) | `dsp408_controller/web/` |
| dsp408-console-electron | `console/` |
| Open-DSP408-Controller | `dsp408-parent/dsp408-http/src/main/resources/web/console/` |

Use the `revision` in the host's manifest with `--ref` and `--check` to verify
that particular release. The exporter checks existing files before refreshing a
bundle. If it finds a local edit, inspect the host's Git diff and carry the change
into the owning project before running the export again.

[Design](docs/design.md) · [Host adapter contract](docs/implementation.md)
