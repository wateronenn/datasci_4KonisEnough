'use strict';

const byId = (id) => document.getElementById(id);
if (window.CCTV_CATALOG) startExplorer(window.CCTV_CATALOG);
else byId('data-error').hidden = false;

function startExplorer({ cameras, days: availableDays, hours: availableHours, trafficCount, eventCount, frameCount, frameCoverage, mapBounds, clusterProjection }) {
  const whole = new Intl.NumberFormat('en-GB', { maximumFractionDigits: 0 });
  const compact = new Intl.NumberFormat('en-GB', { maximumFractionDigits: 2 });
  const kdeNumber = new Intl.NumberFormat('en-GB', { maximumFractionDigits: 3 });
  const dayLabel = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Bangkok' });
  const smallDate = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', timeZone: 'Asia/Bangkok' });
  const cameraById = new Map(cameras.map((camera) => [camera.id, camera]));
  const cameraIndex = new Map(cameras.map((camera, index) => [camera.id, index]));
  const content = window.CCTV_CONTENT = Object.create(null);
  const pendingData = new Map();
  const mainViews = ['frames', 'traffic', 'cameras', 'events', 'watch'];
  const WHOLE_DAY = 'whole-day';
  const firstDay = availableDays.includes('2026-08-28') ? '2026-08-28' : availableDays[0];
  const firstHour = availableHours.includes('17') ? '17' : availableHours[0];
  const groups = new Map([['all', 'All days'], ['weekday', 'Weekday'], ['weekend', 'Weekend']]);
  const weekendDays = new Set(availableDays.filter((day) => [0, 6].includes(new Date(`${day}T00:00:00Z`).getUTCDay())));
  const state = {
    camera: cameraById.has('11') ? '11' : cameras[0].id,
    day: firstDay, hour: firstHour, hourlyPeriod: firstDay, hourlyHour: firstHour,
    view: 'frames', trafficCamera: 'all', cluster: 'all', query: '', capture: 0,
    roadMetric: 'cluster', eventMetric: 'kde', cameraChartMode: 'pca', watchBand: 'all',
  };
  const local = location.protocol === 'file:';
  const frameQuality = { ok: 'Usable', possibly_dark: 'Possibly dark', possibly_blurry: 'Possibly blurry' };
  const setText = (id, value) => { byId(id).textContent = value; };
  const display = (value, format = compact) => value == null ? '—' : format.format(value);
  const displayDay = (day, format = dayLabel) => format.format(new Date(`${day}T00:00:00+07:00`));
  const timeLabel = (hour) => `${hour}:00`;
  const dayHour = (hour = state.hour) => `${state.day}T${hour}`;
  const cameraLabel = (camera) => `CCTV ${camera.id} · ${camera.name}`;
  const isHourly = () => state.view === 'traffic' || state.view === 'events';
  const playback = byId('hour-playback');
  const playbackSlider = byId('hour-scrubber');
  const hourlyData = new Map();
  let playbackTimer;
  let hourlyRequest = 0;
  let trafficSnapshot = null;
  let eventSnapshot = null;

  function loadData(key) {
    if (pendingData.has(key)) return pendingData.get(key);
    // Bundles are classic scripts so this also works when index.html is opened from disk.
    const script = document.createElement('script');
    const promise = new Promise((resolve, reject) => {
      script.onload = () => content[key] ? resolve(content[key]) : reject(new Error(`Empty dataset ${key}`));
      script.onerror = () => reject(new Error(`Could not load ${key}`));
      script.src = `data/${key}.js`;
    }).finally(() => {
      pendingData.delete(key);
      script.remove();
    });
    pendingData.set(key, promise);
    document.head.append(script);
    return promise;
  }

  function periodDays(period) {
    if (period === 'all') return availableDays;
    if (period === 'weekday' || period === 'weekend') {
      return availableDays.filter((day) => weekendDays.has(day) === (period === 'weekend'));
    }
    return [period];
  }

  function periodLabel() {
    const period = state.hourlyPeriod;
    return groups.has(period) ? `${groups.get(period)} · ${periodDays(period).length} days` : displayDay(period);
  }

  function hourlySelectionLabel() {
    const hour = state.hourlyHour;
    return hour === WHOLE_DAY
      ? `${periodLabel()} · Whole day (${timeLabel(availableHours[0])}–${timeLabel(availableHours.at(-1))}) Bangkok time`
      : `${periodLabel()} · ${timeLabel(hour)} Bangkok time`;
  }

  function playbackHours() {
    const prepared = hourlyData.get(state.view);
    return prepared?.period === state.hourlyPeriod ? prepared.hours : [];
  }

  function syncPlayback() {
    const active = isHourly() && state.hourlyHour !== WHOLE_DAY;
    const hours = active ? playbackHours() : [];
    playback.hidden = !active;
    playbackSlider.disabled = hours.length < 2;
    byId('hour-play').disabled = hours.length < 2;
    playbackSlider.max = Math.max(0, hours.length - 1);
    playbackSlider.value = Math.max(0, hours.indexOf(state.hourlyHour));
    const label = active ? timeLabel(state.hourlyHour) : '';
    playbackSlider.setAttribute('aria-valuetext', label);
    setText('hour-playback-time', label);
    setText('hour-play', playbackTimer ? 'Pause' : 'Play');
    byId('map-selection').setAttribute('aria-live', playbackTimer ? 'off' : 'polite');
  }

  function stopPlayback() {
    if (playbackTimer) clearInterval(playbackTimer);
    playbackTimer = undefined;
    syncPlayback();
  }

  function selectHourlyHour(hour) {
    if (hour === WHOLE_DAY) stopPlayback();
    state.hourlyHour = hour;
    updateHourlyView(state.view);
  }

  function choices(id, options, selected) {
    const select = byId(id);
    select.replaceChildren(...options.map(([value, label]) => new Option(label, value)));
    select.value = selected;
  }

  function element(tag, text, className) {
    const node = document.createElement(tag);
    if (text != null) node.textContent = text;
    if (className) node.className = className;
    return node;
  }

  function pushRow(tableId, rows) {
    const body = byId(tableId);
    body.replaceChildren(...rows.map(({ cells, highlighted }) => {
      const row = element('tr', null, highlighted ? 'row-highlight' : null);
      for (const value of cells) {
        const cell = row.insertCell();
        if (value instanceof Node) cell.append(value);
        else cell.textContent = value;
      }
      return row;
    }));
  }

  function tableLink(text, action) {
    const link = element('button', text, 'row-link');
    link.type = 'button';
    link.addEventListener('click', action);
    return link;
  }

  function statCards(id, stats) {
    byId(id).replaceChildren(...stats.map(([label, value]) => {
      const card = element('article', null, 'stat');
      card.append(element('strong', value), element('span', label));
      return card;
    }));
  }

  function openCamera(cameraId, hour) {
    state.camera = cameraId;
    if (isHourly()) {
      const days = periodDays(state.hourlyPeriod);
      const preferredDays = days.includes(state.day) ? [state.day, ...days.filter((day) => day !== state.day)] : days;
      const requested = hour ?? state.hourlyHour;
      const hours = requested === WHOLE_DAY ? [state.hour, ...availableHours.filter((value) => value !== state.hour)] : [requested];
      const camera = cameraIndex.get(cameraId);
      const captures = preferredDays.flatMap((day) => hours.map((time) => ({ day, time })));
      const match = captures.find(({ day, time }) => frameCoverage[`${day}T${time}`]?.[camera]);
      state.day = match?.day ?? preferredDays[0] ?? state.day;
      state.hour = match?.time ?? hours[0];
    } else if (hour) state.hour = hour;
    if (state.view === 'frames') updateFrames();
    else location.hash = 'frames';
  }

  function currentView() {
    const id = location.hash.slice(1);
    return mainViews.includes(id) ? id : 'frames';
  }

  function showView(scroll = false) {
    stopFramePlayback(true);
    stopPlayback();
    state.view = currentView();
    for (const id of mainViews) byId(id).hidden = id !== state.view;
    const slot = byId(`${state.view}-map-slot`);
    const mapCard = byId('dataset-map');
    if (mapCard.parentElement !== slot) slot.append(mapCard);
    if (isHourly()) {
      const playbackSlot = byId(`${state.view}-playback-slot`);
      if (playback.parentElement !== playbackSlot) playbackSlot.append(playback);
    }
    syncPlayback();
    syncMapControls();
    for (const link of document.querySelectorAll('.tabs a')) {
      if (link.hash === `#${state.view}`) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    }
    if (scroll) window.scrollTo(0, 0);
    if (state.view === 'frames') updateFrames();
    if (state.view === 'cameras') updateCameras();
    if (state.view === 'watch') updateWatch();
    if (isHourly()) updateHourlyView(state.view);
  }

  const dayOptions = availableDays.map((day) => [day, displayDay(day)]);
  const hourOptions = availableHours.map((hour) => [hour, timeLabel(hour)]);
  const cameraOptions = cameras.map((camera) => [camera.id, cameraLabel(camera)]);
  choices('map-camera', cameraOptions, state.camera);
  choices('frame-date', dayOptions, state.day);
  const frameSlider = byId('frame-hour');
  frameSlider.max = Math.max(0, availableHours.length - 1);
  frameSlider.disabled = availableHours.length < 2;
  for (const prefix of ['traffic', 'event']) {
    choices(`${prefix}-date`, [...groups, ...dayOptions], state.hourlyPeriod);
    choices(`${prefix}-hour`, [[WHOLE_DAY, 'Whole day'], ...hourOptions], state.hourlyHour);
  }
  choices('traffic-camera', [['all', 'All cameras'], ...cameraOptions], state.trafficCamera);
  const clusterOptions = [...new Map(cameras.filter((camera) => camera.cluster).map((camera) => [camera.cluster, camera.peak]))]
    .sort(([a], [b]) => Number(a) - Number(b));
  choices('cluster-filter', [['all', 'All clusters'], ...clusterOptions.map(([id, peak]) => [id, `Cluster ${id} · ${peak} peak`])], 'all');
  setText('archive-range', `${displayDay(availableDays[0], smallDate)} – ${displayDay(availableDays.at(-1))} · UTC+7`);
  setText('archive-frames', whole.format(frameCount));
  setText('traffic-records', whole.format(trafficCount));
  setText('camera-records', whole.format(cameras.length));
  setText('event-records', whole.format(eventCount));
  const mapCanvas = byId('map-layer');
  const map = byId('map');
  const projection = {
    longitude: (Math.min(...cameras.map((c) => c.lon)) + Math.max(...cameras.map((c) => c.lon))) / 2,
    latitude: (Math.min(...cameras.map((c) => c.lat)) + Math.max(...cameras.map((c) => c.lat))) / 2,
  };
  const longitudeScale = Math.cos(projection.latitude * Math.PI / 180);
  const projectPoint = (lon, lat) => [(lon - projection.longitude) * longitudeScale, projection.latitude - lat];
  const locations = new Map(cameras.map((camera) => [camera.id, projectPoint(camera.lon, camera.lat)]));
  const mapExtentX = Math.max(...[...locations.values()].map(([x]) => Math.abs(x)));
  const mapExtentY = Math.max(...[...locations.values()].map(([, y]) => Math.abs(y)));
  const mapView = { zoom: 1, x: 0, y: 0, dirty: true, pending: false, drag: null };
  const heatLayer = document.createElement('canvas');
  const kdeLongitudeScale = Math.cos(cameras.reduce((sum, camera) => sum + camera.lat, 0) / cameras.length * Math.PI / 180);
  const kdeBandwidth = 500;
  const kdeScale = 1000000 / (2 * Math.PI * kdeBandwidth ** 2);
  const kdeStops = [
    [0.02, [36, 119, 232]], [0.15, [57, 201, 224]], [0.33, [103, 240, 179]],
    [0.55, [248, 218, 88]], [0.8, [248, 140, 53]], [1.25, [232, 71, 69]],
  ];
  const cameraDot = '#bedce7';
  const noValue = '#526b81';
  const cool = '#77aaff';
  const green = '#66e5bd';
  const amber = '#ffd168';
  const orange = '#ff936a';
  const markerScales = {
    frames: { thresholds: [1, 3, 5], colors: [noValue, cool, green, amber], labels: ['0', '1–2', '3–4', '5+'], unit: 'Frames per camera' },
    traffic: { thresholds: [5, 10, 15], colors: [cool, green, amber, orange], labels: ['<5', '5–<10', '10–<15', '15+'], unit: 'Mean vehicles per usable frame' },
    intersections: { thresholds: [50, 100, 200], colors: [cool, green, amber, orange], labels: ['<50', '50–<100', '100–<200', '200+'], unit: 'Intersections/km²' },
    study: { thresholds: [0.1, 0.5, 1], colors: [cool, green, amber, orange], labels: ['<0.1', '0.1–<0.5', '0.5–<1', '1+'], unit: 'New events/km² at camera sites' },
    active: { thresholds: [1, 2, 4], colors: ['#7893a8', cool, amber, orange], labels: ['0', '1', '2–3', '4+'], unit: 'Distinct active events per camera' },
  };
  let mapMarks = new Map();
  const emptyHeat = [];
  const watchSamples = new Map();
  let heatLocations = emptyHeat;
  const [roadLeft, roadTop] = projectPoint(mapBounds.west, mapBounds.north);
  const [roadRight, roadBottom] = projectPoint(mapBounds.east, mapBounds.south);
  const roadImage = new Image();
  roadImage.fetchPriority = 'low';
  roadImage.addEventListener('load', () => queueMap(true));
  const mapPins = new Map(cameras.map((camera) => {
    const pin = element('button', null, 'pin');
    pin.type = 'button';
    pin.dataset.camera = camera.id;
    pin.title = cameraLabel(camera);
    pin.setAttribute('aria-label', cameraLabel(camera));
    pin.addEventListener('click', () => selectMapCamera(camera.id));
    return [camera.id, pin];
  }));
  const pinLabel = element('span', '', 'pin-label');
  pinLabel.setAttribute('aria-hidden', 'true');
  byId('map-pins').append(...mapPins.values(), pinLabel);

  function canvasContext(canvas) {
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    const resolution = Math.min(window.devicePixelRatio || 1, 2);
    if (canvas.width !== Math.round(width * resolution)) canvas.width = Math.round(width * resolution);
    if (canvas.height !== Math.round(height * resolution)) canvas.height = Math.round(height * resolution);
    const ctx = canvas.getContext('2d');
    ctx.setTransform(resolution, 0, 0, resolution, 0, 0);
    return { ctx, width, height };
  }

  function mapScale(width, height) {
    return Math.min((width - 58) / (2 * mapExtentX), (height - 60) / (2 * mapExtentY)) * mapView.zoom;
  }

  function drawHeat(ctx, width, height, scale, middleX, middleY) {
    if (!heatLocations.length) return;
    const columns = Math.ceil(Math.min(360, width / 2));
    const rows = Math.ceil(height * columns / width);
    const gridScale = columns / width;
    const sigma = kdeBandwidth * scale * gridScale / (6371000 * Math.PI / 180);
    const sigmaX = sigma * longitudeScale / kdeLongitudeScale;
    const sigmaY = sigma * rows / height / gridScale;
    const values = new Float32Array(columns * rows);
    for (const [lon, lat, strength = 1] of heatLocations) {
      const [x, y] = projectPoint(lon, lat);
      const centerX = (middleX + x * scale) * gridScale;
      const centerY = (middleY + y * scale) * rows / height;
      const amplitude = strength * kdeScale;
      for (let row = Math.max(0, Math.floor(centerY - 4 * sigmaY)); row < Math.min(rows, Math.ceil(centerY + 4 * sigmaY)); row++) {
        const dy = (row + .5 - centerY) / sigmaY;
        for (let col = Math.max(0, Math.floor(centerX - 4 * sigmaX)); col < Math.min(columns, Math.ceil(centerX + 4 * sigmaX)); col++) {
          const dx = (col + .5 - centerX) / sigmaX;
          values[row * columns + col] += amplitude * Math.exp(-.5 * (dx * dx + dy * dy));
        }
      }
    }
    heatLayer.width = columns;
    heatLayer.height = rows;
    const grid = heatLayer.getContext('2d');
    const pixels = grid.createImageData(columns, rows);
    for (let index = 0; index < values.length; index++) {
      const value = values[index];
      if (value < kdeStops[0][0]) continue;
      const next = kdeStops.findIndex(([stop]) => value <= stop);
      const highIndex = next === -1 ? kdeStops.length - 1 : next;
      const lowIndex = next === -1 ? highIndex : Math.max(0, highIndex - 1);
      const [low, lowColor] = kdeStops[lowIndex];
      const [high, highColor] = kdeStops[highIndex];
      const blend = high === low ? 0 : (value - low) / (high - low);
      for (let channel = 0; channel < 3; channel++) {
        pixels.data[index * 4 + channel] = lowColor[channel] + blend * (highColor[channel] - lowColor[channel]);
      }
      pixels.data[index * 4 + 3] = Math.min(200, (value - .018) * 330);
    }
    grid.putImageData(pixels, 0, 0);
    ctx.drawImage(heatLayer, 0, 0, width, height);
  }

  function renderMap() {
    const width = mapCanvas.clientWidth;
    const height = mapCanvas.clientHeight;
    if (!width || !height) return;
    const scale = mapScale(width, height);
    const middleX = width / 2 + mapView.x;
    const middleY = height / 2 + mapView.y;
    if (mapView.dirty) {
      const { ctx } = canvasContext(mapCanvas);
      ctx.fillStyle = '#102333';
      ctx.fillRect(0, 0, width, height);
      if (roadImage.complete && roadImage.naturalWidth) {
        ctx.drawImage(roadImage, middleX + roadLeft * scale, middleY + roadTop * scale,
          (roadRight - roadLeft) * scale, (roadBottom - roadTop) * scale);
      }
      ctx.strokeStyle = '#27435866';
      ctx.lineWidth = .8;
      ctx.beginPath();
      for (let x = middleX % 44; x < width; x += 44) { ctx.moveTo(x, 0); ctx.lineTo(x, height); }
      for (let y = middleY % 44; y < height; y += 44) { ctx.moveTo(0, y); ctx.lineTo(width, y); }
      ctx.stroke();
      drawHeat(ctx, width, height, scale, middleX, middleY);
      mapView.dirty = false;
    }
    for (const [id, pin] of mapPins) {
      const [x, y] = locations.get(id);
      const left = middleX + x * scale;
      const top = middleY + y * scale;
      const selected = id === state.camera;
      const mark = mapMarks.get(id);
      pin.style.left = `${left}px`;
      pin.style.top = `${top}px`;
      pin.hidden = !mark || left < 0 || left > width || top < 0 || top > height;
      if (mark) {
        pin.style.setProperty('--pin-color', mark.color);
        pin.style.setProperty('--pin-size', `${mark.size}px`);
        const title = `${cameraLabel(cameraById.get(id))} · ${mark.label}`;
        pin.title = title;
        pin.setAttribute('aria-label', title);
      }
      pin.setAttribute('aria-pressed', String(selected));
      pin.tabIndex = !pin.hidden && (selected || (!mapMarks.has(state.camera) && id === mapMarks.keys().next().value)) ? 0 : -1;
      if (selected) {
        pinLabel.hidden = pin.hidden;
        pinLabel.textContent = `CCTV ${id}`;
        pinLabel.style.left = `${Math.max(5, Math.min(width - 80, left + 10))}px`;
        pinLabel.style.top = `${Math.max(5, Math.min(height - 26, top - 26))}px`;
      }
    }
  }

  function queueMap(repaint = false) {
    mapView.dirty ||= repaint;
    if (mapView.pending) return;
    mapView.pending = true;
    requestAnimationFrame(() => { mapView.pending = false; renderMap(); });
  }

  function syncMapControls() {
    const metric = byId('map-metric');
    byId('map-camera').hidden = state.view === 'cameras' || state.view === 'events';
    metric.hidden = !byId('map-camera').hidden;
    byId('map-open-frames').hidden = state.view === 'frames';
    if (state.view !== 'watch') {
      byId('map-camera').disabled = false;
      if (!byId('map-camera').hidden) choices('map-camera', cameraOptions, state.camera);
    }
    if (state.view === 'cameras') {
      choices('map-metric', [['intersections', 'Intersection density'], ['cluster', 'Traffic cluster'], ['study', 'Study event density']], state.roadMetric);
    } else if (state.view === 'events') {
      choices('map-metric', [['kde', 'New-event KDE'], ['active', 'Active reports']], state.eventMetric);
    }
  }

  function mapLegendItem(label, color) {
    const entry = element('span');
    if (color) {
      const dot = element('i');
      dot.style.backgroundColor = color;
      entry.append(dot);
    }
    entry.append(label);
    return entry;
  }

  function heatLegend(endLabel) {
    const low = kdeStops[0][0];
    const range = kdeStops.at(-1)[0] - low;
    const gradient = element('i', null, 'gradient');
    const colors = kdeStops.map(([value, rgb]) => `rgb(${rgb.join(',')}) ${100 * (value - low) / range}%`);
    gradient.style.background = `linear-gradient(to right, ${colors.join(',')})`;
    const key = element('span');
    key.append(String(low), gradient, endLabel);
    return key;
  }

  function scoredLocations(shown) {
    if (!watchData) return emptyHeat;
    if (!watchSamples.has(state.watchBand)) {
      const samples = [];
      for (const camera of shown) {
        const score = watchData.scores[camera.id].score;
        if (score > 0) samples.push([camera.lon, camera.lat, score / 100]);
      }
      watchSamples.set(state.watchBand, samples);
    }
    return watchSamples.get(state.watchBand);
  }

  function updateMap() {
    const scope = state.view;
    const when = isHourly() ? hourlySelectionLabel() : `${displayDay(state.day)} · ${timeLabel(state.hour)} Bangkok time`;
    const mode = scope === 'cameras' ? state.roadMetric : scope === 'events' ? state.eventMetric : scope;
    const scale = markerScales[mode];
    const coverage = scope === 'frames' ? frameCoverage[dayHour()] : null;
    const shown = scope === 'cameras' ? filteredCameras : scope === 'watch' ? watchCameras : cameras;
    const oldHeat = heatLocations;
    heatLocations = mode === 'watch' ? scoredLocations(shown)
      : mode === 'kde' ? eventSnapshot?.locations ?? emptyHeat : emptyHeat;
    const paintHeat = oldHeat !== heatLocations;
    const legends = [];
    let title;
    let summary;

    if (scope === 'frames') {
      title = 'Frame coverage';
      summary = `${when} · ${(coverage || []).filter(Boolean).length} cameras with frames`;
    } else if (scope === 'traffic') {
      title = 'Traffic by camera';
      const withFrames = trafficSnapshot ? [...trafficSnapshot.values()].filter((value) => value.usable > 0).length : null;
      summary = withFrames == null ? when : `${when} · ${withFrames} cameras with usable frames`;
    } else if (scope === 'cameras') {
      title = { intersections: 'Intersection density', cluster: 'Traffic clusters', study: 'Study event density' }[mode];
      summary = mode === 'study' ? `${shown.length} cameras · 500 m KDE for new reports across the archive`
        : mode === 'cluster' ? `${shown.length} cameras · Groups based on typical hourly traffic`
          : `${shown.length} cameras · OpenStreetMap features within ${cameras[0].radius} m`;
    } else if (scope === 'watch') {
      title = 'Accident watch hotspots';
      summary = watchData ? `${shown.length} of ${cameras.length} camera locations · ${kdeBandwidth} m score-weighted KDE · ${displayDay(watchData.studyStart, smallDate)}–${displayDay(watchData.studyEnd)}`
        : 'Loading archived watch scores…';
    } else {
      title = mode === 'kde' ? 'New-event hotspots' : 'Active reports by camera';
      summary = mode === 'kde' && eventSnapshot ? `${when} · ${heatLocations.length} distinct new ${heatLocations.length === 1 ? 'report' : 'reports'} · 500 m KDE` : when;
    }
    setText('map-title', title);
    setText('map-summary', summary);
    byId('map-camera').value = state.camera;
    mapMarks = new Map();

    for (const camera of shown) {
      const row = scope === 'events' ? eventSnapshot?.byCamera.get(camera.id) : null;
      let value;
      let label;
      if (mode === 'frames') {
        value = coverage?.[cameraIndex.get(camera.id)] ?? 0;
        label = `${value} ${value === 1 ? 'frame' : 'frames'}`;
      } else if (mode === 'traffic') {
        const totals = trafficSnapshot?.get(camera.id);
        value = totals?.usable ? totals.vehicles / totals.usable : null;
        label = value == null ? 'No usable frames' : `${display(value)} mean vehicles per frame`;
      } else if (mode === 'intersections') {
        value = camera.density;
        label = value == null ? 'Intersection density unavailable' : `${display(value)} intersections/km²`;
      } else if (mode === 'cluster') {
        value = camera.cluster;
        label = value ? `Cluster ${value} · ${camera.peak} peak` : 'No cluster';
      } else if (mode === 'study') {
        value = camera.studyKde;
        label = `${display(value)} new events/km² · archive`;
      } else if (mode === 'active') {
        value = row?.active.size;
        label = value == null ? 'No camera-hour record' : `${value} active ${value === 1 ? 'event' : 'events'}`;
      } else if (mode === 'watch') {
        const watch = watchData?.scores[camera.id];
        value = watch?.score;
        label = value == null ? 'Watch score unavailable' : `${display(value)} / 100 · ${watchBands[watch.band]} priority`;
      } else {
        label = row ? `${display(row.density, kdeNumber)} new events/km² at this camera` : 'No camera-hour record';
      }
      const bucket = scale && value != null ? scale.thresholds.filter((threshold) => value >= threshold).length : -1;
      const color = mode === 'cluster' && value ? clusterColor(value) : mode === 'kde' || mode === 'watch' ? cameraDot : scale?.colors[bucket] || noValue;
      mapMarks.set(camera.id, { label, color, size: bucket < 0 ? 7 : 8 + 2 * bucket });
    }

    if (scale) {
      legends.push(mapLegendItem(scale.unit), ...scale.labels.map((label, index) => mapLegendItem(label, scale.colors[index])));
      if (mode !== 'frames') legends.push(mapLegendItem('No data', noValue));
    } else if (mode === 'cluster') {
      for (const [id, peak] of clusterOptions) legends.push(mapLegendItem(`Cluster ${id} · ${peak} peak`, clusterColor(id)));
    } else if (mode === 'watch') {
      legends.push(heatLegend('1.25+ score-weighted cameras/km²'), mapLegendItem('Scored CCTV locations', cameraDot));
    } else {
      legends.push(heatLegend('1.25+ new events/km²'), mapLegendItem('CCTV locations', cameraDot));
    }
    byId('map-legend').replaceChildren(...legends);
    const selected = mapMarks.get(state.camera);
    setText('map-selection', selected ? `CCTV ${state.camera} · ${selected.label}` : 'Select a camera on the map.');
    byId('map-open-frames').disabled = !selected;
    if (!roadImage.getAttribute('src')) roadImage.src = 'bangkok-roads.webp';
    queueMap(paintHeat);
  }

  function selectMapCamera(id) {
    state.camera = id;
    revealCamera();
    if (state.view === 'frames') updateFrames();
    else if (state.view === 'traffic') {
      state.trafficCamera = id;
      updateHourlyView('traffic');
    } else if (state.view === 'cameras') updateCameras();
    else if (state.view === 'watch') renderWatch();
    else updateHourlyView('events');
  }

  function resetMap() {
    Object.assign(mapView, { zoom: 1, x: 0, y: 0 });
    queueMap(true);
  }

  function zoom(factor) {
    mapView.zoom = Math.min(4.2, Math.max(1, mapView.zoom * factor));
    queueMap(true);
  }

  function revealCamera() {
    const width = mapCanvas.clientWidth;
    const height = mapCanvas.clientHeight;
    if (!width || !height) return;
    const scale = mapScale(width, height);
    const [x, y] = locations.get(state.camera);
    const left = width / 2 + mapView.x + x * scale;
    const top = height / 2 + mapView.y + y * scale;
    if (left < 9 || left > width - 9 || top < 9 || top > height - 9) {
      mapView.x = -x * scale;
      mapView.y = -y * scale;
      mapView.dirty = true;
    }
  }

  map.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || event.target.closest('a, button')) return;
    mapView.drag = { id: event.pointerId, x: event.clientX - mapView.x, y: event.clientY - mapView.y };
    map.setPointerCapture(event.pointerId);
    map.classList.add('dragging');
  });
  map.addEventListener('pointermove', (event) => {
    if (mapView.drag?.id !== event.pointerId) return;
    mapView.x = event.clientX - mapView.drag.x;
    mapView.y = event.clientY - mapView.drag.y;
    queueMap(true);
  });
  map.addEventListener('lostpointercapture', () => { mapView.drag = null; map.classList.remove('dragging'); });
  byId('zoom-in').addEventListener('click', () => zoom(1.4));
  byId('zoom-out').addEventListener('click', () => zoom(1 / 1.4));
  byId('map-reset').addEventListener('click', resetMap);
  new ResizeObserver(() => queueMap(true)).observe(map);

  let frameRows = [];
  let framePrefixes = [];
  let framePath = '';
  let frameRequest = 0;
  let blobUrl;
  let previewToken = 0;
  let localFiles = new Map();

  const framePlay = byId('frame-play');
  let framePlayRun = 0;
  let framePlaying = false;
  let nextFrame = 0;

  function stopFramePlayback(reset = false) {
    framePlayRun++;
    framePlaying = false;
    if (reset) nextFrame = 0;
    framePlay.textContent = 'Play timelapse';
  }

  function framesForDay(groups) {
    return availableHours.flatMap((hour) =>
      (groups[dayHour(hour)] || []).map((_, index) => ({ hour, index }))
    );
  }

  framePlay.addEventListener('click', async () => {
    if (framePlaying) {
      stopFramePlayback();
      return;
    }
    const bundle = content[`frames/${state.camera}`];
    if (!bundle || state.view !== 'frames') return;
    const captures = framesForDay(bundle.groups);
    if (!captures.length) return;
    if (nextFrame >= captures.length) nextFrame = 0;
    const run = ++framePlayRun;
    framePlaying = true;
    framePlay.textContent = 'Pause timelapse';
    try {
      while (run === framePlayRun && nextFrame < captures.length) {
        const { hour, index } = captures[nextFrame++];
        if (state.hour !== hour) {
          state.hour = hour;
          await updateFrames(index);
        } else {
          await chooseCapture(index);
        }
        if (run === framePlayRun && nextFrame < captures.length) {
          await new Promise((resolve) => setTimeout(resolve, 800));
        }
      }
    } finally {
      if (run === framePlayRun) stopFramePlayback(true);
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) stopFramePlayback();
  });

  const frameImage = byId('frame-image');
  const imageInput = byId('image-folder');
  byId('attach-images').hidden = local || Boolean(window.loadCctvFrame);

  function showMessage(value) {
    setText('image-message', value);
    byId('image-message').hidden = !value;
  }

  async function chooseCapture(index, status, help) {
    state.capture = index;
    for (const [position, button] of [...byId('captures').children].entries()) {
      button.setAttribute('aria-pressed', String(position === index));
    }
    const token = ++previewToken;
    frameImage.hidden = true;
    frameImage.removeAttribute('src');
    byId('frame-placeholder').hidden = false;
    const original = byId('open-frame');
    original.removeAttribute('href');
    original.hidden = true;
    if (blobUrl) URL.revokeObjectURL(blobUrl);
    blobUrl = undefined;
    const row = frameRows[index];
    framePath = row ? framePrefixes[row[1]] + row[2] : '';
    byId('copy-frame').disabled = !framePath;
    byId('capture-quality').className = row && row[4] !== 'ok' ? 'quality-alert' : '';
    setText('capture-details', row ? `${row[5]} × ${row[6]} px · ${row[3]} ${row[3] === 1 ? 'vehicle' : 'vehicles'} detected` : '');
    setText('capture-quality', row ? frameQuality[row[4]] || row[4] : '');
    if (!row) {
      setText('frame-status', status ?? 'No frames for this hour');
      setText('frame-help', help ?? 'Choose a different hour or camera.');
      return;
    }
    let source;
    if (window.loadCctvFrame) {
      setText('frame-status', 'Loading original frame');
      setText('frame-help', '');
      const image = await window.loadCctvFrame(framePath);
      if (token !== previewToken) return;
      if (!image) {
        setText('frame-status', 'Original image could not be opened');
        setText('frame-help', 'Check that the indexed image is available in cctv_images.');
        return;
      }
      blobUrl = URL.createObjectURL(image);
      source = blobUrl;
    } else if (local) {
      const localPath = framePath.replace(/^raw_images\//, '');
      source = new URL('../../../' + localPath.split('/').map(encodeURIComponent).join('/'), location.href).href;
    } else {
      const file = localFiles.get(framePath.split('/').at(-1));
      if (!file) {
        setText('frame-status', localFiles.size ? 'Frame missing from attached folder' : 'Original image is on your device');
        setText('frame-help', 'Attach the cctv_images folder to preview and open this capture.');
        return;
      }
      blobUrl = URL.createObjectURL(file);
      source = blobUrl;
    }
    setText('frame-status', 'Loading original frame');
    setText('frame-help', '');
    const capture = `${state.day} ${state.hour}:${row[0]}`;
    const label = `CCTV ${state.camera}, ${capture} Bangkok time`;
    const pending = new Image();
    pending.onload = () => {
      if (token !== previewToken) return;
      frameImage.alt = label;
      frameImage.src = source;
      frameImage.hidden = false;
      byId('frame-placeholder').hidden = true;
      original.href = source;
      original.hidden = false;
    };
    pending.onerror = () => {
      if (token !== previewToken) return;
      setText('frame-status', 'Original image could not be opened');
      setText('frame-help', 'Check that the indexed image file is available at the saved path.');
    };
    pending.src = source;
    await pending.decode().catch(() => {});
  }

  async function updateFrames(captureIndex) {
    if (captureIndex === undefined) stopFramePlayback(true);
    framePlay.disabled = true;
    const request = ++frameRequest;
    const camera = cameraById.get(state.camera);
    byId('frame-date').value = state.day;
    frameSlider.value = availableHours.indexOf(state.hour);
    const selectedTime = timeLabel(state.hour);
    frameSlider.setAttribute('aria-valuetext', selectedTime);
    frameSlider.title = selectedTime;
    setText('frame-hour-time', selectedTime);
    setText('frame-camera-id', `CCTV ${camera.id}`);
    setText('frame-camera-title', camera.name);
    setText('timeline-date', `CCTV ${camera.id} · ${displayDay(state.day)}`);
    revealCamera();
    updateMap();
    if (local) showMessage('');
    const path = `frames/${camera.id}`;
    if (!content[path]) {
      frameRows = [];
      byId('timeline-hours').replaceChildren();
      byId('captures').replaceChildren();
      setText('capture-count', 'Loading…');
      chooseCapture(0, 'Loading camera captures', '');
    }
    let cameraFrames;
    try {
      cameraFrames = content[path] ?? await loadData(path);
    } catch {
      if (request === frameRequest && state.view === 'frames') {
        setText('capture-count', 'Unavailable');
        chooseCapture(0, 'Camera captures could not be loaded', 'Choose the camera again to retry.');
      }
      return;
    }
    if (request !== frameRequest || state.view !== 'frames') return;
    framePlay.disabled = framesForDay(cameraFrames.groups).length < 2;
    framePrefixes = cameraFrames.prefixes;
    frameRows = cameraFrames.groups[dayHour()] || [];
    setText('capture-count', `${frameRows.length} ${frameRows.length === 1 ? 'frame' : 'frames'}`);
    byId('captures').replaceChildren(...frameRows.map((frame, index) => {
      const button = element('button', `${state.hour}:${frame[0]}`);
      button.type = 'button';
      button.addEventListener('click', () => { stopFramePlayback(true); chooseCapture(index); });
      return button;
    }));
    byId('timeline-hours').replaceChildren(...availableHours.map((hour) => {
      const count = (cameraFrames.groups[dayHour(hour)] || []).length;
      const button = element('button', null, 'hour-block');
      button.type = 'button';
      button.append(element('span', timeLabel(hour)), element('small', String(count)));
      button.setAttribute('aria-label', `${timeLabel(hour)}, ${count} captures`);
      button.setAttribute('aria-pressed', String(hour === state.hour));
      button.dataset.hour = hour;
      button.disabled = count === 0;
      button.addEventListener('click', () => {
        setHour(hour, updateFrames);
        byId('timeline-hours').querySelector(`[data-hour="${hour}"]`)?.focus();
      });
      return button;
    }));
    const firstUsable = frameRows.findIndex((frame) => frame[4] === 'ok');
    return chooseCapture(captureIndex ?? Math.max(0, firstUsable));
  }

  byId('attach-images').addEventListener('click', () => imageInput.click());
  imageInput.addEventListener('change', () => {
    if (!imageInput.files.length) return;
    localFiles = new Map([...imageInput.files].filter((file) => /\.(jpe?g|png|webp)$/i.test(file.name)).map((file) => [file.name, file]));
    showMessage(`${whole.format(localFiles.size)} local images attached.`);
    chooseCapture(state.capture);
  });
  byId('copy-frame').addEventListener('click', async () => {
    if (!framePath) return;
    try {
      await navigator.clipboard.writeText(framePath);
      showMessage('Project-relative path copied.');
    } catch {
      showMessage(framePath);
    }
  });

  function setDay(day, update) { state.day = day; update(); }
  function setHour(hour, update) { state.hour = hour; update(); }
  byId('map-camera').addEventListener('change', (event) => selectMapCamera(event.target.value));
  byId('map-metric').addEventListener('change', (event) => {
    if (state.view === 'cameras') state.roadMetric = event.target.value;
    else if (state.view === 'events') state.eventMetric = event.target.value;
    updateMap();
  });
  byId('map-open-frames').addEventListener('click', () => openCamera(state.camera));
  byId('frame-date').addEventListener('change', (event) => setDay(event.target.value, updateFrames));
  frameSlider.addEventListener('input', () => {
    setHour(availableHours[Number(frameSlider.value)], updateFrames);
  });
  frameSlider.addEventListener('wheel', (event) => {
    if (document.activeElement !== frameSlider || !event.deltaY || frameSlider.disabled) return;
    const next = Number(frameSlider.value) + Math.sign(event.deltaY);
    if (next < 0 || next >= availableHours.length) return;
    event.preventDefault();
    setHour(availableHours[next], updateFrames);
  }, { passive: false });

  function plotArea(canvas, yMaximum, xCount, linePadding = 0) {
    const { ctx, width, height } = canvasContext(canvas);
    const left = 44 + linePadding;
    const right = width - 21;
    const top = 13;
    const bottom = height - 32;
    ctx.clearRect(0, 0, width, height);
    ctx.font = '12px Segoe UI, sans-serif';
    ctx.textBaseline = 'middle';
    ctx.lineWidth = 1;
    const segment = (right - left) / Math.max(1, xCount - 1);
    const xAt = (index) => left + segment * index;
    const yAt = (value) => bottom - (bottom - top) * value / yMaximum;
    for (let grid = 0; grid <= 4; grid++) {
      const value = yMaximum * grid / 4;
      const y = yAt(value);
      ctx.strokeStyle = '#dce6f2';
      ctx.beginPath(); ctx.moveTo(left, y); ctx.lineTo(right, y); ctx.stroke();
      ctx.fillStyle = '#516782';
      ctx.textAlign = 'right';
      ctx.fillText(display(value), left - 8, y);
    }
    return { ctx, width, height, left, right, bottom, top, xAt, yAt, segment };
  }

  function labelHours(plot) {
    const { ctx, width, height, xAt } = plot;
    ctx.fillStyle = '#516782';
    ctx.textAlign = 'center';
    availableHours.forEach((hour, index) => {
      if (index % (width < 475 ? 4 : width < 800 ? 3 : 2) === 0 || index === availableHours.length - 1) {
        ctx.fillText(timeLabel(hour), xAt(index), height - 13);
      }
    });
  }

  function clearDataset(view, canvas, message) {
    byId(`${view}-stats`).replaceChildren();
    setText(`${view}-caption`, message);
    pushRow(`${view}-table`, [{ cells: [message] }]);
    const { ctx, width, height } = canvasContext(canvas);
    ctx.clearRect(0, 0, width, height);
  }

  const trafficSeries = [
    { label: 'Cars', color: '#6d91cd' },
    { label: 'Motorcycles', color: '#ca8768' },
    { label: 'Buses', color: '#5b9c87' },
    { label: 'Trucks', color: '#a280c1' },
  ];
  byId('traffic-legend').replaceChildren(...trafficSeries.map(({ label, color }) => mapLegendItem(label, color)));

  function prepareTraffic(datasets) {
    const snapshots = new Map([WHOLE_DAY, ...availableHours].map((hour) => [hour, new Map()]));
    for (const rows of datasets) {
      for (const [camera, timestamp, count, usable, mean, , , , ...vehicleMeans] of rows) {
        for (const hour of [WHOLE_DAY, timestamp.slice(-2)]) {
          const snapshot = snapshots.get(hour);
          if (!snapshot.has(camera)) {
            snapshot.set(camera, { count: 0, usable: 0, vehicles: 0, byType: trafficSeries.map(() => ({ sum: 0, usable: 0 })) });
          }
          const totals = snapshot.get(camera);
          totals.count += count;
          totals.usable += usable;
          totals.vehicles += (mean ?? 0) * usable;
          totals.byType.forEach((type, index) => {
            const value = vehicleMeans[index];
            if (value == null) return;
            type.sum += value * usable;
            type.usable += usable;
          });
        }
      }
    }
    return { snapshots, hours: availableHours.filter((hour) => snapshots.get(hour).size > 0) };
  }

  function trafficFor(snapshots, hour) {
    const snapshot = snapshots.get(hour);
    const rows = state.trafficCamera === 'all' ? [...snapshot.values()] : [snapshot.get(state.trafficCamera)].filter(Boolean);
    const count = rows.reduce((sum, row) => sum + row.count, 0);
    const usable = rows.reduce((sum, row) => sum + row.usable, 0);
    const mean = usable ? rows.reduce((sum, row) => sum + row.vehicles, 0) / usable : null;
    const byType = trafficSeries.map((_, index) => {
      const frames = rows.reduce((sum, row) => sum + row.byType[index].usable, 0);
      return frames ? rows.reduce((sum, row) => sum + row.byType[index].sum, 0) / frames : null;
    });
    return { hour, cameras: rows.length, count, usable, mean, byType };
  }

  const trafficChart = byId('traffic-chart');
  let trafficPoints = [];
  function drawTraffic() {
    if (!trafficChart.clientWidth || !trafficPoints.length) return;
    const maximum = Math.max(...trafficPoints.flatMap((point) => point.byType.map((value) => value ?? 0)));
    const ceiling = Math.max(4, Math.ceil(maximum / 4) * 4);
    const plot = plotArea(trafficChart, ceiling, trafficPoints.length);
    labelHours(plot);
    const { ctx, xAt, yAt } = plot;
    const selected = availableHours.indexOf(state.hourlyHour);
    if (selected >= 0) {
      const band = Math.max(6, plot.segment * .64);
      ctx.fillStyle = '#e7eeff';
      ctx.fillRect(xAt(selected) - band / 2, plot.top, band, plot.bottom - plot.top);
    }
    trafficSeries.forEach(({ color }, seriesIndex) => {
      const values = trafficPoints.map((point) => point.byType[seriesIndex]);
      ctx.strokeStyle = color;
      ctx.lineWidth = 2.6;
      ctx.beginPath();
      let continued = false;
      values.forEach((value, index) => {
        if (value == null) { continued = false; return; }
        if (continued) ctx.lineTo(xAt(index), yAt(value));
        else ctx.moveTo(xAt(index), yAt(value));
        continued = true;
      });
      ctx.stroke();
      ctx.fillStyle = color;
      values.forEach((value, index) => {
        if (value == null) return;
        ctx.beginPath(); ctx.arc(xAt(index), yAt(value), 3.7, 0, Math.PI * 2); ctx.fill();
      });
    });
  }

  function renderTraffic({ snapshots }) {
    byId('traffic-camera').value = state.trafficCamera;
    trafficSnapshot = snapshots.get(state.hourlyHour);
    trafficPoints = availableHours.map((hour) => trafficFor(snapshots, hour));
    const { count, usable, mean } = trafficFor(snapshots, state.hourlyHour);
    const trafficCamera = state.trafficCamera === 'all' ? 'All cameras' : cameraLabel(cameraById.get(state.trafficCamera));
    statCards('traffic-stats', [['Captured frames', display(count, whole)], ['Usable frames', display(usable, whole)], ['Mean per usable frame', display(mean)]]);
    setText('traffic-caption', `${trafficCamera} · ${periodLabel()}`);
    pushRow('traffic-table', trafficPoints.map((point) => ({ cells: [
      tableLink(timeLabel(point.hour), () => openCamera(state.trafficCamera === 'all' ? state.camera : state.trafficCamera, point.hour)),
      point.cameras, display(point.count, whole), display(point.usable, whole), display(point.mean),
      ...point.byType.map((value) => display(value)),
    ], highlighted: point.hour === state.hourlyHour })));
    drawTraffic();
  }
  byId('traffic-camera').addEventListener('change', (event) => {
    if (event.target.value === 'all') { state.trafficCamera = 'all'; updateHourlyView('traffic'); }
    else selectMapCamera(event.target.value);
  });
  new ResizeObserver(drawTraffic).observe(trafficChart);

  const cameraChart = byId('camera-chart');
  const clusterColors = ['#3158d5', '#c96328', '#177f70', '#7b49aa'];
  const clusterColor = (id) => id ? clusterColors[(Number(id) - 1) % clusterColors.length] : noValue;
  let filteredCameras = cameras;
  let plottedCameras = [];

  function drawRoadChart() {
    const maximumCount = Math.ceil(Math.max(...cameras.map((camera) => camera.intersections)) / 20) * 20 || 20;
    const maximumLength = Math.ceil(Math.max(...cameras.map((camera) => camera.length ?? 0)) / 4) * 4 || 4;
    const plot = plotArea(cameraChart, maximumCount, 5, 7);
    const { ctx, left, right, xAt, yAt, height } = plot;
    ctx.fillStyle = '#516782';
    ctx.textAlign = 'center';
    for (let index = 0; index <= 4; index++) ctx.fillText(`${display(maximumLength * index / 4)} km`, xAt(index), height - 13);
    plottedCameras = filteredCameras.filter((camera) => camera.length != null).map((camera) => {
      const x = left + (right - left) * camera.length / maximumLength;
      const y = yAt(camera.intersections);
      ctx.fillStyle = clusterColor(camera.cluster);
      ctx.globalAlpha = .75;
      ctx.beginPath(); ctx.arc(x, y, camera.id === state.camera ? 6.5 : 4.6, 0, Math.PI * 2); ctx.fill();
      ctx.globalAlpha = 1;
      return { x, y, camera };
    });
  }

  function drawClusterProjection() {
    const { ctx, width, height } = canvasContext(cameraChart);
    ctx.clearRect(0, 0, width, height);
    plottedCameras = [];
    const allPoints = Object.values(clusterProjection.points);
    if (!allPoints.length) return;
    const xExtent = Math.ceil(Math.max(...allPoints.map(([x]) => Math.abs(x))) + .2);
    const yExtent = Math.ceil(Math.max(...allPoints.map(([, y]) => Math.abs(y))) + .2);
    const scale = Math.min((width - 68) / (2 * xExtent), (height - 59) / (2 * yExtent));
    if (scale <= 0) return;
    const xAt = (value) => width / 2 + 15 + value * scale;
    const yAt = (value) => (height - 30) / 2 - value * scale;
    const left = xAt(-xExtent);
    const right = xAt(xExtent);
    const top = yAt(yExtent);
    const bottom = yAt(-yExtent);
    ctx.font = '12px Segoe UI, sans-serif';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#516782';
    ctx.textAlign = 'center';
    ctx.lineWidth = 1;
    for (let x = -xExtent; x <= xExtent; x++) {
      ctx.strokeStyle = x === 0 ? '#a4b5cc' : '#e1e9f4';
      ctx.beginPath(); ctx.moveTo(xAt(x), top); ctx.lineTo(xAt(x), bottom); ctx.stroke();
      ctx.fillText(String(x), xAt(x), bottom + 11);
    }
    ctx.textAlign = 'right';
    for (let y = -yExtent; y <= yExtent; y++) {
      ctx.strokeStyle = y === 0 ? '#a4b5cc' : '#e1e9f4';
      ctx.beginPath(); ctx.moveTo(left, yAt(y)); ctx.lineTo(right, yAt(y)); ctx.stroke();
      ctx.fillText(String(y), left - 7, yAt(y));
    }
    const [xVariance, yVariance] = clusterProjection.variance;
    ctx.textAlign = 'center';
    ctx.fillText(`PC 1 · ${xVariance}%`, xAt(0), bottom + 28);
    ctx.save();
    ctx.translate(left - 27, yAt(0));
    ctx.rotate(-Math.PI / 2);
    ctx.fillText(`PC 2 · ${yVariance}%`, 0, 0);
    ctx.restore();

    for (const camera of filteredCameras) {
      const point = clusterProjection.points[camera.id];
      if (!point) continue;
      const x = xAt(point[0]);
      const y = yAt(point[1]);
      ctx.globalAlpha = .72;
      ctx.fillStyle = clusterColor(camera.cluster);
      ctx.beginPath(); ctx.arc(x, y, 4.6, 0, Math.PI * 2); ctx.fill();
      ctx.globalAlpha = 1;
      plottedCameras.push({ x, y, camera });
    }
    const selected = plottedCameras.find(({ camera }) => camera.id === state.camera);
    if (selected) {
      ctx.strokeStyle = '#172540';
      ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.arc(selected.x, selected.y, 7.5, 0, Math.PI * 2); ctx.stroke();
    }
    const visibleClusters = new Set(plottedCameras.map(({ camera }) => camera.cluster));
    for (const [id, point] of Object.entries(clusterProjection.centers)) {
      if (!visibleClusters.has(id)) continue;
      const x = xAt(point[0]);
      const y = yAt(point[1]);
      const color = clusterColor(id);
      ctx.save();
      ctx.translate(x, y);
      ctx.rotate(Math.PI / 4);
      ctx.fillStyle = '#fff';
      ctx.strokeStyle = color;
      ctx.lineWidth = 2.7;
      ctx.fillRect(-5.5, -5.5, 11, 11);
      ctx.strokeRect(-5.5, -5.5, 11, 11);
      ctx.restore();
      ctx.font = '700 12px Segoe UI, sans-serif';
      ctx.textAlign = 'left';
      ctx.lineWidth = 3.5;
      ctx.strokeStyle = '#fff';
      ctx.fillStyle = color;
      ctx.strokeText(`C${id}`, x + 10, y - 8);
      ctx.fillText(`C${id}`, x + 10, y - 8);
    }
  }

  function drawCameraChart() {
    if (!cameraChart.clientWidth) return;
    if (state.cameraChartMode === 'pca') drawClusterProjection();
    else drawRoadChart();
  }

  function findPlottedCamera(event) {
    const rect = cameraChart.getBoundingClientRect();
    let nearest;
    let radius = 9;
    for (const entry of plottedCameras) {
      const distance = Math.hypot(entry.x - (event.clientX - rect.left), entry.y - (event.clientY - rect.top));
      if (distance < radius) { nearest = entry.camera; radius = distance; }
    }
    return nearest;
  }

  function updateCameras() {
    const query = state.query.trim().toLocaleLowerCase();
    filteredCameras = cameras.filter((camera) => (state.cluster === 'all' || camera.cluster === state.cluster)
      && `${camera.id} ${camera.name} ${camera.location}`.toLocaleLowerCase().includes(query));
    const projection = state.cameraChartMode === 'pca';
    const shownProfiles = filteredCameras.filter((camera) => clusterProjection.points[camera.id]).length;
    const totalVariance = clusterProjection.variance.reduce((sum, value) => sum + value, 0);
    setText('camera-chart-title', projection ? 'K-means traffic clusters' : 'Road length and intersections');
    setText('camera-caption', projection
      ? `${shownProfiles} cameras · PCA shows ${display(totalVariance)}% of the variation in the normalized traffic profiles.`
      : `${filteredCameras.length} of ${cameras.length} cameras · ${cameras[0].radius} m road-feature radius`);
    cameraChart.setAttribute('aria-label', projection
      ? 'Scatter plot of normalized traffic profiles projected onto two principal components. Diamonds mark K-means cluster centers.'
      : 'Scatter plot of road length and intersection count, colored by traffic cluster.');
    const legend = clusterOptions.map(([id, peak]) => mapLegendItem(`Cluster ${id} · ${peak} peak`, clusterColor(id)));
    if (projection) {
      const centroid = element('span');
      centroid.append(element('i', null, 'centroid-key'), 'Cluster center');
      legend.push(centroid);
    }
    byId('cluster-legend').replaceChildren(...legend);
    pushRow('camera-table', filteredCameras.length ? filteredCameras.map((camera) => ({
      highlighted: camera.id === state.camera,
      cells: [tableLink(`CCTV ${camera.id}`, () => openCamera(camera.id)), camera.name,
        camera.cluster ? `${camera.cluster} · ${camera.peak} peak` : '—',
        camera.intersections, camera.length == null ? '—' : `${display(camera.length)} km`,
        camera.deadEnds == null ? '—' : `${display(camera.deadEnds * 100)}%`],
    })) : [{ cells: ['No matching cameras'] }]);
    drawCameraChart();
    updateMap();
  }
  byId('camera-chart-mode').addEventListener('change', (event) => { state.cameraChartMode = event.target.value; updateCameras(); });
  byId('cluster-filter').addEventListener('change', (event) => { state.cluster = event.target.value; updateCameras(); });
  byId('camera-search').addEventListener('input', (event) => { state.query = event.target.value; updateCameras(); });
  cameraChart.addEventListener('pointermove', (event) => {
    const camera = findPlottedCamera(event);
    cameraChart.title = camera ? cameraLabel(camera) : '';
    cameraChart.style.cursor = camera ? 'pointer' : '';
  });
  cameraChart.addEventListener('click', (event) => {
    const camera = findPlottedCamera(event);
    if (camera) openCamera(camera.id);
  });
  new ResizeObserver(drawCameraChart).observe(cameraChart);

  const watchKey = 'watch/scores';
  const watchBands = { high: 'High', medium: 'Medium', low: 'Low' };
  const watchFactors = {
    crash_history: 'Crash history', traffic: 'Observed traffic',
    road_layout: 'Road layout', road_restriction: 'Road restrictions',
  };
  let watchData;
  let watchCameras = [];

  function priorityBadge(band) {
    return element('span', watchBands[band] ?? 'Unavailable', `watch-band ${watchBands[band] ? band : ''}`);
  }

  function showWatchDetails(camera, watch) {
    const body = byId('watch-detail-body');
    setText('watch-detail-title', camera ? `Score breakdown · CCTV ${camera.id}` : 'Score breakdown');
    setText('watch-detail-location', camera?.name ?? '');
    if (!watch || watch.score == null) {
      body.replaceChildren(element('p', 'No score available.', 'watch-source'));
      return;
    }
    const result = element('div', null, 'watch-overview');
    const value = element('div');
    value.append(element('strong', display(watch.score)), element('small', '/ 100'));
    result.append(value, priorityBadge(watch.band));
    const percent = (ratio) => ratio == null ? '—' : `${display(ratio * 100)}%`;
    const evidence = {
      crash_history: `${display(watch.crashes, whole)} distinct reports in the preceding ${watchData.historyDays} days within ${watchData.reportRadius} m.`,
      traffic: `${display(watch.vehicles)} vehicles per usable frame on a typical day · ${display(watch.cars)} cars and ${display(watch.trucks)} trucks per usable frame · ${percent(watch.truckShare)} truck share.`,
      road_layout: `${display(watch.intersectionDensity)} intersections/km² · ${display(watch.roadDensity)} km of road/km² · road-class entropy ${display(watch.roadClassEntropy)} within ${display(watch.roadRadius, whole)} m.`,
      road_restriction: `${whole.format(watch.restrictionHours)} of ${whole.format(watch.observedHours)} observed camera-hours affected by ${whole.format(watch.restrictions)} construction, closure or diversion ${watch.restrictions === 1 ? 'report' : 'reports'}. ${whole.format(watch.construction)} classified as construction.`,
    };
    const factors = element('div', null, 'watch-factors');
    for (const [key, label] of Object.entries(watchFactors)) {
      const factor = watch.factors[key];
      const entry = element('div');
      const heading = element('div', null, 'watch-factor-row');
      const points = factor.points == null ? 'Unavailable' : `${display(factor.points)} / ${display(factor.weight)} pts`;
      heading.append(element('strong', label), element('span', points, 'watch-factor-points'));
      const meter = element('span', null, 'watch-meter');
      meter.setAttribute('aria-hidden', 'true');
      const fill = element('i');
      fill.style.width = `${factor.score ?? 0}%`;
      meter.append(fill);
      entry.append(heading, meter, element('p', evidence[key], 'watch-factor-detail'));
      factors.append(entry);
    }
    const note = `${whole.format(watch.usableFrames)} usable frames · ${display(watch.coverage, whole)}% factor coverage. Points shown are each factor’s contribution to the total score.`;
    body.replaceChildren(result, factors, element('p', note, 'watch-source'));
  }

  function renderWatch() {
    if (!watchData) return;
    const scores = watchData.scores;
    const ranked = [...cameras].sort((a, b) => (scores[b.id].score ?? -1) - (scores[a.id].score ?? -1) || Number(a.id) - Number(b.id));
    watchCameras = ranked.filter((camera) => state.watchBand === 'all' || scores[camera.id].band === state.watchBand);
    if (!watchCameras.some((camera) => camera.id === state.camera) && watchCameras.length) {
      state.camera = watchCameras[0].id;
    }
    choices('map-camera', watchCameras.map((camera) => [camera.id, cameraLabel(camera)]), state.camera);
    byId('map-camera').disabled = !watchCameras.length;
    setText('watch-camera-count', whole.format(ranked.length));
    setText('watch-history-heading', `${watchData.historyDays}-day crashes`);
    const bandTotals = Object.values(scores).reduce((counts, score) => {
      counts[score.band] = (counts[score.band] ?? 0) + 1;
      return counts;
    }, {});
    statCards('watch-stats', ['high', 'medium', 'low'].map((band) => [`${watchBands[band]} priority`, bandTotals[band] ?? 0]));
    pushRow('watch-table', watchCameras.length ? watchCameras.map((camera) => {
      const score = scores[camera.id];
      return {
        cells: [tableLink(`CCTV ${camera.id}`, () => {
          selectMapCamera(camera.id);
          byId('watch-detail').scrollIntoView({ block: 'nearest' });
        }), camera.name, display(score.score), priorityBadge(score.band),
        display(score.crashes, whole), watchFactors[score.top] ?? '—'],
        highlighted: camera.id === state.camera,
      };
    }) : [{ cells: ['No cameras in this priority group.'] }]);
    const selected = watchCameras.find((camera) => camera.id === state.camera);
    showWatchDetails(selected, selected ? scores[selected.id] : null);
    if (selected) revealCamera();
    updateMap();
  }

  async function updateWatch() {
    if (!watchData) {
      setText('watch-detail-body', 'Loading archived watch scores…');
      updateMap();
      try {
        watchData = content[watchKey] ?? await loadData(watchKey);
      } catch {
        if (state.view === 'watch') {
          setText('watch-detail-body', 'Watch scores could not be loaded. Reopen this tab to try again.');
          setText('map-summary', 'Watch scores unavailable');
        }
        return;
      }
    }
    if (state.view === 'watch') renderWatch();
  }

  byId('watch-band').addEventListener('change', (event) => {
    state.watchBand = event.target.value;
    renderWatch();
  });

  const eventChart = byId('event-chart');
  let eventGraph = [];
  let eventPlot;

  function prepareEvents(datasets) {
    const snapshots = new Map([WHOLE_DAY, ...availableHours].map((hour) => [hour, {
      byCamera: new Map(), active: new Set(), started: new Set(), locations: [],
    }]));
    const coveredHours = new Set();
    const typeNames = Object.assign({}, ...datasets.map((dataset) => dataset.typeNames));
    for (const dataset of datasets) {
      const observed = new Set();
      for (const [camera, timestamp, , , activeIds, startedIds, typeCodes] of dataset.rows) {
        const hour = timestamp.slice(-2);
        observed.add(hour);
        coveredHours.add(hour);
        for (const key of [WHOLE_DAY, hour]) {
          const snapshot = snapshots.get(key);
          if (!snapshot.byCamera.has(camera)) {
            snapshot.byCamera.set(camera, { camera, active: new Set(), started: new Set(), types: new Set() });
          }
          const record = snapshot.byCamera.get(camera);
          for (const id of activeIds) { record.active.add(id); snapshot.active.add(id); }
          for (const id of startedIds) { record.started.add(id); snapshot.started.add(id); }
          if (typeCodes) for (const type of typeCodes.split('|')) record.types.add(type);
        }
      }
      // Each source start is stored once, even when it matched several cameras.
      for (const hour of observed) {
        const locations = dataset.starts[hour] || [];
        snapshots.get(hour).locations.push(...locations);
        snapshots.get(WHOLE_DAY).locations.push(...locations);
      }
    }
    const units = 6371000 * Math.PI / 180 / 500;
    for (const snapshot of snapshots.values()) {
      for (const record of snapshot.byCamera.values()) {
        const camera = cameraById.get(record.camera);
        record.density = kdeScale * snapshot.locations.reduce((density, [lon, lat]) => {
          const x = (lon - camera.lon) * units * kdeLongitudeScale;
          const y = (lat - camera.lat) * units;
          return density + Math.exp(-.5 * (x * x + y * y));
        }, 0);
      }
    }
    return { snapshots, typeNames, hours: availableHours.filter((hour) => coveredHours.has(hour)) };
  }

  function drawEventChart() {
    if (!eventChart.clientWidth || !eventGraph.length) return;
    const ceiling = Math.max(4, Math.ceil(Math.max(...eventGraph.map((hour) => hour.active)) / 4) * 4);
    const plot = plotArea(eventChart, ceiling, eventGraph.length, 9);
    eventPlot = plot;
    labelHours(plot);
    const { ctx, xAt, yAt, bottom, top, segment } = plot;
    const barWidth = Math.min(segment * .34, 21);
    for (const [index, record] of eventGraph.entries()) {
      const x = xAt(index);
      if (record.hour === state.hourlyHour) {
        ctx.fillStyle = '#e7eeff';
        ctx.fillRect(x - segment * .48, top, segment * .96, bottom - top);
      }
      ctx.fillStyle = '#3158d5';
      ctx.fillRect(x - barWidth, yAt(record.active), barWidth, bottom - yAt(record.active));
      ctx.fillStyle = '#c96328';
      ctx.fillRect(x + 1, yAt(record.started), barWidth, bottom - yAt(record.started));
    }
  }

  function renderEvents({ snapshots, typeNames }) {
    eventSnapshot = snapshots.get(state.hourlyHour);
    setText('event-caption', `Distinct event IDs across cameras · ${periodLabel()}`);
    eventGraph = availableHours.map((hour) => ({
      hour, active: snapshots.get(hour).active.size, started: snapshots.get(hour).started.size,
    }));
    const rows = [...eventSnapshot.byCamera.values()].sort((a, b) => b.active.size - a.active.size
      || b.started.size - a.started.size || b.density - a.density || Number(a.camera) - Number(b.camera));
    statCards('event-stats', [['Distinct active events', eventSnapshot.active.size], ['Distinct new events', eventSnapshot.started.size],
      ['Cameras with active events', rows.filter((row) => row.active.size > 0).length]]);
    function typeLabels(codes) {
      if (!codes.size) return '—';
      const text = element('span');
      const sorted = [...codes].sort((a, b) => Number(a) - Number(b));
      text.textContent = sorted.map((code) => typeNames[code] ? `${typeNames[code][0]} (${code})` : `Type ${code}`).join(', ');
      text.title = sorted.map((code) => typeNames[code]?.[1]).filter(Boolean).join(', ');
      return text;
    }
    pushRow('event-table', rows.length ? rows.map((row) => ({ cells: [
      tableLink(`CCTV ${row.camera}`, () => openCamera(row.camera)), row.active.size, row.started.size,
      typeLabels(row.types), display(row.density, kdeNumber),
    ], highlighted: row.camera === state.camera })) : [{ cells: ['No observed camera-hours'] }]);
    drawEventChart();
  }
  eventChart.addEventListener('click', (event) => {
    if (!eventPlot) return;
    const coordinate = event.clientX - eventChart.getBoundingClientRect().left;
    const closest = Math.round((coordinate - eventPlot.left) / eventPlot.segment);
    if (availableHours[closest]) {
      stopPlayback();
      selectHourlyHour(availableHours[closest]);
    }
  });
  new ResizeObserver(drawEventChart).observe(eventChart);

  const hourlyViews = {
    traffic: { prefix: 'traffic', chart: trafficChart, prepare: prepareTraffic, render: renderTraffic },
    events: { prefix: 'event', chart: eventChart, prepare: prepareEvents, render: renderEvents },
  };

  async function updateHourlyView(view) {
    const request = ++hourlyRequest;
    const panel = hourlyViews[view];
    const period = state.hourlyPeriod;
    byId(`${panel.prefix}-date`).value = period;
    byId(`${panel.prefix}-hour`).value = state.hourlyHour;
    let data = hourlyData.get(view);
    if (data?.period !== period) {
      const keys = periodDays(period).map((day) => `${view}/${day}`);
      try {
        if (keys.some((key) => !content[key])) {
          trafficSnapshot = eventSnapshot = null;
          trafficPoints = eventGraph = [];
          eventPlot = undefined;
          clearDataset(panel.prefix, panel.chart, `Loading hourly ${view}…`);
          syncPlayback();
          updateMap();
          await Promise.all(keys.map((key) => content[key] ?? loadData(key)));
        }
        if (request !== hourlyRequest || state.view !== view) return;
        data = { period, ...panel.prepare(keys.map((key) => content[key])) };
        hourlyData.set(view, data);
      } catch {
        if (request === hourlyRequest && state.view === view) {
          clearDataset(panel.prefix, panel.chart, `Hourly ${view} could not be loaded.`);
        }
        return;
      }
    }
    panel.render(data);
    syncPlayback();
    updateMap();
  }

  for (const { prefix } of Object.values(hourlyViews)) {
    byId(`${prefix}-date`).addEventListener('change', (event) => {
      stopPlayback();
      state.hourlyPeriod = event.target.value;
      updateHourlyView(state.view);
    });
    byId(`${prefix}-hour`).addEventListener('change', (event) => {
      stopPlayback();
      selectHourlyHour(event.target.value);
    });
  }

  playbackSlider.addEventListener('input', () => {
    const hour = playbackHours()[Number(playbackSlider.value)];
    if (hour) {
      stopPlayback();
      selectHourlyHour(hour);
    }
  });
  byId('hour-play').addEventListener('click', () => {
    if (playbackTimer) { stopPlayback(); return; }
    const hours = playbackHours();
    if (hours.length < 2) return;
    if (!hours.includes(state.hourlyHour) || state.hourlyHour === hours.at(-1)) selectHourlyHour(hours[0]);
    playbackTimer = setInterval(() => {
      const next = hours[hours.indexOf(state.hourlyHour) + 1];
      if (next) selectHourlyHour(next);
      if (!next || next === hours.at(-1)) stopPlayback();
    }, 800);
    syncPlayback();
  });
  document.addEventListener('visibilitychange', () => { if (document.hidden) stopPlayback(); });

  window.addEventListener('hashchange', () => showView(true));
  showView();
}
