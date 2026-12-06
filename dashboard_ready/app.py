"""Run with: python -m streamlit run app.py"""

from base64 import b64encode
from mimetypes import guess_type
from os import getenv
from pathlib import Path, PurePosixPath
from re import IGNORECASE, sub

import streamlit as st


APP_DIR = Path(__file__).resolve().parent
DIST = APP_DIR / "cctv-explorer" / "dist"
TITLE = "Bangkok CCTV Explorer"

FRAME_LOADER = """
let pendingFrame;
let requestCount = 0;
const frameSession = Date.now();
function finishFrame(id, image) {
  if (pendingFrame?.id !== id) return;
  const { resolve, timer } = pendingFrame;
  pendingFrame = undefined;
  clearTimeout(timer);
  resolve(image);
}
window.loadCctvFrame = (path) => {
  if (pendingFrame) finishFrame(pendingFrame.id, null);
  return new Promise((resolve) => {
    const id = `${frameSession}:${++requestCount}`;
    const timer = setTimeout(() => finishFrame(id, null), 15000);
    pendingFrame = { id, resolve, timer };
    try {
      parent.postMessage({ type: 'cctv-frame-request', id, path }, parent.location.origin);
    } catch {
      finishFrame(id, null);
    }
  });
};
window.addEventListener('message', ({ origin, source, data }) => {
  if (source !== parent || origin !== parent.location.origin ||
      data?.type !== 'cctv-frame-response' || data.id !== pendingFrame?.id) return;
  try {
    const image = data.payload
      ? new Blob([Uint8Array.from(atob(data.payload), (byte) => byte.charCodeAt(0))], { type: data.mime })
      : null;
    finishFrame(data.id, image);
  } catch {
    finishFrame(data.id, null);
  }
});
"""

EXPLORER_COMPONENT = """
export default function ({ parentElement, data, setStateValue }) {
  let frame = parentElement.querySelector('iframe');
  if (!frame) {
    frame = document.createElement('iframe');
    frame.title = 'Bangkok CCTV Explorer';
    frame.style.cssText = 'display:block;width:100%;height:100dvh;border:0';
  }
  const requestFrame = ({ origin, source, data: message }) => {
    if (origin === window.location.origin && source === frame.contentWindow &&
        message?.type === 'cctv-frame-request') {
      setStateValue('frame_request', { id: message.id, path: message.path });
    }
  };
  window.addEventListener('message', requestFrame);
  if (frame.getAttribute('srcdoc') !== data.html) frame.srcdoc = data.html;
  if (!frame.isConnected) parentElement.appendChild(frame);
  if (data.image) {
    frame.contentWindow.postMessage({ type: 'cctv-frame-response', ...data.image }, window.location.origin);
  }
  return () => window.removeEventListener('message', requestFrame);
}
"""

mount_explorer = st.components.v2.component("cctv_explorer", js=EXPLORER_COMPONENT)

FRAME_NAVIGATION = """
// Keep fragment navigation within the embedded document.
document.querySelectorAll('.brand, .tabs a, .skip').forEach((link) => {
  link.addEventListener('click', (event) => {
    event.preventDefault();
    const fragment = link.getAttribute('href');
    if (link.classList.contains('skip')) {
      const content = document.querySelector(fragment);
      content.tabIndex = -1;
      content.focus();
    } else {
      location.hash = fragment;
    }
  });
});
"""


