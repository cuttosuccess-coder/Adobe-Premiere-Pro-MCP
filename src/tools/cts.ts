import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, writeFile, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join, basename } from "node:path";
import { tmpdir } from "node:os";
import { bridgeStatus, callPremiere, toolResult, unwrapResult } from "../bridge.js";

const execFileAsync = promisify(execFile);

// Importing a large file can take longer than the usual 30 seconds.
const PLACE_TIMEOUT_MS = 120000;

/** Runs a bridge function and turns any kind of failure into { error }. */
async function askPremiere(functionName: string, args: unknown[] = [], timeoutMs?: number): Promise<any> {
  try {
    const result = unwrapResult(await callPremiere(functionName, args, timeoutMs));
    return result && typeof result === "object" ? result : { error: `Unexpected answer from ${functionName}: ${result}` };
  } catch (error: any) {
    return { error: error?.message ?? String(error) };
  }
}

function framesPerSecond(timebase: unknown): number {
  const ticksPerFrame = Number(timebase);
  return ticksPerFrame > 0 ? 254016000000 / ticksPerFrame : NaN;
}

async function runFfprobe(filePath: string): Promise<any> {
  const executable = process.env.FFPROBE_PATH || "ffprobe";
  const { stdout } = await execFileAsync(executable, [
    "-v", "error",
    "-show_format",
    "-show_streams",
    "-of", "json",
    filePath,
  ], { windowsHide: true, maxBuffer: 20 * 1024 * 1024 });
  return JSON.parse(stdout);
}

const clipSchema = z.object({
  source: z.string().min(1),
  timeline_start: z.number().min(0),
  source_in: z.number().min(0).default(0),
  source_out: z.number().positive(),
  video_track: z.number().int().min(0).default(0),
  audio_track: z.number().int().min(0).optional(),
  notes: z.string().optional(),
}).refine((clip) => clip.source_out > clip.source_in, {
  message: "source_out must be greater than source_in",
  path: ["source_out"],
});

const blueprintSchema = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
  sequence: z.object({
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    fps: z.number().positive(),
  }),
  clips: z.array(clipSchema).min(1),
});

/** Clips in one blueprint that would land on top of each other. */
function findOverlaps(clips: z.infer<typeof clipSchema>[], fps: number): string[] {
  const overlaps: string[] = [];
  const end = (clip: z.infer<typeof clipSchema>) => clip.timeline_start + clip.source_out - clip.source_in;
  clips.forEach((a, i) => clips.slice(i + 1).forEach((b, offset) => {
    const shared = Math.min(end(a), end(b)) - Math.max(a.timeline_start, b.timeline_start);
    const sameTrack = a.video_track === b.video_track || (a.audio_track !== undefined && a.audio_track === b.audio_track);
    if (sameTrack && shared > 0.5 / fps) overlaps.push(`Clips ${i + 1} and ${i + offset + 2} overlap on the same track.`);
  }));
  return overlaps;
}

