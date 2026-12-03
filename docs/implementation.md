# Shared DSP console implementation plan

**Goal** — The C50, standalone Python, Electron and managed Java applications launch the same packaged DSP console.

**Architecture** — Maintain the shared UI in this standalone project’s `web/`. Every host bundles a pinned copy. Each standalone desktop or Java host places its own ES module named `console-adapter.js` beside a verified copy of the shared assets. A host enables the adapter by serving the shared index with `data-console-host="true"` on its body or launching its local index with `?host=desktop`. Ordinary router pages keep their existing HTTP entry points.

## Adapter contract

Export `createHost()`, returning an object with these asynchronous methods.

- `describe()` returns `{connected, label, inputs, outputs, transports, reads, targets?, target?, readOnly?}`. Inputs and outputs are ordered arrays of physical IDs such as InA and Out8. Reads are the supported C50 operation names for the selected device. Transports are chosen from `tcp`, `usb`, `registered` and `simulation`. Targets use `{id,label}`.
- `describe()` can include `writes` for device-wide operations, `readChannels` for per-operation channel restrictions and `bandCounts` for the PEQ on each channel. A connected Java registry can switch its selected device through `connect` without first disconnecting it. An optional `quit()` closes the standalone application.
- A later `capabilities` response can update `reads`, `readChannels` and `writes` when the host has decoded the device snapshot. The UI uses the updated operation lists for navigation and requests.
- `listTargets(transport)` returns available USB, registered or simulated targets. `connect({transport,address,port,id})` and `disconnect()` change the native connection. On success the shared UI reloads the selected device's topology. A host can supply `manage()` for host-specific setup, such as the Java device registry.
- `request(operation,{method,query,body,signal})` returns a decoded operation result. Query and URL-encoded body fields are plain string dictionaries using the existing C50 parameter names. Preserve duplicate information in compound parameters as specified by that operation. Errors can include `httpStatus`. Return confirmed values and preserve stale revision errors. Report only readings and write targets actually supported by the endpoint. The C50 OpenAPI and existing screen call sites define each operation's data shape.
- All connected hosts provide `status`, `meters` and `capabilities` with the actual firmware, physical channel records and `write_channels` respectively. Unknown fields stay unknown. Hosts validate connection identity and write permissions themselves. Additional read and edit operations cover the host's existing features.
- An adapter with account-based sharing can implement `async getSurfacePublisher()`. The editor calls it when opened, including in the offline tools. Resolve to `undefined` when the signed-in user cannot share, or return an async function that accepts the saved result of `compileSurface()`. The function resolves after sharing, resolves to `false` on cancellation, and throws an error with a user-facing message on failure.

## Reading and writing

- Return the native snapshot revision as `settings_version` when a read has an editable counterpart. Submit the displayed revision with the edit and reject stale baselines with HTTP status 409. A meter envelope can carry a changed settings revision to trigger a fresh status read.
- Return `{ok:true,outcome:"acknowledged"}` for a command that has only a transport acknowledgement. A verified scalar write can return `{ok:true,outcome:"verified",readback:{id,...}}`. Unknown measurements and unsupported fields can be null. A timestamped meter response carries the original sample time in `recorded_at` and can supply `meter_fresh` from its native validity checks. Aggregate Mini input signal and clip flags describe the entire input bank.
- Advertise preset operations and return the actual directory or `capabilities.preset_slots`. When the directory read also identifies the active slot, include `active_slot` in that response. Use `null` for an unknown slot. Omit the field when a separate read is needed. Simulated Mini store/recall uses the simulator's own revision.
- Expose a recoverable channel-link plan through `link-edit-capabilities.saved_plan`, scoped to firmware and endpoint. The UI sends its opaque token back to the host to apply or discard the plan.
- Hosts own connection lifetimes. Python serves the local UI on loopback and tracks open browser tabs. Java keeps device registration and its monitoring and management permissions on the server. Router-specific Wi-Fi configuration lives in the OpenWrt checkout.

## Integration checklist

1. **Shared UI and packaging**. Add the common bootstrap and connection panel, route hosted requests through the adapter, and use its actual channel topology and capabilities. Preserve existing C50 startup and deploy scripts. Add a reproducible exporter with revision and hashes. Verify a hosted compact device, a twelve-channel device, unsupported operations, DE/EN and the C50 package.
2. **Python**. Add the loopback server, browser launcher and transport adapter around the existing Python DSP session. Preserve Linux USB and Ethernet, emulator support and the last-tab release decision. Bundle the actual shared files in the wheel. Test from outside the source tree, including two tabs, reload, disconnect and a simulated DSP.
3. **Electron**. Load the same local console from the normal window. Map its requests to the existing preload interface. Keep native USB selection, LAN, file actions, checked edits and the Mini simulator. Verify the packaged window and stateful read/write cases.
4. **Java**. Serve the shared UI at the current application URL. Adapt the Java APIs and retain the registry, monitor and managed behavior, device selection and recovery. Verify browser behavior against both management profiles and build the reactor.
5. **Integration**. Import the same final revision into all four distributions and verify the manifests against the canonical assets. Exercise the actual entry points, PEQ curve and phone/desktop layout. Check feature coverage against the original programs before retiring any fallback. Commit locally as DoctorRemoteControl.

**Review focus** — Offline independent packages, multi-device and multiple-tab state, uncertain writes, mute/gain readback, unsupported channels, link plan resumption, Windows and Linux USB, and avoiding a dependence on an installed router or a different checkout.