# Apply Streamlit-only controls and copy to the existing Explorer markup.
PAGE_MARKUP = (
    (
        '<label>Hour<select id="frame-hour"></select></label>',
        '<label class="frame-time"><span>Time <output id="frame-hour-time" for="frame-hour"></output></span>'
        '<input id="frame-hour" type="range" min="0" step="1" aria-label="Frame time, Bangkok time"></label>',
    ),
    ('      <a class="brand" href="#frames"><span><svg><use href="#i-camera"/></svg></span> Bangkok CCTV Explorer</a>\n',
     '      <a class="brand" href="#watch"><span><svg><use href="#i-camera"/></svg></span> Bangkok CCTV Explorer</a>\n'),
    ('      <a href="#frames" aria-current="page"><svg><use href="#i-camera"/></svg>Frame index</a>\n',
     '      <a href="#watch" aria-current="page"><svg><use href="#i-target"/></svg>Accident watch</a>\n      <a href="#frames"><svg><use href="#i-camera"/></svg>Frame index</a>\n'),
    ('      <a href="#watch"><svg><use href="#i-target"/></svg>Accident watch</a>\n    </nav>\n',
     '    </nav>\n'),
    ('    <section id="frames" class="view">\n',
     '    <section id="frames" class="view" hidden>\n'),
    ('      <header class="page-heading"><div><p class="dataset">camera_dimension.csv</p><h1>Camera &amp; road features</h1><p>Compare road layouts and traffic-pattern groups across the camera network.</p></div><div class="heading-stat"><strong id="camera-records">—</strong><span>cameras</span></div></header>\n      <div class="filters view-filters"><label>Search cameras<input id="camera-search" type="search" placeholder="Camera ID or location"></label><label>Traffic cluster<select id="cluster-filter"></select></label></div>\n',
     '      <header class="page-heading"><div><p class="dataset">camera_dimension.csv</p><h1>Camera &amp; road features</h1><p>Compare when traffic peaks, how closely junctions are spaced, and where traffic reports started during the study.</p></div><div class="heading-stat"><strong id="camera-records">—</strong><span>cameras</span></div></header>\n      <div class="filters view-filters"><label>Search cameras<input id="camera-search" type="search" placeholder="Camera ID or location"></label><label>Traffic cluster (group peak time)<select id="cluster-filter"></select></label></div>\n'),
    ('      <section class="card wide-card"><header class="card-head"><div><h2>Camera records</h2><p>Choose a camera ID to open its map pin and frame index.</p></div></header><div class="table-scroll"><table><thead><tr><th>Camera</th><th>Location</th><th>Traffic cluster</th><th>Intersections</th><th>Road length</th><th>Dead-end ratio</th></tr></thead><tbody id="camera-table"></tbody></table></div></section>\n',
     '      <section class="card wide-card"><header class="card-head"><div><h2>Camera records</h2><p>Road features are measured within 250 m of each camera. Choose a camera ID to browse its frames.</p></div></header><div class="table-scroll"><table><thead><tr><th>Camera</th><th>Location</th><th>Cluster &amp; group peak</th><th>Intersection count</th><th>Road length (km)</th><th>Dead-end ratio</th></tr></thead><tbody id="camera-table"></tbody></table></div></section>\n'),
    ('    <section id="watch" class="view" hidden>\n',
     '    <section id="watch" class="view">\n'),
)

FRAME_DAY_PLAYBACK = """
  framePlayButton.addEventListener('click', async () => {
    if (framePlaybackRun) {
      stopFrameTimelapse();
      return;
    }
    if (frameDayCaptures.length < 2) return;

    const run = Symbol();
    framePlaybackRun = run;
    syncFramePlayButton();
    try {
      while (framePlaybackRun === run && nextFrame < frameDayCaptures.length) {
        const { hour, index } = frameDayCaptures[nextFrame++];
        if (state.hour === hour) {
          await chooseCapture(index);
        } else {
          state.hour = hour;
          await updateFrames(index);
        }
        if (framePlaybackRun === run && nextFrame < frameDayCaptures.length) {
          await new Promise(resolve => setTimeout(resolve, frameIntervalMs));
        }
      }
    } finally {
      if (framePlaybackRun === run) stopFrameTimelapse(true);
    }
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) stopFrameTimelapse();
  });
"""

