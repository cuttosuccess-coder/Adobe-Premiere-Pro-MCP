

# Premiere Pro MCP Server

Control Adobe Premiere Pro from Claude/Codex using the [Model Context Protocol](https://modelcontextprotocol.io). 170+ tools for editing, effects, captions, export, and more.

![Claude Code controlling Premiere Pro via MCP](assets/demo.png)

## How it works

```
LLM ←→ MCP Server (Node.js) ←→ WebSocket ←→ CEP Panel ←→ ExtendScript ←→ Premiere Pro
```


## Requirements

- **Adobe Premiere Pro 2023+** (tested on 2026)
- **Node.js 18+**
- **Claude Desktop/Code** or **Codex**
- **Windows**

## Quick Start

### Automatic Install

Close Premiere Pro, then run:

```bash
git clone -b cts/ai-editing-agent https://github.com/cuttosuccess-coder/Adobe-Premiere-Pro-MCP.git
cd Adobe-Premiere-Pro-MCP
install.bat
```

The installer will:
1. Enable unsigned CEP extensions (debug mode)
2. Link the `cep` folder into Premiere Pro's extensions folder. An existing link is replaced.
3. Install dependencies and build
4. Configure Claude Desktop and Claude Code. An existing `premiere-pro` entry is left as it is, so if it points to another folder, change its path to this folder's `dist/server.js`.

Keep the folder where it is afterwards: Premiere Pro and Claude both run from it.

### Connect

1. Open Premiere Pro
2. Go to **Window > Extensions > MCP Bridge**
3. Start Claude. The panel should show **Connected**
4. Ask Claude to run `cts_bridge_diagnostics`

### Update

Nothing updates by itself. To update:

1. `git pull`
2. `npm install`
3. `npm run build`
4. Close and reopen the MCP Bridge panel
5. Restart Claude, or reconnect `premiere-pro` with `/mcp` in Claude Code

If the panel still shows the old version, restart Premiere Pro.

## The panel

The CTS AI Editing Agent panel shows the connection, the open project, the active sequence with its size, frame rate and tracks, the last action, the last error, a connection log, and the versions. It reads the project every 5 seconds while it is visible and idle, and never changes it.

## Configuration

Copy `config.example.json` to `config.json` and edit:

```json
{
  "port": 8097,
  "elevenlabs": {
    "api_key": "your-elevenlabs-api-key",
    "default_voice_id": "21m00Tcm4TlvDq8ikWAM",
    "default_model": "eleven_multilingual_v2"
  }
}
```

| Setting | Description | Default |
|---------|-------------|---------|
| `port` | WebSocket port for CEP bridge | `8097` |
| `elevenlabs.api_key` | ElevenLabs API key for AI voiceover | `""` |
| `elevenlabs.default_voice_id` | Default voice (Rachel) | `21m00Tcm4TlvDq8ikWAM` |
| `elevenlabs.default_model` | TTS model | `eleven_multilingual_v2` |

### WebSocket

The server listens on `port`, and the panel connects to `ws://localhost:<port>`. To use another port, set it in `config.json` (or the `PPRO_MCP_PORT` environment variable), restart Claude, and type the same number in the panel's **Port** box. The panel remembers it.

- Only a panel on this computer can connect. Other computers and web pages are refused.
- The panel reconnects by itself every few seconds. A lost connection is noticed within about 30 seconds.
- One panel is used at a time. If a second one connects, the first pauses until you press **Reconnect** in it.
- Commands time out after 30 seconds (placing a CTS clip: 2 minutes). Change the 30 seconds with `PPRO_MCP_TIMEOUT_MS`.
- Each Claude window starts its own server, but only one can hold the port. When it closes, another takes over.

### Versions

The panel and server tell each other their versions when they connect.

| Panel and server | Result |
|---|---|
| Same version | No message |
| Same major version, for example 1.1.0 and 1.2.0 | Works, with a warning |
| Different major version or protocol | Marked incompatible in the panel and in diagnostics |
| One of them older than 1.1.0 | Existing tools work. The panel warns about an old server, and diagnostics about an old panel. |

When releasing, change the version in `package.json`, `package-lock.json`, `cep/js/version.js` and `cep/CSXS/manifest.xml`. `npm test` fails if they differ.


## Tools (170+)

### Project (28 tools)
`open_project` `save_project` `close_project` `import_media` `create_bin` `find_project_items` `get_project_info` `get_project_items` `create_proxy` `attach_proxy` `toggle_proxy_mode` `create_sub_clip` `relink_media` `refresh_media` `import_ae_comps` `import_sequences` `flush_cache` `delete_project_items` `consolidate_duplicates` `set_project_settings` `set_project_item_in_out` `clear_project_item_in_out` `rename_project_item` `get_project_item_info` `get_project_item_type_info` `set_override_frame_rate` `set_override_pixel_aspect_ratio` `move_project_item`

### Sequence (23 tools)
`create_sequence` `create_sequence_from_clip` `clone_sequence` `delete_sequence` `set_active_sequence` `get_active_sequence` `get_sequences` `get_sequence_settings` `add_tracks` `remove_track` `rename_track` `get_track_info` `set_track_locked` `set_track_muted` `create_subsequence` `nest_clips` `auto_reframe_sequence` `scene_edit_detection` `set_sequence_in_out` `clear_sequence_in_out` `get_work_area` `set_work_area` `deselect_all`

### Timeline (24 tools)
`add_clip_to_timeline` `overwrite_clip_to_timeline` `remove_clip` `move_clip_to_track` `set_clip_position` `set_clip_in_out` `set_clip_speed` `razor_clip` `razor_all_tracks` `ripple_delete` `enable_disable_clip` `set_timeline_clip_label` `rename_clip` `link_clips` `unlink_clip` `duplicate_clip` `freeze_frame` `slip_clip` `slide_clip` `get_clip_info` `get_clip_speed` `get_selection` `select_clips` `set_scale_to_frame_size`

### Effects (19 tools)
`apply_effect` `remove_effect` `get_clip_effects` `set_effect_enabled` `get_effect_property` `set_effect_property` `get_video_effects_list` `get_audio_effects_list` `apply_transition` `remove_transition` `get_video_transitions_list` `get_audio_transitions_list` `set_default_transition` `add_keyframe` `remove_keyframe` `get_keyframes` `set_keyframe_interpolation` `get_clip_transform` `set_clip_transform`

### Markers (8 tools)
`add_marker` `get_markers` `remove_marker` `clear_all_markers` `update_marker` `add_clip_marker` `get_clip_markers` `add_project_item_marker`

### Audio (10 tools)
`set_clip_volume` `get_clip_volume` `set_track_volume` `set_track_pan` `solo_track` `get_audio_channel_mapping` `set_audio_channel_mapping` `apply_audio_crossfade` `add_audio_keyframe` `set_clip_mute`

### Export (9 tools)
`export_sequence` `export_direct` `export_frame` `export_aaf` `export_omf` `export_edl` `export_final_cut_xml` `export_captions` `get_encoder_presets`

### Graphics & Captions (18 tools)
`add_text_graphic` `add_tiktok_caption` `add_caption_sequence` `style_text_graphic` `get_available_mogrts` `import_mogrt` `add_mogrt_to_timeline` `get_mogrt_properties` `set_mogrt_property` `add_color_matte` `add_black_video` `add_bars_and_tone` `add_caption_track` `get_caption_tracks` `get_captions` `add_caption` `update_caption` `remove_caption`

### CTS AI Editing Agent (8 tools)

- `cts_bridge_diagnostics` — check the server, connection, panel, versions, project, sequence, settings and project items. Read-only.
- `cts_probe_media` — inspect local media metadata with FFprobe.
- `cts_analyze_source_footage` — detect candidate scene boundaries and audio silence intervals with FFmpeg.
- `cts_generate_edit_blueprint` — generate a reviewable first-pass timeline plan from reference analysis, source shot ranges and a creative brief.
- `cts_execute_approved_blueprint` — place the clips in the active Premiere sequence after explicit approval.
- `cts_validate_edit_blueprint` — validate a proposed edit plan without changing Premiere.
- `cts_save_edit_blueprint` — save a validated JSON edit plan locally.
- `cts_analyze_reference_video` — sample frames with FFmpeg and analyse visual editing style with the Anthropic vision API.

How an approved blueprint is placed:

- Files, sequence settings, tracks and free space are all checked first. If anything is wrong, nothing changes.
- Clips go only on empty, unlocked track space. Existing clips are never moved, trimmed or replaced.
- Sound is placed only when a clip has an `audio_track`. Track numbers start at 0, so `0` is V1 or A1.
- Footage already in the project is reused. New footage goes in a `CTS AI Editing Agent` bin.
- Clips start on the exact frame asked for, or the next one if the frame rates differ.
- If a clip fails, the run stops and reports what was placed. The project is never saved or exported.

FFmpeg and FFprobe are needed for the media tools.

CTS Vision configuration (set these in the environment used to launch the MCP server; never commit API keys):

| Environment variable | Purpose |
| --- | --- |
| `ANTHROPIC_API_KEY` | Anthropic API key |
| `CTS_ANTHROPIC_MODEL` | Anthropic model identifier enabled for your API account |
| `FFMPEG_PATH` | Optional full path to `ffmpeg.exe` if it is not on PATH |
| `FFPROBE_PATH` | Optional full path to `ffprobe.exe` if it is not on PATH |

Source-footage analysis returns candidate visual-change boundaries, not guaranteed editorial cuts. Silence detection does not transcribe speech or identify music/SFX. Reference analysis is based on sampled still frames, so exact motion and audio events are not guaranteed. Use footage you have the right to analyse.

### AI (3 tools)
`elevenlabs_list_voices` `elevenlabs_generate_speech` `elevenlabs_generate_captions_voice`

### Playback & Scripting (22 tools)
`play` `stop` `step_forward` `step_backward` `go_to_start` `go_to_end` `go_to_next_edit` `go_to_previous_edit` `go_to_in_point` `go_to_out_point` `set_playhead` `get_playhead` `set_workspace` `open_in_source_monitor` `get_source_monitor_clip` `set_source_in_out` `execute_extendscript` `execute_qe_script` `get_app_version` `undo` `redo` `get_connection_status`

### Metadata (10 tools)
`get_clip_metadata` `set_clip_metadata` `get_file_metadata` `get_xmp_metadata` `set_xmp_metadata` `get_clip_color_space` `set_clip_description` `set_project_item_label` `set_label_defaults` `set_scale_to_frame_size`

## Architecture

```
premiere-pro-mcp/
├── src/                    # MCP server (TypeScript)
│   ├── server.ts           # Entry point
│   ├── bridge.ts           # WebSocket bridge to CEP
│   ├── config.ts           # Config loader
│   ├── version.ts          # Version and compatibility check
│   └── tools/              # 15 tool modules
│       ├── index.ts
│       ├── project.ts      # Project management
│       ├── sequence.ts     # Sequence operations
│       ├── timeline.ts     # Timeline editing
│       ├── effects.ts      # Effects & transitions
│       ├── markers.ts      # Markers
│       ├── audio.ts        # Audio controls
│       ├── export.ts       # Export & render
│       ├── metadata.ts     # Metadata & XMP
│       ├── captions.ts     # Captions & subtitles
│       ├── graphics.ts     # Graphics, MOGRTs, text
│       ├── playback.ts     # Playback & navigation
│       ├── scripting.ts    # Raw ExtendScript & QE
│       ├── cts.ts          # CTS AI Editing Agent and diagnostics
│       ├── ai.ts           # ElevenLabs TTS
│       └── connection.ts   # Connection status
├── cep/                    # CEP extension (runs inside Premiere)
│   ├── CSXS/manifest.xml   # Extension manifest
│   ├── index.html          # Panel UI
│   ├── js/
│   │   ├── CSInterface.js  # Adobe CSInterface v11
│   │   ├── version.js      # Panel version
│   │   └── main.js         # WebSocket client, JSX loader, panel display
│   └── jsx/                # ExtendScript modules
│       ├── premiere.jsx    # Entry point
│       ├── utils.jsx       # Shared helpers
│       ├── project.jsx     # Project functions
│       ├── sequence.jsx    # Sequence functions
│       ├── timeline.jsx    # Timeline functions
│       ├── effects.jsx     # Effects functions
│       ├── markers.jsx     # Marker functions
│       ├── audio.jsx       # Audio functions
│       ├── export.jsx      # Export functions
│       ├── metadata.jsx    # Metadata functions
│       ├── captions.jsx    # Caption functions
│       ├── graphics.jsx    # Graphics functions
│       ├── playback.jsx    # Playback functions
│       └── cts.jsx         # CTS status, checks and clip placement
├── config.json             # Configuration
├── install.bat             # Auto-installer
├── package.json
└── tsconfig.json
```


## License

MIT

## Troubleshooting

Start with `cts_bridge_diagnostics`. It says which step fails.

| Problem | What to do |
|---|---|
| The panel is not in Window > Extensions | Run `install.bat` again and restart Premiere Pro |
| "Waiting for Claude" | Start Claude, and check that the panel and server use the same port |
| "another Claude window is using port 8097" | Close the other Claude window. This one takes over within a few seconds. |
| "Paused" | Another panel took over. Press **Reconnect** to use this one. |
| Version mismatch | Follow [Update](#update). Check that the panel link and Claude's `premiere-pro` entry use the same folder. |
| "... is not in this panel" | The panel is an older copy. Update it, then close and reopen it. |
| Timeout | Close any open dialog in Premiere Pro. The command may still have finished, so check the project before retrying. |
| "Active sequence settings do not match" | The message shows the real size and frame rate. Make the blueprint with those numbers. Phone footage often gives rates such as 29.916. |

## Testing

```bash
npm run typecheck
npm test
```

The tests use a stand-in for Premiere Pro. Check these by hand in a **copy** of a project:

1. Open the panel. It shows Connected, the project, the sequence and matching versions.
2. Run `cts_bridge_diagnostics`. Every check passes.
3. Close and reopen the panel. It reconnects by itself.
4. Switch sequences. The panel follows within about 5 seconds.
5. Run a one-clip blueprint on an empty track. The clip starts on the right frame, and nothing else moves.
6. Run the same blueprint again. It is refused, because the space is taken.
7. Lock the track and run it. It is refused, and nothing is imported.
8. Close the project. Diagnostics report that no project is open.
