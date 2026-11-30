# DSP408 chat and MCP

The four full consoles share a DSP tool catalogue and an editor that checks changes against the selected device. The optional companion connects one console to OpenAI and to local MCP clients. The standalone MCP mode can also open its own Python DSP connection.

## Start the companion

Use the shared UI checkout on the operator’s computer. A public installation can obtain it over GitHub SSH with `git clone git@github.com:DoctorRemoteControl/dsp408-console-ui.git`. Use a revision matching the host’s `console-ui.json`. The service uses the Python 3.11+ standard library. On Windows use the in-memory pairing option below, or run the Unix instructions in WSL with its token in the Linux filesystem.

From the checkout run

```sh
python3 assistant/service.py
```

Open a connected DSP console and expand **Chat & MCP**. Keep the default companion address for a service on the same computer. Open the private token file named by the service, copy its contents to **Pairing token**, and select **Pair**. One tab at a time can be paired. Leave it open while using chat or MCP. For chat, enter your own OpenAI API key in the password field, choose a Responses model that supports function calling, and send a message. For example, ask “Which output is named Sub?” followed by “Set its low-pass to 90 Hz, Linkwitz-Riley 24 dB/octave.” If channel labels are ambiguous, identify the physical output.

The application sends the conversation and requested DSP tool results to OpenAI during a chat turn. The companion holds chat context in memory, requests `store: false`, and drops the session when disconnected or expired. The API key goes to the paired companion for the request. Entering the key is optional for MCP. An operator launching the companion with `--use-env-key` may supply `OPENAI_API_KEY` privately through the service environment. Keep the key out of chat messages, source files, Git configuration and MCP client arguments.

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

### Use MCP with the browser closed

Install the independent Python host into the same virtual environment, for example with `/absolute/path/to/venv/bin/python -m pip install /absolute/path/to/dsp408-console-tkinter`. Install Node.js 22.12 or later on PATH for the shared JavaScript tool handler. Add one of these argument sequences to the stdio command.

| Arguments | Connection |
| --- | --- |
| `--simulate "4x4MINI V010"` | Built-in Python Mini simulator |
| `--tcp 192.0.2.30 --dsp-port 9761` | A standalone DSP Ethernet connection |
| `--usb /dev/hidrawN` | A supported Linux USB device |

Standalone mode owns the connection until the MCP process exits. Use paired mode to share a connection already owned by a host. The optional `--enable-apply` exposes a fourth tool, `dsp_apply_crossover`, to that MCP client. Enabling it authorizes the client to apply a previously proposed change by its one-use ID. Review proposed values and configure client approval for this write tool as appropriate. The native host and shared handler still verify the live device state. The simulator exposes the operations supported by its Mini profile.

[OpenAI function calling](https://developers.openai.com/api/docs/guides/function-calling) · [MCP stdio transport](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)