PAGE_SCRIPT = (
    (
        "  choices('frame-hour', hourOptions, state.hour);",
        "  const frameSlider = byId('frame-hour');\n"
        "  frameSlider.max = Math.max(0, availableHours.length - 1);\n"
        "  frameSlider.disabled = availableHours.length < 2;",
    ),
    (
        "    byId('frame-hour').value = state.hour;",
        "    frameSlider.value = Math.max(0, availableHours.indexOf(state.hour));\n"
        "    const frameTime = timeLabel(state.hour);\n"
        "    setText('frame-hour-time', frameTime);\n"
        "    frameSlider.setAttribute('aria-valuetext', frameTime);",
    ),
    (
        "  byId('frame-hour').addEventListener('change', (event) => setHour(event.target.value, updateFrames));",
        """  frameSlider.addEventListener('input', () => {
    setHour(availableHours[Number(frameSlider.value)], updateFrames);
  });
  frameSlider.addEventListener('wheel', (event) => {
    if (document.activeElement !== frameSlider || frameSlider.disabled || !event.deltaY) return;
    const next = Number(frameSlider.value) + Math.sign(event.deltaY);
    if (next < 0 || next >= availableHours.length) return;
    event.preventDefault();
    setHour(availableHours[next], updateFrames);
  }, { passive: false });""",
    ),
    (
        "  let framePlaybackRun = null;",
        "  let framePlaybackRun = null;\n  let frameDayCaptures = [];\n  let nextFrame = 0;",
    ),
    (
        "framePlayButton.disabled = frameRows.length < 2;",
        "framePlayButton.disabled = frameDayCaptures.length < 2;",
    ),
    (
        "  function stopFrameTimelapse() {\n    framePlaybackRun = null;",
        "  function stopFrameTimelapse(reset = false) {\n    framePlaybackRun = null;\n"
        "    if (reset || nextFrame >= frameDayCaptures.length) nextFrame = 0;",
    ),
    (
        "  async function updateFrames() {\n    stopFrameTimelapse();",
        "  async function updateFrames(captureIndex) {\n"
        "    if (captureIndex === undefined) {\n"
        "      frameDayCaptures = [];\n"
        "      stopFrameTimelapse(true);\n"
        "    }",
    ),
    (
        "    framePrefixes = cameraFrames.prefixes;",
        "    if (captureIndex === undefined) {\n"
        "      frameDayCaptures = availableHours.flatMap(hour =>\n"
        "        (cameraFrames.groups[dayHour(hour)] || []).map((_, index) => ({ hour, index }))\n"
        "      );\n"
        "    }\n"
        "    framePrefixes = cameraFrames.prefixes;",
    ),
    (
        "        stopFrameTimelapse();\n        chooseCapture(index);",
        "        stopFrameTimelapse(true);\n        chooseCapture(index);",
    ),
    (
        "    chooseCapture(Math.max(0, firstUsable));",
        "    return chooseCapture(captureIndex ?? Math.max(0, firstUsable));",
    ),
    ("setText('frame-camera-title', camera.name);",
     "setText('frame-camera-title', camera.location?.trim() || `CCTV ${camera.id}`);"),
    (
        '  const cameraLabel = (camera) => `CCTV ${camera.id} · ${camera.name}`;\n',
        '  const cameraLabel = (camera) => `CCTV ${camera.id} · ${camera.location?.trim() || "—"}`;\n'
        '  const cameraTooltip = (camera) => {\n'
        '    const coordinates = [camera.lat, camera.lon].every(Number.isFinite)\n'
        '      ? ` · ${camera.lat.toFixed(5)}, ${camera.lon.toFixed(5)}` : "";\n'
        '    const context = camera.roadContext;\n'
        '    const roadDetails = context ? ` · District: ${context.district} · ${context.type} ${context.share}%`\n'
        '      + ` · Road cluster ${context.group || "—"} · Watch ${context.score}/100` : "";\n'
        '    return [`CCTV ${camera.id}`, camera.location].filter(Boolean).join(" · ") + coordinates + roadDetails;\n'
        '  };\n',
    ),
    ('pin.title = cameraLabel(camera);', 'pin.title = cameraTooltip(camera);'),
    (
        'const title = `${cameraLabel(cameraById.get(id))} · ${mark.label}`;',
        'const title = `${cameraTooltip(cameraById.get(id))} · ${mark.label}`;',
    ),
    ("cameraChart.title = camera ? cameraLabel(camera) : '';",
     "cameraChart.title = camera ? cameraTooltip(camera) : '';"),
    ("  const mainViews = ['frames', 'traffic', 'cameras', 'events', 'watch'];\n",
     "  const mainViews = ['watch', 'frames', 'traffic', 'cameras', 'events'];\n"),
    ("    view: 'frames', trafficCamera: 'all', cluster: 'all', query: '', capture: 0,\n",
     "    view: mainViews[0], trafficCamera: 'all', cluster: 'all', query: '', capture: 0,\n"),
    ("    return mainViews.includes(id) ? id : 'frames';\n",
     '    return mainViews.includes(id) ? id : mainViews[0];\n'),
    ("      summary = mode === 'study' ? `${shown.length} cameras · 500 m KDE for new reports across the archive`\n        : mode === 'cluster' ? `${shown.length} cameras · Groups based on typical hourly traffic`\n          : `${shown.length} cameras · OpenStreetMap features within ${cameras[0].radius} m`;\n",
     "      summary = mode === 'study' ? `${shown.length} cameras · Estimated report starts per km² for the study period. Nearby reports count more (500 m smoothing).`\n        : mode === 'cluster' ? `${shown.length} cameras · Colors group cameras where traffic rises and falls at similar times. Peak times describe each group.`\n          : `${shown.length} cameras · Junctions with at least three connecting streets within ${cameras[0].radius} m, expressed per km².`;\n"),
    ("        label = value ? `Cluster ${value} · ${camera.peak} peak` : 'No cluster';\n",
     "        label = value ? `Cluster ${value} · group peaks at ${camera.peak}` : 'No cluster';\n"),
    ('        label = `${display(value)} new events/km² · archive`;\n',
     '        label = `${display(value, kdeNumber)} estimated report starts/km² · study period`;\n'),
    ('      ? `${shownProfiles} cameras · PCA shows ${display(totalVariance)}% of the variation in the normalized traffic profiles.`\n      : `${filteredCameras.length} of ${cameras.length} cameras · ${cameras[0].radius} m road-feature radius`);\n',
     '      ? `${shownProfiles} cameras · Each dot is a camera. Nearby dots generally have similar daily traffic patterns. Diamonds mark group centers. The two axes capture ${display(totalVariance)}% of the variation.`\n      : `${filteredCameras.length} of ${cameras.length} cameras · Each dot compares total road length and junction count within ${cameras[0].radius} m. Colors show traffic clusters.`);\n'),
)


