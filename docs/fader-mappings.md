# Virtual fader profiles

Open **Overview → Faders** to build a profile and preview the change at each DSP target. **Fader profiles** also opens the editor with the DSP disconnected. Use the JSON editor to paste or load a profile and export it for another console. Here is a reusable profile for a PA master, a stage trim and a limiter trim. [Stage and foyer profile](fader-profile-example.json)

In relative mode the initial control positions are the neutral state. Moving a control changes its target by `evaluation(current) − evaluation(initial)` in the target unit. In absolute mode the graph result is the requested DSP value. With the example profile, a master at −3 dB and a stage trim at −2 dB give a −5 dB change at Out1 and a −3 dB change at Out2. With no additional limiter trim and night mode off, both limiter thresholds move by −1.5 dB.

## Live operation

Capture the current device settings, review the targets and enable live operation. Capture establishes the base value of each target. Moving a control previews the result. Releasing it sends the changed values and reads them back. The normal device-specific limits and write permissions apply, and a limiter threshold change carries the other confirmed limiter settings through the write.

Live operation uses the selected DSP and requires independent channels, confirmed settings and a revision that the device host can use to reject a stale write. A target with a fixed device ID must match the selected DSP. `@selected` binds to the selected DSP at capture. Capture again when returning to the view, changing the profile or after the console detects a change to the DSP identity, preset, revision or affected settings. The results list shows whether each target was confirmed, uncertain or unsent if a group write is interrupted. Device writes accepted before an interruption remain applied.

## JSON version 1

A profile object contains `version` (an integer with value `1`), `name`, `nodes` and `bindings`. `nodes` and `bindings` are arrays with up to 512 entries each. A node has a unique `id` and a `type`. IDs start with an ASCII letter and use up to 64 letters, digits, underscores or hyphens. An optional `label` changes the display name. [JSON Schema](fader-profile.schema.json)

| Type | Additional fields | Result |
| --- | --- | --- |
| `fader` | `min`, `max`, `initial`, optional `step` (0.1 by default) | A number from a slider |
| `switch` | `initial` (Boolean) | A Boolean from a switch |
| `constant` | `value` (number or Boolean) | The given value |
| `add` | `inputs` (a nonempty array of numeric node IDs) | Sum of all input values |
| `scale` | `input` (numeric node ID), `factor` | Input multiplied by the factor |
| `clamp` | `input` (numeric node ID), `min`, `max` | Input limited to the specified range |
| `compare` | `left`, `right` (numeric node IDs), `op` (`lt`, `lte`, `eq`, `gte` or `gt`) | Boolean comparison |
| `and`, `or` | `inputs` (a nonempty array of Boolean node IDs) | True when all or any inputs are true, respectively |
| `not` | `input` (Boolean node ID) | Negation of the input |
| `if` | `condition` (Boolean node ID), `then` and `else` (node IDs of the same type) | The value of the selected branch |

Each binding contains `source`, `deviceId`, `channel` and `parameter`. Set `mode` to `absolute` or `relative` for numeric parameters. Omitting it preserves relative behavior for `gain` and `limiter-threshold` and selects absolute behavior for the other parameters. Switches use boolean sources and choices use zero-based numeric indices, both in absolute mode. Combine multiple influences in a node such as `add` and bind the result once to each target.

| Target | Parameters | Selector |
| --- | --- | --- |
| Channel | `gain`, `delay`, `mute`, `phase` (true means inverted) | Channel |
| PEQ | `peq-gain`, `peq-frequency`, `peq-q`, `peq-bypass`, `peq-type` | Channel and one-based `band` |
| Matrix | `matrix-route`, `matrix-gain` | Output channel and `input`, e.g. `InB` |
| Gate | `gate-threshold`, `gate-attack`, `gate-hold`, `gate-release` | Input channel |
| Compressor | `compressor-threshold`, `compressor-ratio`, `compressor-attack`, `compressor-release`, `compressor-knee`, plus input-only `compressor-frequency` and `compressor-type` | Channel with the corresponding processor |
| Limiter | `limiter-threshold`, `limiter-ratio`, `limiter-attack`, `limiter-release`, `limiter-knee` | Output channel |

For example, a switch node named `talk` can route a microphone to an output with this binding.

```json
{"source":"talk","deviceId":"@selected","channel":"Out2","parameter":"matrix-route","input":"InC"}
```

The device determines which settings and how many PEQ bands are available. The runtime verifies each requested leaf against the current DSP settings. Administrators can assign a surface containing those leaves and restrict the values of each widget. Crossover and FIR edits retain their dedicated review workflow.
