# DSP408 chat and MCP

## Chat with the connected DSP

Open **Assistant**, enter your personal **OpenAI API key** and select **Start chat**. The console keeps the direct key in memory for this device session. Use the Electron app, a loopback console on your computer, or an HTTPS console on your phone. **Assistant settings** lets you change the model, replace the key or remove it.

Try “Which outputs does this DSP have?” Then ask “Show me a low-pass at 90 Hz on Out1, Linkwitz-Riley 24 dB/octave.” Check the channel, compare the curves, and select **Apply** or **Discard**. Switching console tabs keeps the conversation and the pending change. **Apply** checks the current device state before writing.

Sending a chat message contacts OpenAI’s Responses API and can incur API usage charges. The console sends your message and the DSP data requested by that turn, requests `store: false`, and sends your key in the authorization header. Keep keys out of chat messages and source files.

## Optional companion for MCP and saved credentials

The companion shares the connected console with external MCP clients. It also supports chat using credentials saved in its OS credential store or explicitly configured by its operator. The standalone MCP mode can open a separate Python DSP connection.

Use the shared UI checkout on the operator’s computer. A public installation can obtain it over GitHub SSH with `git clone git@github.com:DoctorRemoteControl/dsp408-console-ui.git`. Use a revision matching the host’s `console-ui.json`. The service uses the Python 3.11+ standard library. On Windows use the in-memory pairing option below, or run the Unix instructions in WSL with its token in the Linux filesystem.

From the checkout run

```sh
python3 assistant/service.py
```

Open **Assistant → Assistant settings → External MCP connection** in the connected console. Keep the default companion address for a service on the same computer. Copy the token from the private file named by the service into **Pairing token** and select **Pair**. Leave the paired console open while using chat or MCP. One browser tab can be paired at a time.

For chat through the companion, configure the key in **Assistant settings** after pairing. A key entered for the paired companion can be kept in memory until disconnect or expiry. A direct session key already in use stays in the console when you pair. Remove that direct key to switch to companion credentials. A companion started with `--use-env-key` can use `OPENAI_API_KEY` from its process environment. The settings show which key is active. MCP clients only need the pairing.

To keep a key across sessions, install the optional credential-store dependencies in the companion’s Python environment with `python -m pip install -r assistant/requirements-keyring.txt`. Start the companion from that environment. Select **Remember on the computer running the companion** before saving the key. This uses the OS credential store of the account running the companion, including when the console is on a phone. If a secure store is unavailable, use a session key. After unlocking the OS store on the companion computer, select **Refresh key status**. You can replace or remove a session or saved key in settings. Change an environment-provided key where the companion is launched.

The pairing file defaults to `~/.config/dsp408-assistant/token` (or your XDG configuration directory). The service creates it outside Git with owner-only permissions. It prints the filename. Treat the token as access to the connected console.

### Native Windows pairing

In PowerShell, generate a private pairing token in memory, copy it to the clipboard and start the companion. Paste it into the **Pairing token** field of the Electron console.

```powershell
$pairingBytes = [byte[]]::new(32)
$generator = [System.Security.Cryptography.RandomNumberGenerator]::Create()
$generator.GetBytes($pairingBytes)
$generator.Dispose()
$env:DSP408_PAIRING_TOKEN = [Convert]::ToBase64String($pairingBytes).TrimEnd('=').Replace('+','-').Replace('/','_')
Set-Clipboard -Value $env:DSP408_PAIRING_TOKEN
Start-Process -FilePath py -ArgumentList "-3", "assistant/service.py", "--token-env"
```

A local stdio client using this option must inherit the same environment variable. Start the client from that environment and include `--token-env` in the server arguments. The secret value belongs in the process environment, outside the MCP configuration. On Windows use the virtual environment's `Scripts/python.exe` as the stdio executable.

### Where the browser and companion run

- **Python desktop** uses a loopback browser origin with a dynamically assigned port.
- **Electron desktop** permits the local companion at `http://127.0.0.1:17840`.
- **Java/Karaf** permits the same loopback companion. For a separate HTTPS companion, set `assistantOrigin` in the `de.drremote.dsp408.web` configuration to its exact HTTPS origin.
- **OpenWrt/C50** uses the existing HTTPS editing console. On a phone, `127.0.0.1` refers to the phone. Run the companion on a computer with Internet access and use its HTTPS address. The router continues to communicate with the DSP locally.