def script(source: str) -> str:
    """Embed a trusted project script without exposing an HTML end tag."""
    safe_source = sub(r"</script", r"<\\/script", source, flags=IGNORECASE)
    return f"<script>{safe_source}</script>"


@st.cache_data(show_spinner=False)
def explorer_html(asset_versions: tuple[int, ...]) -> str:
    html = (DIST / "index.html").read_text(encoding="utf-8")
    for original, updated in PAGE_MARKUP:
        html = html.replace(original, updated, 1)
    styles = (DIST / "styles.css").read_text(encoding="utf-8")
    html = html.replace('<link rel="stylesheet" href="styles.css">', f"<style>{styles}</style>")
    html = html.replace('<script src="data/catalog.js" defer></script>', "")
    html = html.replace('<script src="app.js" defer></script>', "")

    catalog = (DIST / "data" / "catalog.js").read_text(encoding="utf-8")
    catalog += """\nfor (const camera of window.CCTV_CATALOG.cameras) {
  const location = String(camera.location || '').trim();
  camera.name = camera.location = /[ก-๙]/u.test(location) ? location : `กล้อง CCTV ${camera.id}`;
}"""
    app = (DIST / "app.js").read_text(encoding="utf-8")
    playback_start = app.index("  framePlayButton.addEventListener('click', async () => {")
    playback_end = app.index("  byId('attach-images').hidden", playback_start)
    app = app[:playback_start] + FRAME_DAY_PLAYBACK + app[playback_end:]
    for original, updated in PAGE_SCRIPT:
        app = app.replace(original, updated, 1)
    app = app.replace("openCamera(camera.id)), camera.name,",
        "openCamera(camera.id)), [camera.name, camera.roadContext?.district, "
        "camera.roadContext?.type].filter(Boolean).join(' · '),")
    bundles = sorted((DIST / "data").glob("*/*.js"))
    data = "window.CCTV_CONTENT = Object.create(null);\n" + "\n".join(
        bundle.read_text(encoding="utf-8") for bundle in bundles
    )
    app = app.replace(
        "const content = window.CCTV_CONTENT = Object.create(null);",
        "const content = window.CCTV_CONTENT;",
    )
    map_image = b64encode((DIST / "bangkok-roads.webp").read_bytes()).decode("ascii")
    app = app.replace("'bangkok-roads.webp'", f"'data:image/webp;base64,{map_image}'")
    app = app.replace(
        "playbackSlider.setAttribute('aria-valuetext', label);",
        "playbackSlider.setAttribute('aria-valuetext', label);\n    playbackSlider.title = label;",
    )
    app = app.replace(
        "button.dataset.hour = hour;",
        "button.title = button.getAttribute('aria-label');\n      button.dataset.hour = hour;",
    )
    scripts = "".join(script(source) for source in (catalog, data, FRAME_LOADER, app, FRAME_NAVIGATION))
    return html.replace("</body>", scripts + "</body>", 1)


