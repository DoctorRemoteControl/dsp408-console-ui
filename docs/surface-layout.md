# Control surfaces

Export a surface as JSON to reuse its layout, virtual fader profile and named scenes in another console. In the example, the **Master** fader changes the gain on `Out1`, **Night limiter** shifts its limiter threshold by −6 dB, and **Quiet scene** sets both virtual controls. [Example surface](surface-example.json) · [JSON schema](surface-layout.schema.json)

Open the library under **Control surfaces**. Select **New surface** to start a draft. In the **UI editor**, add a tile and select it in the preview to edit its properties, change its width or move it within the grid. The preview uses sample values and simulates fader and scene changes. Select **Save surface** to make the draft available in the library. On a host with account-based sharing, **Share** saves the current layout in this browser and opens the account assignment. Apply pending JSON, scene, mapping and DSP target edits before sharing. Each saved surface has a menu with actions to duplicate, export and delete it.

A new fader has its own virtual control. Under **DSP targets**, choose a channel, function and parameter, plus the band or input for PEQ and matrix targets and select **Add DSP target**. For example, add **Out1 → Gain** and **Out1 → Limiter threshold** to make one fader adjust both. If a target is already mapped to a different fader, **Add offsets** combines the contributions after you confirm. **Advanced** provides the full graph editor and profile JSON.

The **Gain and limiter template** provides a linked trim for gain and one limiter, a second trim for all supported output limiters, and displays for the affected channel. When created offline the template includes all eight outputs. Check the bindings if your DSP exposes fewer outputs.

**Open control window** fills the app window with the selected surface. Opening the surface reads the current DSP settings and makes the mapped controls available. It sends no changes until you operate a control. Releasing a fader writes its targets and verifies the DSP readback. The tools menu lets you switch surfaces or enter browser fullscreen. Closing or switching surfaces ends live control. Reopening the same surface on the same DSP during this page session checks its targets again. Matching values restore the last confirmed fader positions, so a relative gain trim continues from its previous position.

## JSON version 1

Each object has `version` (the integer `1`), `id`, `name`, `profile`, `widgets` and `scenes`. The optional `columns` sets the grid width from 1 to 6 and defaults to 2. A layout can contain up to 64 widgets and 64 scenes. Surface, widget and scene IDs start with a lowercase ASCII letter or digit and use up to 24 lowercase letters, digits or hyphens. Widget and scene IDs are unique within their respective lists. Keep widget IDs stable when editing a C50 published surface because assignments name individual widgets.

`profile` is a [virtual fader profile](fader-mappings.md). Its node IDs follow the profile's own syntax. All bindings address the selected DSP. A profile can combine `@selected` with one exact device ID, in which case that device must be selected. Each channel, parameter and optional selector together identify one target.

Each widget has `id`, `type`, `label` and an optional `span` from 1 to the grid width. The default span is 1. List order determines placement.

Select **Tile icon** to put a symbol next to a tile's label in the preview and control window. Saved layouts include the optional `icon` name, for example `"icon": "mute"` on a mute button. Omit `icon` for a text label alone. The [JSON schema](surface-layout.schema.json) lists the available icon names.

| Widget `type` | Additional fields | Behavior |
| --- | --- | --- |
| `fader` | `control`, the ID of a `fader` node | Changes a virtual fader |
| `button` | `control`, the ID of a `switch` node, or `scene`, the ID of a scene | Toggles a switch or applies a scene |
| `meter` | `channel` | Shows its signal level |
| `indicator` | `source` equal to `online`, or `source` equal to `clip` with a `channel` | Shows connection or channel clipping status |
| `value` | `channel` and `parameter`, plus `band` for PEQ or `input` for matrix values | Shows a current setting |

Channel IDs are `InA` to `InD` and `Out1` to `Out8`. Limiter thresholds are available on outputs. Names and labels contain up to 128 printable characters.

A scene contains `id`, `name` and `values`. Each `values` key names a virtual fader or switch, with a number within that fader's range or a Boolean value for a switch. When triggered, a scene changes the listed positions and preserves the other current virtual positions.

Faders and buttons can set `limits` with entries keyed by the mapping parameter, each an object with `min` and `max`. These are absolute DSP values in the unit of that parameter, including for relative bindings. Defaults are −60 to +12 dB for gain and −90 to +20 dB for limiter thresholds. A widget can apply values only to settings connected through its virtual controls and the profile graph. A write also has to satisfy the DSP's own supported range. Use the + and − buttons for one fader step, type a value and press Enter, or select zero when it is within the fader range. For a directly bound relative gain fader starting at zero, selecting zero removes that fader’s trim. Each channel keeps its own baseline and the contributions from other controls.

The console checks references, types, duplicate IDs, linked expressions, scene position ranges and the relationship between `span` and `columns` when loading a surface. JSON export contains configuration. Live positions and captured DSP settings belong to the running session.