For a browser served from another machine, configure the exact console origin on the companion using `--origin`. A companion listening on a LAN address also requires a TLS certificate and key. For example, replacing the documentation addresses and filenames with your own, run

```sh
python3 assistant/service.py --bind 192.0.2.10 --port 17840 \
  --tls-cert /private/path/companion.crt --tls-key /private/path/companion.key \
  --origin https://192.0.2.20:8443
```

Enter `https://192.0.2.10:17840` in the console. The browser must trust the certificate and it must cover that IP. Browsers may ask for permission to connect to the local network. The pairing token, TLS key and OpenAI key belong outside every checkout.

## Connect an MCP client

Install the official Python MCP SDK in a private virtual environment. From the UI checkout run

```sh
python3 -m venv ~/.local/share/dsp408-assistant/venv
~/.local/share/dsp408-assistant/venv/bin/python -m pip install -r assistant/requirements-mcp.txt
```

In a stdio MCP client's configuration set the executable to the virtual environment’s Python and its argument to the absolute path of `assistant/mcp_stdio.py`. For example, a Codex TOML entry can use

```toml
[mcp_servers.dsp408]
command = "/absolute/path/to/venv/bin/python"
args = ["/absolute/path/to/dsp408-console-ui/assistant/mcp_stdio.py"]
```

Start and pair the companion as described above. The MCP process reads the same private token file. An optional `--token-file` chooses a different private file and `--companion` selects a different companion origin. MCP operations in this mode stay between the client, companion and console. OpenAI is contacted only when using the built-in chat.

| Tool | Result |
| --- | --- |
| `dsp_status` | Firmware and channel IDs with device names |
| `dsp_read_crossovers` | The available stored high-pass/low-pass settings, link state and signal path |
| `dsp_propose_crossover` | A proposal for one channel and pass, with previous and requested values |

The review shows the current and proposed curves, including the other pass on the selected channel. **Apply** in the console sends a reviewed proposal using the current device’s write path. The console checks capabilities, link state and the snapshot again, then reports the DSP readback. Device frequency steps can affect the returned value. **Discard** closes the proposal. The enabled controls depend on firmware, connection and access rights.

### Work with virtual faders

In the built-in chat or from a paired MCP client, ask for a fader and its bindings. For example, ask for a master fader that lowers gain on Out1 through Out4 and lowers their limiter thresholds by half as much. The console validates the proposed JSON v1 profile and shows the previous and proposed bindings. **Apply** saves the profile to the same editor under **Overview → Faders**. Review and saving leave the DSP settings untouched. [Fader profiles and a reusable example](fader-mappings.md)

To move controls from chat or MCP, use the Assistant's live fader control button. It reads the current DSP settings as the baseline. You can then ask to set the master to −4 dB or turn on a switch. The console sends the mapped values using the selected DSP's supported write operations and reports verified, uncertain or unsent changes for each target. The permission is held by the console for the current profile and DSP. Changing either, detaching or disconnecting, or closing the console ends the permission. You can also revoke the permission in the Assistant.

| Tool | Result |
| --- | --- |
| `dsp_read_fader_profile` | Current JSON profile, revision, virtual control values and ID of the active live permission |
| `dsp_propose_fader_profile` | Validates `profile_json` and prepares a local review |
| `dsp_set_fader` | Sets one `control_id` to a number or Boolean for the current `profile_revision` and `grant_id`, then returns target readbacks |

### Use MCP with the browser closed

Install the independent Python host into the same virtual environment, for example with `/absolute/path/to/venv/bin/python -m pip install /absolute/path/to/dsp408-console-tkinter`. Install Node.js 22.12 or later on PATH for the shared JavaScript tool handler. Add one of these argument sequences to the stdio command.

| Arguments | Connection |
| --- | --- |
| `--simulate "4x4MINI V010"` | Built-in Python Mini simulator |
| `--tcp 192.0.2.30 --dsp-port 9761` | A standalone DSP Ethernet connection |
| `--usb /dev/hidrawN` | A supported Linux USB device |

Standalone mode owns the connection until the MCP process exits. Use paired mode to share a connection already owned by a host. The optional `--enable-apply` exposes a fourth tool, `dsp_apply_crossover`, to that MCP client. Enabling it authorizes the client to apply a previously proposed change by its one-use ID. Review proposed values and configure client approval for this write tool as appropriate. The native host and shared handler still verify the live device state. The simulator exposes the operations supported by its Mini profile.

[OpenAI function calling](https://developers.openai.com/api/docs/guides/function-calling) · [MCP stdio transport](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)
