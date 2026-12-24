/* CTS AI Editing Agent functions.

   Rules for this file:
   - Track numbers are 0-based, like the rest of the bridge.
   - Nothing here saves, exports, deletes or replaces anything.
   - No chained a ? b : c ? d : e. ExtendScript groups it from the left and
     picks the wrong branch. */

var CTS_BIN = "CTS AI Editing Agent";
var CTS_TICKS_PER_SECOND = 254016000000;

function _ctsTracks(tracks) {
  var list = [];
  for (var i = 0; i < tracks.numTracks; i++) {
    list.push({
      index: i,
      name: tracks[i].name,
      clips: tracks[i].clips.numItems,
      locked: tracks[i].isLocked() ? true : false,
      muted: tracks[i].isMuted() ? true : false
    });
  }
  return list;
}

/* Small read-only summary for the panel display. */
function ctsGetStatus() {
  var status = { appVersion: app.version, project: null, sequence: null };
  if (!app.project || !app.project.rootItem) return JSON.stringify(status);
  status.project = { name: app.project.name, items: app.project.rootItem.children.numItems };
  var seq = app.project.activeSequence;
  if (seq) {
    status.sequence = {
      id: seq.sequenceID,
      name: seq.name,
      width: seq.frameSizeHorizontal,
      height: seq.frameSizeVertical,
      fps: CTS_TICKS_PER_SECOND / Number(seq.timebase),
      videoTracks: _ctsTracks(seq.videoTracks),
      audioTracks: _ctsTracks(seq.audioTracks)
    };
  }
  return JSON.stringify(status);
}

/* Finds footage by its exact file, so two files with one name are never mixed up. */
function _ctsFindMedia(path) {
  var hits = app.project.rootItem.findItemsMatchingMediaPath(path, 1);
  for (var i = 0; hits && i < hits.length; i++) {
    if (!hits[i].isSequence()) return hits[i];
  }
  return null;
}

/* Read-only: is each file on disk, and is it in the project already? */
function ctsCheckMedia(pathsJson) {
  var e = _requireProject();
  if (e) return e;
  var paths = JSON.parse(pathsJson), media = [], missing = [];
  for (var i = 0; i < paths.length; i++) {
    var file = new File(paths[i]);
    var item = _ctsFindMedia(file.fsName);
    if (!file.exists) missing.push(paths[i]);
    media.push({
      source: paths[i],
      exists: file.exists,
      nodeId: item ? item.nodeId : null,
      name: item ? item.name : null
    });
  }
  return JSON.stringify({ ok: missing.length === 0, missing: missing, media: media });
}

function _ctsApprovedSequence(sequenceId) {
  var seq = app.project ? app.project.activeSequence : null;
  if (!seq || seq.sequenceID !== sequenceId) return null;
  return seq;
}

/* Where a clip lands, in ticks, on whole frames. */
function _ctsSpan(seq, clip) {
  var tb = Number(seq.timebase);
  var start = Math.round(clip.timeline_start * CTS_TICKS_PER_SECOND / tb) * tb;
  var frames = Math.max(1, Math.round((clip.source_out - clip.source_in) * CTS_TICKS_PER_SECOND / tb));
  return { start: start, end: start + frames * tb, frame: tb };
}

/* Returns why a clip cannot go on a track, or null when it can. */
function _ctsTrackProblem(tracks, index, letter, span) {
  var name = letter + (index + 1);
  if (index >= tracks.numTracks) return name + " does not exist";
  var track = tracks[index];
  if (track.isLocked()) return name + " is locked";
  for (var i = 0; i < track.clips.numItems; i++) {
    var c = track.clips[i];
    if (Number(c.start.ticks) < span.end - span.frame / 2 && Number(c.end.ticks) > span.start + span.frame / 2) {
      return name + " already has \"" + c.name + "\" there";
    }
  }
  return null;
}

function _ctsClipProblem(seq, clip) {
  var span = _ctsSpan(seq, clip);
  var problem = _ctsTrackProblem(seq.videoTracks, clip.video_track, "V", span);
  if (problem) return problem;
  if (typeof clip.audio_track === "number") {
    return _ctsTrackProblem(seq.audioTracks, clip.audio_track, "A", span);
  }
  return null;
}