def image_roots() -> tuple[Path, ...]:
    """Use the configured folder, or look beside the dashboard and its parent."""
    configured = getenv("CCTV_IMAGE_ROOT")
    if configured:
        return (Path(configured).expanduser(),)
    return (
        APP_DIR.parent / "cctv_images",
        APP_DIR / "cctv_images",
        APP_DIR.parent / "raw_images" / "cctv_images",
        APP_DIR / "raw_images" / "cctv_images",
    )


def read_frame(indexed_path: str) -> dict[str, str] | None:
    """Open an indexed image from the corresponding local camera folder."""
    parts = PurePosixPath(indexed_path.replace("\\", "/")).parts
    if parts[:1] == ("raw_images",):
        parts = parts[1:]
    if len(parts) != 3 or parts[0] != "cctv_images" or not parts[1].isdigit() or ":" in parts[2]:
        return None

    camera, filename = parts[1:]
    mime = guess_type(filename)[0]
    if mime not in {"image/jpeg", "image/png", "image/webp"}:
        return None
    for candidate in image_roots():
        try:
            root = candidate.resolve()
            image = (root / camera / filename).resolve(strict=True)
            if not image.is_relative_to(root / camera) or not image.is_file():
                continue
            return {"mime": mime, "payload": b64encode(image.read_bytes()).decode("ascii")}
        except (OSError, RuntimeError, ValueError):
            continue
    return None

def main() -> None:
    st.set_page_config(page_title=TITLE, layout="wide", initial_sidebar_state="collapsed")
    try:
        assets = [DIST / name for name in ("index.html", "styles.css", "app.js", "bangkok-roads.webp", "data/catalog.js")]
        assets.extend(sorted((DIST / "data").glob("*/*.js")))
        dashboard = explorer_html(tuple(asset.stat().st_mtime_ns for asset in assets))
    except FileNotFoundError as exc:
        st.error(f"Missing CCTV Explorer asset: {exc.filename}")
        return
    st.html("""
        <style>
        [data-testid="stHeader"] { display: none; }
        [data-testid="stMainBlockContainer"] { padding: 0; max-width: none; }
        </style>
    """)
    request = st.session_state.get("explorer", {}).get("frame_request")
    image = st.session_state.get("explorer_image")
    if isinstance(request, dict) and isinstance(request.get("id"), str) and isinstance(request.get("path"), str):
        if image is None or image["id"] != request["id"]:
            frame = read_frame(request["path"])
            image = {"id": request["id"], **(frame or {})}
            st.session_state.explorer_image = image
    mount_explorer(
        key="explorer",
        data={"html": dashboard, "image": image},
        on_frame_request_change=lambda: None,
    )


if __name__ == "__main__":
    main()