export function registerCtsTools(server: McpServer) {
  server.registerTool(
    "cts_bridge_diagnostics",
    {
      description: "Check the whole path from Claude to Premiere Pro: server, WebSocket, panel, versions, open project, active sequence, sequence settings and project items. Read-only. Use it first when a Premiere Pro tool fails.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => {
      const bridge = bridgeStatus();
      const checks: Array<{ check: string; status: "pass" | "fail" | "warning" | "skipped"; detail: string }> = [];
      const add = (check: string, status: "pass" | "fail" | "warning" | "skipped", detail: string) => checks.push({ check, status, detail });

      add("WebSocket connection", bridge.connected ? "pass" : "fail", bridge.connected
        ? `Connected on port ${bridge.port} for ${bridge.connected_seconds} s`
        : bridge.port_state === "in_use"
          ? `Another Claude window is using port ${bridge.port}. Close it, and this one takes over by itself.`
          : `Nothing is connected on port ${bridge.port}. In Premiere Pro open Window > Extensions > MCP Bridge, and check that the panel shows the same port.`);

      const names = ["CEP panel running", "Versions match", "Project open", "Active sequence", "Sequence settings", "Project items"];
      if (!bridge.connected) {
        names.forEach((name) => add(name, "skipped", "Needs the connection"));
      } else {
        const [project, sequence, settings, items, ctsReady] = await Promise.all([
          askPremiere("getProjectInfo"),
          askPremiere("getActiveSequence"),
          askPremiere("getSequenceSettings"),
          askPremiere("getProjectItems", ["", false]),
          askPremiere("executeScript", ['JSON.stringify({ loaded: typeof ctsPlaceClip === "function" })']),
        ]);
        const compatibility = bridge.compatibility!;
        add("CEP panel running", ctsReady.error ? "fail" : ctsReady.loaded ? "pass" : "warning",
          ctsReady.error ?? (ctsReady.loaded ? "The panel answers and the CTS functions are loaded" : "The panel answers, but it is an older copy without the CTS functions. Update it, then close and reopen it."));
        add("Versions match", compatibility.status === "match" ? "pass" : compatibility.status === "incompatible" ? "fail" : "warning", compatibility.message);
        add("Project open", project.error ? "fail" : "pass", project.error ?? project.name);
        add("Active sequence", sequence.error ? "fail" : "pass", sequence.error
          ?? `${sequence.name}: ${sequence.videoTracks?.length} video and ${sequence.audioTracks?.length} audio tracks`);
        const fps = framesPerSecond(settings.timebase);
        const settingsOk = !settings.error && settings.frameSizeHorizontal > 0 && settings.frameSizeVertical > 0 && Number.isFinite(fps);
        add("Sequence settings", settingsOk ? "pass" : "fail", settingsOk
          ? `${settings.frameSizeHorizontal}x${settings.frameSizeVertical}, ${Number(fps.toFixed(3))} fps`
          : settings.error ?? "Size or frame rate is missing");
        add("Project items", Array.isArray(items) ? "pass" : "fail", Array.isArray(items) ? `${items.length} items at the top level` : items.error ?? "Unexpected answer");
      }

      const failed = checks.filter((c) => c.status === "fail").length;
      const warnings = checks.filter((c) => c.status === "warning").length;
      return toolResult({
        healthy: failed === 0 && warnings === 0,
        summary: failed ? `${failed} check(s) failed` : warnings ? `Working, with ${warnings} warning(s)` : "Everything works",
        checks,
        server_version: bridge.server_version,
        panel_version: bridge.panel_version,
      });
    }
  );

  server.registerTool(
    "cts_probe_media",
    {
      description: "Inspect a local video or audio file using FFprobe. Returns duration, codecs, dimensions, frame rate, audio properties and container metadata for CTS footage analysis. Requires FFmpeg/FFprobe installed and available on PATH, or FFPROBE_PATH set.",
      inputSchema: {
        file_path: z.string().min(1).describe("Absolute path to a local media file"),
      },
    },
    async ({ file_path }) => {
      try {
        const data = await runFfprobe(file_path);
        const streams = (data.streams ?? []).map((s: any) => ({
          index: s.index,
          type: s.codec_type,
          codec: s.codec_name,
          width: s.width,
          height: s.height,
          frame_rate: s.avg_frame_rate,
          duration_seconds: s.duration ? Number(s.duration) : undefined,
          sample_rate: s.sample_rate,
          channels: s.channels,
          channel_layout: s.channel_layout,
          pixel_format: s.pix_fmt,
        }));
        return toolResult({
          file: basename(file_path),
          path: file_path,
          duration_seconds: data.format?.duration ? Number(data.format.duration) : null,
          size_bytes: data.format?.size ? Number(data.format.size) : null,
          container: data.format?.format_name ?? null,
          bit_rate: data.format?.bit_rate ? Number(data.format.bit_rate) : null,
          streams,
        });
      } catch (error: any) {
        return toolResult({
          error: "Unable to inspect media. Confirm the file path and that FFprobe is installed.",
          detail: error?.message ?? String(error),
          hint: "Install FFmpeg and add its bin folder to PATH, or set FFPROBE_PATH to the ffprobe executable.",
        });
      }
    }
  );

  server.registerTool(
    "cts_validate_edit_blueprint",
    {
      description: "Validate a proposed CTS edit blueprint before any Premiere Pro timeline changes. Checks sequence settings, source paths, timing and track indices; this tool does not modify Premiere.",
      inputSchema: {
        blueprint_json: z.string().min(2).describe("JSON string containing name, sequence {width,height,fps}, and clips [{source,timeline_start,source_in,source_out,video_track,audio_track?,notes?}]"),
      },
    },
    async ({ blueprint_json }) => {
      try {
        const parsed = JSON.parse(blueprint_json);
        const result = blueprintSchema.safeParse(parsed);
        if (!result.success) {
          return toolResult({
            valid: false,
            issues: result.error.issues.map((issue) => ({
              path: issue.path.join("."),
              message: issue.message,
            })),
          });
        }
        const clips = result.data.clips.map((clip, index) => ({
          index,
          ...clip,
          duration: clip.source_out - clip.source_in,
          timeline_end: clip.timeline_start + (clip.source_out - clip.source_in),
        }));
        const warnings = findOverlaps(result.data.clips, result.data.sequence.fps);
        return toolResult({
          valid: warnings.length === 0,
          blueprint: { ...result.data, clips },
          warnings,
          note: "Validation only. No Premiere Pro changes have been made.",
        });
      } catch (error: any) {
        return toolResult({ valid: false, error: "Blueprint is not valid JSON.", detail: error?.message ?? String(error) });
      }
    }
  );

  server.registerTool(
    "cts_save_edit_blueprint",
    {
      description: "Save a validated CTS edit blueprint as a JSON file in Documents/Premiere Pro MCP/cts_blueprints. Does not execute timeline edits.",
      inputSchema: {
        filename: z.string().min(1).describe("Blueprint filename, without directory components"),
        blueprint_json: z.string().min(2).describe("JSON string containing the edit blueprint"),
      },
    },
    async ({ filename, blueprint_json }) => {
      try {
        const parsed = JSON.parse(blueprint_json);
        const result = blueprintSchema.safeParse(parsed);
        if (!result.success) {
          return toolResult({
            saved: false,
            issues: result.error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message })),
          });
        }
        const safeFilename = basename(filename).replace(/[^a-zA-Z0-9._-]/g, "_").replace(/\.json$/i, "") + ".json";
        const dir = join(homedir(), "Documents", "Premiere Pro MCP", "cts_blueprints");
        await mkdir(dir, { recursive: true });
        const outputPath = join(dir, safeFilename);
        await writeFile(outputPath, JSON.stringify(result.data, null, 2), "utf8");
        return toolResult({ saved: true, file: outputPath, clips: result.data.clips.length });
      } catch (error: any) {
        return toolResult({ saved: false, error: error?.message ?? String(error) });
      }
    }
  );

  server.registerTool(
    "cts_analyze_reference_video",
    {
      description: "Analyse a locally available reference video for editing language. Extracts evenly spaced frames with FFmpeg and sends those frames to the Anthropic vision API. Reports shot types, composition, transitions/pacing cues, graphics, color and audio observations. This is sampled-frame analysis, not a frame-accurate edit decision list. Requires FFMPEG_PATH (optional), ANTHROPIC_API_KEY and CTS_ANTHROPIC_MODEL environment variables.",
      inputSchema: {
        file_path: z.string().min(1).describe("Absolute path to a local reference video file"),
        sample_interval_seconds: z.number().min(1).max(60).default(4).describe("Approximate seconds between sampled frames"),
        max_frames: z.number().int().min(2).max(16).default(10).describe("Maximum number of frames sent for analysis"),
        creative_context: z.string().max(2000).optional().describe("Optional context such as platform, audience, desired mood or video type"),
      },
    },
    async ({ file_path, sample_interval_seconds, max_frames, creative_context }) => {
      const apiKey = process.env.ANTHROPIC_API_KEY;
      const model = process.env.CTS_ANTHROPIC_MODEL;
      if (!apiKey || !model) {
        return toolResult({
          error: "CTS Vision is not configured.",
          required_environment: ["ANTHROPIC_API_KEY", "CTS_ANTHROPIC_MODEL"],
          note: "Set these environment variables in the environment used to launch the MCP server. No API key should be committed to GitHub.",
        });
      }

      let tempDir: string | undefined;
      try {
        const metadata = await runFfprobe(file_path);
        const duration = Number(metadata.format?.duration ?? 0);
        if (!duration || duration <= 0) {
          return toolResult({ error: "Could not determine the reference video's duration." });
        }

        tempDir = await mkdtemp(join(tmpdir(), "cts-vision-"));
        const executable = process.env.FFMPEG_PATH || "ffmpeg";
        const framePattern = join(tempDir, "frame-%03d.jpg");
        const filter = `fps=1/${sample_interval_seconds},scale=w='min(960,iw)':h=-2`;
        await execFileAsync(executable, [
          "-hide_banner", "-loglevel", "error", "-i", file_path,
          "-vf", filter, "-frames:v", String(max_frames),
          "-q:v", "4", "-y", framePattern,
        ], { windowsHide: true, maxBuffer: 10 * 1024 * 1024 });

        const files = (await readdir(tempDir)).filter((name) => name.endsWith(".jpg")).sort();
        if (files.length < 1) {
          return toolResult({ error: "FFmpeg did not extract any frames from the reference video." });
        }

        const contentBlocks: any[] = [];
        for (let index = 0; index < files.length; index++) {
          const bytes = await readFile(join(tempDir, files[index]));
          contentBlocks.push({
            type: "text",
            text: `Sample frame ${index + 1}, approximately ${Math.min(index * sample_interval_seconds, duration).toFixed(2)} seconds into the video:`,
          });
          contentBlocks.push({
            type: "image",
            source: { type: "base64", media_type: "image/jpeg", data: bytes.toString("base64") },
          });
        }
        contentBlocks.push({
          type: "text",
          text: [
            "Analyse this video as an editing reference. Do not identify people unless necessary; focus on observable production and editing choices.",
            "Return a concise, structured report with: overall style; shot-by-shot observations for the sampled frames; composition and camera language; graphics/text treatment; color and lighting; pacing clues; likely transition patterns (clearly label inferences); audio/music observations only if visible evidence or metadata supports them; and actionable techniques that could be recreated with separately supplied footage.",
            "Do not claim exact cuts, audio events, or motion that cannot be established from the sampled still frames. Distinguish observations from hypotheses.",
            creative_context ? `Creative context: ${creative_context}` : "",
          ].filter(Boolean).join("\n"),
        });

        const response = await fetch("https://api.anthropic.com/v1/messages", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-api-key": apiKey,
            "anthropic-version": "2023-06-01",
          },
          body: JSON.stringify({
            model,
            max_tokens: 3000,
            messages: [{ role: "user", content: contentBlocks }],
          }),
        });
        const responseText = await response.text();
        if (!response.ok) {
          return toolResult({
            error: `Anthropic API request failed: ${response.status}`,
            detail: responseText.slice(0, 3000),
          });
        }
        const payload = JSON.parse(responseText);
        const analysis = (payload.content ?? [])
          .filter((block: any) => block.type === "text")
          .map((block: any) => block.text)
          .join("\n");
        return toolResult({
          file: basename(file_path),
          duration_seconds: duration,
          sampled_frames: files.length,
          sample_interval_seconds,
          model: payload.model ?? model,
          analysis,
          limitation: "Analysis is based on sampled still frames. It cannot reliably establish exact transitions, motion, or audio content.",
        });
      } catch (error: any) {
        return toolResult({
          error: "CTS Vision could not analyse this reference video.",
          detail: error?.message ?? String(error),
          hints: "Check the local file path, FFmpeg installation, API key, model name and network access.",
        });
      } finally {
        if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  );


  server.registerTool(
    "cts_analyze_source_footage",
    {
      description: "Analyse local source footage for editing preparation. Uses FFprobe for media metadata, FFmpeg scene-change detection for candidate shot boundaries, and silence detection for audio gaps. Returns candidate shot ranges and silence intervals; it does not modify media or Premiere timelines. Requires FFmpeg and FFprobe.",
      inputSchema: {
        file_path: z.string().min(1).describe("Absolute path to a local source video"),
        scene_threshold: z.number().min(0.05).max(0.95).default(0.35).describe("FFmpeg scene-change threshold; higher values detect only stronger visual changes"),
        silence_noise_db: z.number().min(-80).max(-10).default(-35).describe("Audio silence threshold in dB"),
        silence_min_seconds: z.number().min(0.1).max(5).default(0.5).describe("Minimum silence duration to report"),
        max_boundaries: z.number().int().min(1).max(200).default(80).describe("Maximum number of scene boundaries returned"),
      },
    },
    async ({ file_path, scene_threshold, silence_noise_db, silence_min_seconds, max_boundaries }) => {
      try {
        const metadata = await runFfprobe(file_path);
        const duration = Number(metadata.format?.duration ?? 0);
        if (!duration || duration <= 0) {
          return toolResult({ error: "Could not determine source footage duration." });
        }
        const streams = metadata.streams ?? [];
        const hasVideo = streams.some((stream: any) => stream.codec_type === "video");
        const hasAudio = streams.some((stream: any) => stream.codec_type === "audio");
        const ffmpeg = process.env.FFMPEG_PATH || "ffmpeg";
        let sceneLog = "";
        let silenceLog = "";

        if (hasVideo) {
          try {
            const result = await execFileAsync(ffmpeg, [
              "-hide_banner", "-loglevel", "info", "-i", file_path,
              "-vf", `select=gt(scene\\,${scene_threshold}),showinfo`,
              "-an", "-f", "null", "-",
            ], { windowsHide: true, maxBuffer: 30 * 1024 * 1024 });
            sceneLog = result.stderr ?? "";
          } catch (error: any) {
            sceneLog = error?.stderr ?? "";
            if (!sceneLog) throw error;
          }
        }

        if (hasAudio) {
          try {
            const result = await execFileAsync(ffmpeg, [
              "-hide_banner", "-nostats", "-i", file_path,
              "-af", `silencedetect=noise=${silence_noise_db}dB:d=${silence_min_seconds}`,
              "-vn", "-f", "null", "-",
            ], { windowsHide: true, maxBuffer: 30 * 1024 * 1024 });
            silenceLog = result.stderr ?? "";
          } catch (error: any) {
            silenceLog = error?.stderr ?? "";
            if (!silenceLog) throw error;
          }
        }

        const boundaryTimes = [...sceneLog.matchAll(/pts_time:([0-9]+(?:\.[0-9]+)?)/g)]
          .map((match) => Number(match[1]))
          .filter((time) => Number.isFinite(time) && time > 0 && time < duration)
          .filter((time, index, all) => index === 0 || time - all[index - 1] > 0.05)
          .slice(0, max_boundaries);

        const silences: Array<{ start: number; end?: number; duration?: number }> = [];
        let openSilence: number | undefined;
        for (const match of silenceLog.matchAll(/silence_start: ([0-9]+(?:\.[0-9]+)?)/g)) {
          openSilence = Number(match[1]);
        }
        const events = [...silenceLog.matchAll(/silence_(start|end): ([0-9]+(?:\.[0-9]+)?)/g)];
        for (const event of events) {
          const time = Number(event[2]);
          if (event[1] === "start") {
            openSilence = time;
          } else if (openSilence !== undefined) {
            silences.push({ start: openSilence, end: time, duration: Math.max(0, time - openSilence) });
            openSilence = undefined;
          }
        }
        if (openSilence !== undefined) {
          silences.push({ start: openSilence });
        }

        const shotBoundaries = [0, ...boundaryTimes, duration];
        const candidateShots = shotBoundaries.slice(0, -1).map((start, index) => ({
          shot_number: index + 1,
          start,
          end: shotBoundaries[index + 1],
          duration: Math.max(0, shotBoundaries[index + 1] - start),
        })).filter((shot) => shot.duration > 0);

        return toolResult({
          file: basename(file_path),
          path: file_path,
          duration_seconds: duration,
          video: {
            detected: hasVideo,
            scene_threshold,
            candidate_boundary_count: boundaryTimes.length,
            candidate_boundaries_seconds: boundaryTimes,
            candidate_shots: candidateShots,
          },
          audio: {
            detected: hasAudio,
            silence_noise_db,
            silence_min_seconds,
            silence_intervals: silences,
          },
          note: "Scene boundaries are FFmpeg visual-change candidates, not guaranteed editorial cuts. Silence detection does not transcribe speech or identify music/SFX.",
          next_step: "Use the candidate ranges to select shots, then run CTS Vision on selected excerpts or a contact sheet for visual descriptions.",
        });
      } catch (error: any) {
        return toolResult({
          error: "CTS could not analyse source footage.",
          detail: error?.message ?? String(error),
          hint: "Confirm the media path and that FFmpeg/FFprobe are installed and available on PATH.",
        });
      }
    }
  );


  server.registerTool(
    "cts_generate_edit_blueprint",
    {
      description: "Generate a draft Premiere Pro edit blueprint from a reference-style analysis, source-footage analysis JSON and creative brief using the Anthropic API. It only creates a plan; it does not modify Premiere. Generated source ranges are checked against detected source shot ranges before returning.",
      inputSchema: {
        reference_analysis: z.string().min(20).max(20000).describe("Text report returned by cts_analyze_reference_video"),
        source_analysis_json: z.string().min(2).max(30000).describe("JSON report returned by cts_analyze_source_footage"),
        creative_brief: z.string().min(10).max(5000).describe("Describe the intended video, audience, platform, duration, mood and priorities"),
        sequence_width: z.number().int().min(1).max(8192).default(1920),
        sequence_height: z.number().int().min(1).max(8192).default(1080),
        sequence_fps: z.number().positive().max(240).default(30),
        max_clips: z.number().int().min(1).max(40).default(20),
      },
    },
    async ({ reference_analysis, source_analysis_json, creative_brief, sequence_width, sequence_height, sequence_fps, max_clips }) => {
      const apiKey = process.env.ANTHROPIC_API_KEY;
      const model = process.env.CTS_ANTHROPIC_MODEL;
      if (!apiKey || !model) {
        return toolResult({ error: "CTS Director is not configured.", required_environment: ["ANTHROPIC_API_KEY", "CTS_ANTHROPIC_MODEL"] });
      }

      try {
        const sourceReport = JSON.parse(source_analysis_json);
        const sourcePath = sourceReport.path;
        const shots = sourceReport.video?.candidate_shots;
        const sourceDuration = Number(sourceReport.duration_seconds);
        if (typeof sourcePath !== "string" || !Array.isArray(shots) || !shots.length || !Number.isFinite(sourceDuration) || sourceDuration <= 0) {
          return toolResult({ error: "Source analysis JSON is missing a valid path, duration or candidate_shots array. Run cts_analyze_source_footage first." });
        }

        const prompt = [
          "You are CTS Director, an assistant editor creating a conservative first-pass edit plan.",
          "Use the reference report only to infer editing style and structure. Use ONLY the supplied source file and candidate shot ranges for clip selection.",
          "Do not invent source paths, source timecodes, footage content, audio events, transitions or effects. If the supplied information is insufficient, return a JSON object with an empty clips array and explain the limitation in description.",
          "Choose source ranges from candidate_shots. Each clip source_in and source_out must be inside one supplied candidate shot and source_out must be greater than source_in.",
          "Create a coherent, chronological timeline with non-overlapping sequential timeline_start values. Avoid using the same source range repeatedly unless the brief explicitly asks for repetition.",
          "Return ONLY valid JSON matching this schema: { name: string, description: string, sequence: { width: number, height: number, fps: number }, clips: [{ source: string, timeline_start: number, source_in: number, source_out: number, video_track: number, audio_track?: number, notes?: string }] }.",
          `Creative brief: ${creative_brief}`,
          `Reference analysis:\n${reference_analysis}`,
          `Source analysis JSON:\n${JSON.stringify(sourceReport)}`,
          `Sequence: ${sequence_width}x${sequence_height} at ${sequence_fps} fps. Maximum clips: ${max_clips}.`,
        ].join("\n\n");

        const response = await fetch("https://api.anthropic.com/v1/messages", {
          method: "POST",
          headers: { "content-type": "application/json", "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
          body: JSON.stringify({ model, max_tokens: 3500, messages: [{ role: "user", content: prompt }] }),
        });
        const responseText = await response.text();
        if (!response.ok) {
          return toolResult({ error: `Anthropic API request failed: ${response.status}`, detail: responseText.slice(0, 3000) });
        }
        const payload = JSON.parse(responseText);
        const raw = (payload.content ?? []).filter((block: any) => block.type === "text").map((block: any) => block.text).join("\n").trim();
        const jsonText = raw.startsWith("```") ? raw.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "") : raw;
        const parsed = JSON.parse(jsonText);
        if (parsed && Array.isArray(parsed.clips) && parsed.clips.length === 0) {
          return toolResult({ generated: false, error: "The available source analysis is insufficient to create a safe edit.", explanation: parsed.description ?? "No clips were selected.", note: "No executable blueprint was created and no Premiere Pro changes have been made." });
        }
        const validated = blueprintSchema.safeParse(parsed);
        if (!validated.success) {
          return toolResult({
            generated: false,
            error: "The model returned a blueprint that did not pass schema validation.",
            issues: validated.error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message })),
            raw_response: raw.slice(0, 5000),
          });
        }

        const allowedRanges = shots.map((shot: any) => ({ start: Number(shot.start), end: Number(shot.end) }));
        const problems: string[] = [];
        for (const [index, clip] of validated.data.clips.entries()) {
          if (clip.source !== sourcePath) problems.push(`Clip ${index + 1} uses an unapproved source path.`);
          if (clip.source_out > sourceDuration) problems.push(`Clip ${index + 1} ends beyond source duration.`);
          const fitsShot = allowedRanges.some((range: any) => clip.source_in >= range.start && clip.source_out <= range.end);
          if (!fitsShot) problems.push(`Clip ${index + 1} does not fit inside a detected candidate shot range.`);
        }
        if (validated.data.clips.length > max_clips) problems.push(`Blueprint exceeds the maximum of ${max_clips} clips.`);
        if (validated.data.sequence.width !== sequence_width || validated.data.sequence.height !== sequence_height || validated.data.sequence.fps !== sequence_fps) {
          problems.push("Blueprint sequence settings do not match the requested settings.");
        }
        if (problems.length) {
          return toolResult({ generated: false, error: "Blueprint failed source-range checks.", problems, draft: validated.data, note: "No Premiere Pro changes have been made." });
        }

        return toolResult({
          generated: true,
          blueprint: validated.data,
          clip_count: validated.data.clips.length,
          note: "Draft only. Review the clip choices and timings, then save with cts_save_edit_blueprint. No Premiere Pro changes have been made.",
        });
      } catch (error: any) {
        return toolResult({ generated: false, error: "CTS Director could not generate a valid blueprint.", detail: error?.message ?? String(error) });
      }
    }
  );


  server.registerTool(
    "cts_execute_approved_blueprint",
    {
      description: "Place the clips of an approved CTS edit blueprint in the active Premiere Pro sequence. Show the user the exact blueprint and set approved=true only after they agree to it. Everything is checked first, and nothing changes if a file is missing, a track is locked or missing, or the space is taken. Clips go only on empty track space, so existing clips are never moved or replaced. Sound is placed only when a clip has audio_track. Does not save or export.",
      inputSchema: {
        blueprint_json: z.string().min(2).describe("Complete JSON edit blueprint previously returned by cts_generate_edit_blueprint or saved by cts_save_edit_blueprint"),
        approved: z.boolean().describe("Explicit user approval to modify the active Premiere Pro project and timeline"),
        sequence_name: z.string().optional().describe("Optional expected active sequence name; if supplied, execution stops if the active sequence name differs"),
      },
      annotations: { destructiveHint: true },
    },
    async ({ blueprint_json, approved, sequence_name }) => {
      if (!approved) {
        return toolResult({ executed: false, error: "Approval required. Set approved=true only after the user has reviewed and approved this exact blueprint." });
      }

      let blueprint: z.infer<typeof blueprintSchema>;
      try {
        const parsed = JSON.parse(blueprint_json);
        const validation = blueprintSchema.safeParse(parsed);
        if (!validation.success) {
          return toolResult({ executed: false, error: "Blueprint validation failed.", issues: validation.error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message })) });
        }
        blueprint = validation.data;
      } catch (error: any) {
        return toolResult({ executed: false, error: "Blueprint is not valid JSON.", detail: error?.message ?? String(error) });
      }

      const overlaps = findOverlaps(blueprint.clips, blueprint.sequence.fps);
      if (overlaps.length) {
        return toolResult({ executed: false, error: "Blueprint clips overlap each other. No clips were added.", problems: overlaps });
      }

      const active = await askPremiere("getActiveSequence");
      if (active.error || typeof active.name !== "string") {
        return toolResult({ executed: false, error: "Could not verify the active Premiere Pro sequence.", detail: active.error ?? active });
      }
      if (sequence_name && active.name !== sequence_name) {
        return toolResult({ executed: false, error: "Active sequence does not match the approved target.", expected: sequence_name, actual: active.name });
      }

      // Premiere's ExtendScript bridge returns frameSizeHorizontal/frameSizeVertical
      // and timebase (ticks per frame), not a nested settings object or an fps field.
      const width = Number(active.frameSizeHorizontal);
      const height = Number(active.frameSizeVertical);
      const fps = framesPerSecond(active.timebase);
      if (!Number.isFinite(width) || !Number.isFinite(height) || !Number.isFinite(fps)) {
        return toolResult({ executed: false, error: "Could not verify active sequence dimensions and frame rate. No clips were added.", active_sequence: active });
      }
      if (width !== blueprint.sequence.width || height !== blueprint.sequence.height || Math.abs(fps - blueprint.sequence.fps) > 0.01) {
        return toolResult({
          executed: false,
          error: "Active sequence settings do not match the approved blueprint. No clips were added.",
          expected: blueprint.sequence,
          actual: { width, height, fps },
        });
      }
      // Both checks only read, so a problem found here leaves the project untouched.
      const sources = [...new Set(blueprint.clips.map((clip) => clip.source))];
      const media = await askPremiere("ctsCheckMedia", [JSON.stringify(sources)]);
      if (media.error || !media.ok) {
        return toolResult({ executed: false, stage: "media", error: media.error ?? "Some media files were not found. No clips were added.", missing: media.missing });
      }
      // Premiere Pro accepts a range past the end of the file and shows nothing there.
      const lengths = await Promise.all(sources.map((source) => runFfprobe(source).then(
        (data) => Number(data.format?.duration) || Infinity,
        () => null,
      )));
      const tooLong = blueprint.clips.flatMap((clip, index) => {
        const length = lengths[sources.indexOf(clip.source)];
        return length !== null && clip.source_out > length + 1 / fps
          ? [`Clip ${index + 1}: source_out ${clip.source_out} is past the end of the file (${length.toFixed(2)} s).`]
          : [];
      });
      if (tooLong.length) {
        return toolResult({ executed: false, stage: "media", error: "Some clips run past the end of their files. No clips were added.", problems: tooLong });
      }
      const unmeasured = sources.filter((_, index) => lengths[index] === null);

      const space = await askPremiere("ctsCheckPlacements", [active.id, JSON.stringify(blueprint.clips)]);
      if (space.error || !space.ok) {
        return toolResult({ executed: false, stage: "timeline_check", error: space.error ?? "Some clips cannot be placed. No clips were added.", problems: space.problems });
      }

      const inserted: Array<Record<string, unknown>> = [];
      for (const clip of blueprint.clips) {
        const result = await askPremiere("ctsPlaceClip", [active.id, JSON.stringify({ ...clip, source_length: lengths[sources.indexOf(clip.source)] ?? undefined })], PLACE_TIMEOUT_MS);
        if (!result.error) {
          inserted.push({ source: clip.source, timeline_start: clip.timeline_start, track: clip.video_track, audio_track: clip.audio_track, result });
        }
        if (result.error || result.audio_error) {
          return toolResult({
            executed: false,
            partial: inserted.length > 0,
            stage: "timeline_insert",
            error: result.error ?? result.audio_error,
            inserted_count: inserted.length,
            inserted,
            remaining_clips: blueprint.clips.length - inserted.length,
            warning: "Stopped here. Review the timeline, and use Undo in Premiere Pro to remove what was placed.",
          });
        }
      }

      return toolResult({
        executed: true,
        inserted_count: inserted.length,
        sequence: active.name,
        inserted,
        warnings: unmeasured.map((source) => `FFprobe could not measure ${source}, so its clips were not checked against its length.`),
        note: "Clips placed. The project was not saved. Review timing, tracks and sound before saving or exporting.",
      });
    }
  );

}