/* Read-only: reports every clip that could not be placed. */
function ctsCheckPlacements(sequenceId, clipsJson) {
  var e = _requireSequence();
  if (e) return e;
  var seq = _ctsApprovedSequence(sequenceId);
  if (!seq) return _err("The approved sequence is not the active one");
  var clips = JSON.parse(clipsJson), problems = [];
  for (var i = 0; i < clips.length; i++) {
    var problem = _ctsClipProblem(seq, clips[i]);
    if (problem) problems.push("Clip " + (i + 1) + ": " + problem);
  }
  return JSON.stringify({ ok: problems.length === 0, problems: problems });
}

function _ctsBin() {
  var root = app.project.rootItem;
  for (var i = 0; i < root.children.numItems; i++) {
    var item = root.children[i];
    if (item.type === ProjectItemType.BIN && item.name === CTS_BIN) return item;
  }
  return root.createBin(CTS_BIN);
}

/* The part of the source to use, in ticks. Premiere rounds times down, so a cut
   given as 2.000 s would start one frame early, on the previous shot. This picks
   the first sequence frame that is not before the cut, whatever the two frame
   rates are, and stops at the end of the file. */
function _ctsSourceRange(item, clip, span) {
  var fps = 0;
  try { fps = Number(item.getFootageInterpretation().frameRate); } catch (e) {}
  var cut = clip.source_in * CTS_TICKS_PER_SECOND;
  if (fps > 0) cut = Math.round(clip.source_in * fps) * CTS_TICKS_PER_SECOND / fps;
  var first = Math.ceil(cut / span.frame - 0.01);
  var frames = Math.round((span.end - span.start) / span.frame);
  if (clip.source_length > 0) {
    var last = Math.floor(clip.source_length * CTS_TICKS_PER_SECOND / span.frame + 0.01);
    frames = Math.max(1, Math.min(frames, last - first));
  }
  // A quarter frame in, so rounding down cannot reach the frame before.
  var from = first * span.frame + Math.round(span.frame / 4);
  return { from: String(from), to: String(from + frames * span.frame) };
}

/* Puts a video-only or sound-only piece of the item on an empty part of a track. */
function _ctsPut(item, clip, track, span, isVideo) {
  var range = _ctsSourceRange(item, clip, span);
  var label = isVideo ? " (video)" : " (audio)";
  var sub = item.createSubClip(item.name + label, range.from, range.to, 0, isVideo ? 1 : 0, isVideo ? 0 : 1);
  if (!sub) return null;
  sub.moveBin(_ctsBin());
  track.overwriteClip(sub, String(span.start));
  for (var i = 0; i < track.clips.numItems; i++) {
    var placed = track.clips[i];
    if (Math.abs(Number(placed.start.ticks) - span.start) >= span.frame / 2) continue;
    if (Number(placed.end.ticks) > span.end) {
      var end = new Time();
      end.ticks = String(span.end);
      placed.end = end;
    }
    return {
      name: placed.name,
      start: placed.start.seconds,
      end: placed.end.seconds,
      shorter_than_planned: Number(placed.end.ticks) < span.end - span.frame * 1.5
    };
  }
  return null;
}

/* Places one approved clip. Video and sound go in separately, so sound lands
   only on the audio track that was asked for. Existing clips never move. */
function ctsPlaceClip(sequenceId, clipJson) {
  var e = _requireSequence();
  if (e) return e;
  var seq = _ctsApprovedSequence(sequenceId);
  if (!seq) return _err("The approved sequence is not the active one");
  var clip = JSON.parse(clipJson);

  // Checked again here because the timeline may have changed since the first check.
  var problem = _ctsClipProblem(seq, clip);
  if (problem) return _err(problem);

  var file = new File(clip.source);
  if (!file.exists) return _err("Media file not found: " + clip.source);
  var item = _ctsFindMedia(file.fsName), imported = false;
  if (!item) {
    app.project.importFiles([file.fsName], true, _ctsBin(), false);
    item = _ctsFindMedia(file.fsName);
    imported = true;
  }
  if (!item) return _err("Premiere Pro could not import " + clip.source);

  var span = _ctsSpan(seq, clip);
  var result = { imported: imported, nodeId: item.nodeId, video: null, audio: null };
  result.video = _ctsPut(item, clip, seq.videoTracks[clip.video_track], span, true);
  if (!result.video) return _err("The video did not reach the timeline");
  if (typeof clip.audio_track === "number") {
    result.audio = _ctsPut(item, clip, seq.audioTracks[clip.audio_track], span, false);
    if (!result.audio) result.audio_error = "The video was placed, but its sound was not. The file may have no sound.";
  }
  return _ok(result);
}
