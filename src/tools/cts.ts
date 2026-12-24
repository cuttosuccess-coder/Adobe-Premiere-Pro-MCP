import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, writeFile, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join, basename } from "node:path";
import { tmpdir } from "node:os";
import { toolResult } from "../bridge.js";

const execFileAsync = promisify(execFile);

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

export function registerCtsTools(server: McpServer) {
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
        const invalidRanges = clips.filter((clip) => clip.source_out <= clip.source_in);
        return toolResult({
          valid: invalidRanges.length === 0,
          blueprint: { ...result.data, clips },
          warnings: invalidRanges.map((clip) => `Clip ${clip.index}: source_out must be greater than source_in.`),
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

}
