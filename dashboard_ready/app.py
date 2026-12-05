"""Run with: python -m streamlit run app.py"""

from base64 import b64encode
from pathlib import Path
from re import IGNORECASE, sub

import streamlit as st


DIST = Path(__file__).resolve().parent / "cctv-explorer" / "dist"
TITLE = "Bangkok CCTV Explorer"

FRAME_TIME_CONTROL = """
  const frameSlider = byId('frame-time-slider');
  frameSlider.max = availableHours.length - 1;
  frameSlider.disabled = availableHours.length < 2;
  frameSlider.addEventListener('input', () => {
    setHour(availableHours[Number(frameSlider.value)], updateFrames);
  });

  function syncFrameTime() {
    const label = timeLabel(state.hour);
    frameSlider.value = availableHours.indexOf(state.hour);
    frameSlider.title = label;
    frameSlider.setAttribute('aria-valuetext', label);
    byId('frame-time-value').value = label;
  }
"""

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


def script(source: str) -> str:
    """Embed a trusted project script without exposing an HTML end tag."""
    safe_source = sub(r"</script", r"<\\/script", source, flags=IGNORECASE)
    return f"<script>{safe_source}</script>"


@st.cache_data(show_spinner=False)
def explorer_html() -> str:
    html = (DIST / "index.html").read_text(encoding="utf-8")
    styles = (DIST / "styles.css").read_text(encoding="utf-8")
    styles += """
    .filters .frame-time input {
      width: 100%;
      min-width: 0;
      height: 36px;
      margin: 0;
      accent-color: var(--primary);
      cursor: pointer;
    }
    """
    html = html.replace('<link rel="stylesheet" href="styles.css">', f"<style>{styles}</style>")
    html = html.replace('<script src="data/catalog.js" defer></script>', "")
    html = html.replace('<script src="app.js" defer></script>', "")
    html = html.replace(
        '<label>Hour<select id="frame-hour"></select></label>',
        '<label class="frame-time"><span>Time · '
        '<output id="frame-time-value" for="frame-time-slider"></output></span>'
        '<input id="frame-time-slider" type="range" min="0" aria-label="Time"></label>',
    )
    html = html.replace('for="hour-scrubber">Timelapse', 'for="hour-scrubber">Time slider')

    catalog = (DIST / "data" / "catalog.js").read_text(encoding="utf-8")
    app = (DIST / "app.js").read_text(encoding="utf-8")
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
    app = app.replace("  choices('frame-hour', hourOptions, state.hour);", FRAME_TIME_CONTROL)
    app = app.replace("byId('frame-hour').value = state.hour;", "syncFrameTime();")
    app = app.replace(
        "  byId('frame-hour').addEventListener('change', (event) => setHour(event.target.value, updateFrames));",
        "",
    )
    app = app.replace(
        "playbackSlider.setAttribute('aria-valuetext', label);",
        "playbackSlider.setAttribute('aria-valuetext', label);\n    playbackSlider.title = label;",
    )
    app = app.replace(
        "button.dataset.hour = hour;",
        "button.title = button.getAttribute('aria-label');\n      button.dataset.hour = hour;",
    )
    scripts = "".join(script(source) for source in (catalog, data, app, FRAME_NAVIGATION))
    return html.replace("</body>", scripts + "</body>", 1)


def main() -> None:
    st.set_page_config(page_title=TITLE, layout="wide", initial_sidebar_state="collapsed")
    try:
        dashboard = explorer_html()
    except FileNotFoundError as exc:
        st.error(f"Missing CCTV Explorer asset: {exc.filename}")
        return
    st.html("""
        <style>
        [data-testid="stHeader"] { display: none; }
        [data-testid="stMainBlockContainer"] { padding: 0; max-width: none; }
        [data-testid="stIFrame"] { display: block; height: 100dvh !important; }
        </style>
    """)
    st.iframe(dashboard, height=800, alt=TITLE)


if __name__ == "__main__":
    main()
