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
  const mainViews = ['watch', 'frames', 'traffic', 'cameras', 'events'];
  const WHOLE_DAY = 'whole-day';
  const firstDay = availableDays.includes('2026-08-28') ? '2026-08-28' : availableDays[0];
  const firstHour = availableHours.includes('17') ? '17' : availableHours[0];
  const groups = new Map([['all', 'All days'], ['weekday', 'Weekday'], ['weekend', 'Weekend']]);
  const weekendDays = new Set(availableDays.filter((day) => [0, 6].includes(new Date(`${day}T00:00:00Z`).getUTCDay())));
  const state = {
    camera: [...cameras].sort((a,b) => b.watchScore-a.watchScore)[0].id,
    day: firstDay, hour: firstHour, hourlyPeriod: firstDay, hourlyHour: firstHour,
    view: 'frames', trafficCamera: 'all', cluster: 'all', query: '', capture: 0,
    roadMetric: 'cluster', eventMetric: 'kde', cameraChartMode: 'pca',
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
    return mainViews.includes(id) ? id : 'watch';
  }

  const ranked = [...cameras].sort((a,b) => b.watchScore - a.watchScore);
  let watchCameras = ranked;
  const fmt = value => value == null ? '—' : Number(value.toFixed(2)).toString();
  function updateWatch() {
    const priority = byId('watch-priority').value;
    watchCameras = ranked.filter(c => priority === 'all' || c.watchBand === priority);
    if (!watchCameras.some(c => c.id === state.camera) && watchCameras.length) state.camera = watchCameras[0].id;
    choices('map-camera', watchCameras.map(c => [c.id, cameraLabel(c)]), state.camera);
    setText('watch-total', ranked.length);
    statCards('watch-stats', ['high','medium','low'].map(b => [b[0].toUpperCase()+b.slice(1)+' priority', ranked.filter(c => c.watchBand === b).length]));
    const camera = cameraById.get(state.camera);
    const w = camera.watch;
    setText('watch-camera', 'Score breakdown · CCTV ' + camera.id);
    setText('watch-location', camera.location);
    const box = byId('watch-breakdown');
    const badge = element('div');
    badge.style.cssText = 'display:flex;align-items:center;gap:5px;background:#f1f4fa;border-radius:8px;padding:14px;margin:10px 0 16px';
    const number = element('strong', fmt(w.score));
    number.style.fontSize = '2rem';
    const band = element('strong',w.band[0].toUpperCase()+w.band.slice(1));
    band.style.cssText = 'margin-left:auto;text-transform:capitalize;color:'+({high:'#ad273c',medium:'#865914',low:'#26724f'}[w.band]);
    badge.append(number,' / 100',band);
    box.replaceChildren(badge);
    const factors = [
      ['crash_history','Crash history', `${w.crashes} distinct reports in the preceding 90 days within 500 m.`],
      ['traffic','Observed traffic', `${fmt(w.vehicles)} vehicles per usable frame on a typical day · ${fmt(w.cars)} cars and ${fmt(w.trucks)} trucks per usable frame · ${fmt(w.truckShare == null ? null : 100*w.truckShare)}% truck share.`],
      ['road_layout','Road layout', `${fmt(w.intersectionDensity)} intersections/km² · ${fmt(w.roadDensity)} km of road/km² · road-class entropy ${fmt(w.roadClassEntropy)} within ${w.roadRadius} m.`],
      ['road_restriction','Road restrictions', `${w.restrictionHours} of ${w.observedHours} observed camera-hours affected by ${w.restrictions} construction, closure or diversion report(s). ${w.construction} classified as construction.`]
    ];
    for (const [key, label, description] of factors) {
      const f = w.factors[key];
      const row = element('div');
      const title = element('strong',label);
      const points = element('strong',fmt(f.points)+' / '+fmt(f.weight)+' pts');
      points.style.cssText = 'float:right;color:#3158ad';
      const bar = element('div');
      bar.style.cssText = 'height:6px;background:#e5eaf1;border-radius:4px;overflow:hidden';
      const fill = element('div');
      fill.style.cssText = 'height:100%;background:#496ad2;width:'+Math.min(100,100*(f.points||0)/(f.weight||1))+'%';
      bar.append(fill);
      const desc = element('p',description);
      desc.style.cssText = 'margin:5px 0 14px;color:#556477';
      row.append(title,points,bar,desc); box.append(row);
    }
    box.append(element('p', `${w.usableFrames} usable frames · ${w.coverage}% factor coverage. Points shown are each factor’s contribution to the total score.`));
    pushRow('watch-ranking', watchCameras.map(c => ({
      highlighted: c.id === camera.id,
      cells: [tableLink('CCTV ' + c.id, () => selectMapCamera(c.id)), c.location, c.watchScore, c.watchBand]
    })));
    updateMap();
  }

  byId('watch-priority').addEventListener('change',updateWatch);
  function showView(scroll = false) {
    stopPlayback();
    stopFrameTimelapse();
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
    if (state.view !== 'watch') choices('map-camera',cameraOptions,state.camera);
    for (const link of document.querySelectorAll('.tabs a')) {
      if (link.hash === `#${state.view}`) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    }
    if (scroll) window.scrollTo(0, 0);
    if (state.view === 'frames') updateFrames();
    if (state.view === 'watch') updateWatch();
    if (state.view === 'cameras') updateCameras();
    if (isHourly()) updateHourlyView(state.view);
  }

  const dayOptions = availableDays.map((day) => [day, displayDay(day)]);
  const hourOptions = availableHours.map((hour) => [hour, timeLabel(hour)]);
  const cameraOptions = cameras.map((camera) => [camera.id, cameraLabel(camera)]);
  choices('map-camera', cameraOptions, state.camera);
  choices('frame-date', dayOptions, state.day);
  choices('frame-hour', hourOptions, state.hour);
  for (const prefix of ['traffic', 'event']) {
    choices(`${prefix}-date`, [...groups, ...dayOptions], state.hourlyPeriod);
    choices(`${prefix}-hour`, [[WHOLE_DAY, 'Whole day'], ...hourOptions], state.hourlyHour);
  }
  choices('traffic-camera', [['all', 'All cameras'], ...cameraOptions], state.trafficCamera);
  const clusterOptions = [...new Map(cameras.filter((camera) => camera.cluster).map((camera) => [camera.cluster, camera.peak]))]
    .sort(([a], [b]) => Number(a) - Number(b));
  choices('cluster-filter', [['all', 'All clusters'], ...clusterOptions.map(([id, peak]) => [id, `Cluster ${id} · ${peak} peak`])], 'all');
  const roadProfileNames = {
    1: 'Widely spaced junctions',
    2: 'Moderate junction density, fewer dead ends',
    3: 'Many junctions and dead ends',
    4: 'Dense junctions, more district crossroads'
  };
  const roadProfileLabel = id => roadProfileNames[id] ? `R${id} · ${roadProfileNames[id]}` : 'Road profile unavailable';
  const intersectionClusterOptions = [...new Set(cameras.map((camera) => camera.intersectionCluster).filter(Boolean))]
    .sort((a, b) => Number(a) - Number(b));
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
  const kdeScale = 1000000 / (2 * Math.PI * 500 ** 2);
  const kdeStops = [
    [0.02, [36, 119, 232]], [0.15, [57, 201, 224]], [0.33, [103, 240, 179]],
    [0.55, [248, 218, 88]], [0.8, [248, 140, 53]], [1.25, [232, 71, 69]],
  ];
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
  let heatLocations = [];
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

  function drawEventHeat(ctx, width, height, scale, middleX, middleY) {
    if (!heatLocations.length) return;
    const columns = Math.ceil(Math.min(360, width / 2));
    const rows = Math.ceil(height * columns / width);
    const gridScale = columns / width;
    const sigma = 500 * scale * gridScale / (6371000 * Math.PI / 180);
    const sigmaX = sigma * longitudeScale / kdeLongitudeScale;
    const sigmaY = sigma * rows / height / gridScale;
    const values = new Float32Array(columns * rows);
    for (const [lon, lat, weight] of heatLocations) {
      const [x, y] = projectPoint(lon, lat);
      const centerX = (middleX + x * scale) * gridScale;
      const centerY = (middleY + y * scale) * rows / height;
      for (let row = Math.max(0, Math.floor(centerY - 4 * sigmaY)); row < Math.min(rows, Math.ceil(centerY + 4 * sigmaY)); row++) {
        const dy = (row + .5 - centerY) / sigmaY;
        for (let col = Math.max(0, Math.floor(centerX - 4 * sigmaX)); col < Math.min(columns, Math.ceil(centerX + 4 * sigmaX)); col++) {
          const dx = (col + .5 - centerX) / sigmaX;
          values[row * columns + col] += (state.view === "watch" ? weight : 1) * kdeScale * Math.exp(-.5 * (dx * dx + dy * dy));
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
      drawEventHeat(ctx, width, height, scale, middleX, middleY);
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
    if (state.view === 'cameras') {
      choices('map-metric', [['intersections', 'Intersection density'], ['cluster', 'Traffic cluster'],
        ['intersectionCluster', 'RoadDNA intersection cluster'], ['study', 'Study event density']], state.roadMetric);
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

  function updateMap() {
    const scope = state.view;
    const when = isHourly() ? hourlySelectionLabel() : `${displayDay(state.day)} · ${timeLabel(state.hour)} Bangkok time`;
    const mode = scope === 'cameras' ? state.roadMetric : scope === 'events' ? state.eventMetric : scope;
    const scale = markerScales[mode];
    const coverage = scope === 'frames' ? frameCoverage[dayHour()] : null;
    const shown = scope === 'cameras' ? filteredCameras : scope === 'watch' ? watchCameras : cameras;
    const oldHeat = heatLocations;
    heatLocations = mode === 'watch' ? shown.map(c => [c.lon,c.lat,c.watchScore/100]) : mode === 'kde' ? eventSnapshot?.locations ?? [] : [];
    const paintHeat = oldHeat.length > 0 || heatLocations.length > 0;
    const legends = [];
    let title;
    let summary;

    if (scope === 'watch') {
      title = 'Accident watch hotspots';
      summary = `${shown.length} of ${cameras.length} camera locations · 500 m score-weighted KDE · 25 Aug–31 Aug 2026`;
    } else if (scope === 'frames') {
      title = 'Frame coverage';
      summary = `${when} · ${(coverage || []).filter(Boolean).length} cameras with frames`;
    } else if (scope === 'traffic') {
      title = 'Traffic by camera';
      const withFrames = trafficSnapshot ? [...trafficSnapshot.values()].filter((value) => value.usable > 0).length : null;
      summary = withFrames == null ? when : `${when} · ${withFrames} cameras with usable frames`;
    } else if (scope === 'cameras') {
      title = { intersections: 'Intersection density', cluster: 'Traffic clusters',
        intersectionCluster: 'RoadDNA intersection clusters', study: 'Study event density' }[mode];
      summary = mode === 'study' ? `${shown.length} cameras · 500 m KDE for new reports across the archive`
        : mode === 'cluster' ? `${shown.length} cameras · Groups based on typical hourly traffic`
          : mode === 'intersectionCluster'
            ? `${shown.length} cameras · Groups combine local OSM road features with district RoadDNA profiles`
            : `${shown.length} cameras · OpenStreetMap features within ${cameras[0].radius} m`;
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
      if (mode === 'watch') {
        value = camera.watchScore;
        label = value == null ? 'No score' : `${value}/100 · ${camera.watchBand}`;
      } else if (mode === 'frames') {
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
      } else if (mode === 'intersectionCluster') {
        value = camera.intersectionCluster;
        const roadDna = camera.dnaArchetype ? ` · ${camera.dnaArchetype} ${display(camera.dnaShare)}%` : '';
        label = value ? `${roadProfileLabel(value)} · ${camera.district || 'district unavailable'}${roadDna}` : 'RoadDNA cluster unavailable';
      } else if (mode === 'study') {
        value = camera.studyKde;
        label = `${display(value)} new events/km² · archive`;
      } else if (mode === 'active') {
        value = row?.active.size;
        label = value == null ? 'No camera-hour record' : `${value} active ${value === 1 ? 'event' : 'events'}`;
      } else {
        label = row ? `${display(row.density, kdeNumber)} new events/km² at this camera` : 'No camera-hour record';
      }
      const bucket = scale && value != null ? scale.thresholds.filter((threshold) => value >= threshold).length : -1;
      const color = mode === 'watch' ? '#bedce7' : (mode === 'cluster' || mode === 'intersectionCluster') && value
        ? clusterColor(value) : mode === 'kde' ? '#bedce7' : scale?.colors[bucket] || noValue;
      mapMarks.set(camera.id, { label, color, size: bucket < 0 ? 7 : 8 + 2 * bucket });
    }

    if (scale) {
      legends.push(mapLegendItem(scale.unit), ...scale.labels.map((label, index) => mapLegendItem(label, scale.colors[index])));
      if (mode !== 'frames') legends.push(mapLegendItem('No data', noValue));
    } else if (mode === 'cluster') {
      for (const [id, peak] of clusterOptions) legends.push(mapLegendItem(`Cluster ${id} · ${peak} peak`, clusterColor(id)));
    } else if (mode === 'intersectionCluster') {
      for (const id of intersectionClusterOptions) legends.push(mapLegendItem(roadProfileLabel(id), clusterColor(id)));
      legends.push(mapLegendItem('No district profile', noValue));
    } else {
      const gradient = element('i', null, 'gradient');
      gradient.style.background = `linear-gradient(to right, ${kdeStops.map(([, rgb]) => `rgb(${rgb.join(',')})`).join(',')})`;
      const key = element('span');
      key.append('0.02', gradient, mode === 'watch' ? '1.25+ score-weighted cameras/km²' : '1.25+ new events/km²');
      legends.push(key, mapLegendItem(mode === 'watch' ? 'Scored CCTV locations' : 'CCTV locations', '#bedce7'));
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
    else if (state.view === 'watch') updateWatch();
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
  const frameImage = byId('frame-image');
  const imageInput = byId('image-folder');
  const framePlayButton = byId('frame-play');
  const frameIntervalMs = 800;
  let framePlaybackRun = null;

  function syncFramePlayButton() {
    framePlayButton.disabled = frameRows.length < 2;
    framePlayButton.textContent = framePlaybackRun ? 'Pause timelapse' : 'Play timelapse';
  }

  function stopFrameTimelapse() {
    framePlaybackRun = null;
    syncFramePlayButton();
  }

  framePlayButton.addEventListener('click', async () => {
    if (framePlaybackRun) {
      stopFrameTimelapse();
      return;
    }
    if (frameRows.length < 2) return;

    const run = Symbol();
    framePlaybackRun = run;
    syncFramePlayButton();
    const start = state.capture === frameRows.length - 1 ? 0 : state.capture;
    try {
      for (let index = start; framePlaybackRun === run && index < frameRows.length; index++) {
        await chooseCapture(index);
        if (framePlaybackRun !== run || index === frameRows.length - 1) break;
        await new Promise(resolve => setTimeout(resolve, frameIntervalMs));
      }
    } finally {
      if (framePlaybackRun === run) stopFrameTimelapse();
    }
  });
  byId('attach-images').hidden = local;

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
    setText('frame-status', 'Loading original frame');
    setText('frame-help', '');
    let source;
    const file = localFiles.get(framePath.split('/').at(-1));
    if (file) {
      blobUrl = URL.createObjectURL(file);
      source = blobUrl;
    } else if (window.loadCctvFrame) {
      const image = await window.loadCctvFrame(framePath);
      if (token !== previewToken) return;
      if (!image) {
        setText('frame-status', 'Image missing from the local CCTV folder');
        setText('frame-help', 'Check cctv_images or attach the folder containing this capture.');
        return;
      }
      blobUrl = URL.createObjectURL(image);
      source = blobUrl;
    } else if (local) {
      source = new URL('../../' + framePath.split('/').map(encodeURIComponent).join('/'), location.href).href;
    } else {
      setText('frame-status', localFiles.size ? 'Frame missing from attached folder' : 'Original image is on your device');
      setText('frame-help', 'Attach the cctv_images folder to preview and open this capture.');
      return;
    }
    const capture = `${state.day} ${state.hour}:${row[0]}`;
    const label = `CCTV ${state.camera}, ${capture} Bangkok time`;
    const loaded = await new Promise(resolve => {
      const pending = new Image();
      pending.onload = () => resolve(true);
      pending.onerror = () => resolve(false);
      pending.src = source;
    });
    if (token !== previewToken) return;
    if (!loaded) {
      setText('frame-status', 'Original image could not be opened');
      setText('frame-help', 'Check that the indexed image file is available at the saved path.');
      return;
    }
    frameImage.alt = label;
    frameImage.src = source;
    frameImage.hidden = false;
    byId('frame-placeholder').hidden = true;
    original.href = source;
    original.hidden = false;
  }

  async function updateFrames() {
    stopFrameTimelapse();
    const request = ++frameRequest;
    const camera = cameraById.get(state.camera);
    byId('frame-date').value = state.day;
    byId('frame-hour').value = state.hour;
    setText('frame-camera-id', `CCTV ${camera.id}`);
    setText('frame-camera-title', camera.name);
    setText('timeline-date', `CCTV ${camera.id} · ${displayDay(state.day)}`);
    revealCamera();
    updateMap();
    if (local) showMessage('');
    const path = `frames/${camera.id}`;
    if (!content[path]) {
      frameRows = [];
      syncFramePlayButton();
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
    framePrefixes = cameraFrames.prefixes;
    frameRows = cameraFrames.groups[dayHour()] || [];
    syncFramePlayButton();
    setText('capture-count', `${frameRows.length} ${frameRows.length === 1 ? 'frame' : 'frames'}`);
    byId('captures').replaceChildren(...frameRows.map((frame, index) => {
      const button = element('button', `${state.hour}:${frame[0]}`);
      button.type = 'button';
      button.addEventListener('click', () => {
        stopFrameTimelapse();
        chooseCapture(index);
      });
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
    chooseCapture(Math.max(0, firstUsable));
  }

  byId('attach-images').addEventListener('click', () => imageInput.click());
  imageInput.addEventListener('change', () => {
    if (!imageInput.files.length) return;
    stopFrameTimelapse();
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
  byId('frame-hour').addEventListener('change', (event) => setHour(event.target.value, updateFrames));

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
    { key: 'mean', label: 'All vehicles', color: '#2451d7' },
    { key: 'cars', label: 'Cars', color: '#d98b73' },
    { key: 'motorcycles', label: 'Motorcycles', color: '#319587' },
    { key: 'trucks', label: 'Trucks', color: '#a185c9' }
  ];
  const vehicleTypes = trafficSeries.slice(1);

  function prepareTraffic(datasets) {
    const snapshots = new Map([WHOLE_DAY, ...availableHours].map((hour) => [hour, new Map()]));
    for (const rows of datasets) {
      for (const [camera, timestamp, count, usable, mean, , , , cars, motorcycles, , trucks] of rows) {
        for (const hour of [WHOLE_DAY, timestamp.slice(-2)]) {
          const snapshot = snapshots.get(hour);
          if (!snapshot.has(camera)) snapshot.set(camera, { count: 0, usable: 0, vehicles: 0 });
          const totals = snapshot.get(camera);
          totals.count += count;
          totals.usable += usable;
          totals.vehicles += (mean ?? 0) * usable;
          const means = { cars, motorcycles, trucks };
          for (const { key } of vehicleTypes) {
            if (!Number.isFinite(means[key]) || !usable) continue;
            totals[key] ??= { count: 0, usable: 0 };
            totals[key].count += means[key] * usable;
            totals[key].usable += usable;
          }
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
    const point = { hour, cameras: rows.length, count, usable, mean };
    for (const { key } of vehicleTypes) {
      const classUsable = rows.reduce((sum, row) => sum + (row[key]?.usable ?? 0), 0);
      const classCount = rows.reduce((sum, row) => sum + (row[key]?.count ?? 0), 0);
      point[key] = classUsable ? classCount / classUsable : null;
    }
    return point;
  }

  const trafficChart = byId('traffic-chart');
  let trafficPoints = [];
  function drawTraffic() {
    if (!trafficChart.clientWidth || !trafficPoints.length) return;
    const ceiling = Math.max(4, Math.ceil(Math.max(...trafficPoints.map((point) => point.mean ?? 0)) / 4) * 4);
    const plot = plotArea(trafficChart, ceiling, trafficPoints.length);
    labelHours(plot);
    const { ctx, xAt, yAt } = plot;
    const selected = availableHours.indexOf(state.hourlyHour);
    if (selected >= 0) {
      const band = Math.max(6, plot.segment * .64);
      ctx.fillStyle = '#e7eeff';
      ctx.fillRect(xAt(selected) - band / 2, plot.top, band, plot.bottom - plot.top);
    }
    for (const { key, color } of trafficSeries) {
      ctx.strokeStyle = ctx.fillStyle = color;
      ctx.lineWidth = key === 'mean' ? 2.6 : 2.2;
      ctx.beginPath();
      let continued = false;
      trafficPoints.forEach((point, index) => {
        if (point[key] == null) { continued = false; return; }
        if (continued) ctx.lineTo(xAt(index), yAt(point[key]));
        else ctx.moveTo(xAt(index), yAt(point[key]));
        continued = true;
      });
      ctx.stroke();
      trafficPoints.forEach((point, index) => {
        if (point[key] == null) return;
        ctx.beginPath();
        ctx.arc(xAt(index), yAt(point[key]), key === 'mean' ? 3.7 : 2.8, 0, Math.PI * 2);
        ctx.fill();
      });
    }
  }

  function renderTraffic({ snapshots }) {
    byId('traffic-camera').value = state.trafficCamera;
    trafficSnapshot = snapshots.get(state.hourlyHour);
    trafficPoints = availableHours.map((hour) => trafficFor(snapshots, hour));
    const { count, usable, mean } = trafficFor(snapshots, state.hourlyHour);
    const trafficCamera = state.trafficCamera === 'all' ? 'All cameras' : cameraLabel(cameraById.get(state.trafficCamera));
    statCards('traffic-stats', [['Captured frames', display(count, whole)], ['Usable frames', display(usable, whole)], ['Mean per usable frame', display(mean)]]);
    setText('traffic-caption', `${trafficCamera} · ${periodLabel()}`);
    byId('traffic-legend').replaceChildren(
      ...trafficSeries.map(({ label, color }) => mapLegendItem(label, color))
    );
    pushRow('traffic-table', trafficPoints.map((point) => ({ cells: [
      tableLink(timeLabel(point.hour), () => openCamera(state.trafficCamera === 'all' ? state.camera : state.trafficCamera, point.hour)),
      point.cameras, display(point.count, whole), display(point.usable, whole),
      ...trafficSeries.map(({ key }) => display(point[key])),
    ], highlighted: point.hour === state.hourlyHour })));
    drawTraffic();
  }
  byId('traffic-camera').addEventListener('change', (event) => {
    if (event.target.value === 'all') { state.trafficCamera = 'all'; updateHourlyView('traffic'); }
    else selectMapCamera(event.target.value);
  });
  new ResizeObserver(drawTraffic).observe(trafficChart);


  const clusterColors = ['#3158d5', '#c96328', '#177f70', '#7b49aa'];
  const clusterColor = (id) => id ? clusterColors[(Number(id) - 1) % clusterColors.length] : noValue;
  let filteredCameras = cameras;
  function renderRoadDetails(camera) {
    const panel = byId('road-details');
    panel.replaceChildren();
    setText('road-title', camera ? `CCTV ${camera.id} · Road structure` : 'Camera road structure');
    setText('road-location', camera ? [camera.location, camera.district].filter(Boolean).join(' · ') : 'No matching cameras');
    if (!camera) return;
    const section = (heading, rows) => {
      const table = document.createElement('table');
      for (const [label, value, unit = ''] of rows) {
        const row = table.insertRow();
        row.insertCell().textContent = label;
        row.insertCell().textContent = value == null ? '—' : (typeof value === 'number' ? value.toLocaleString(undefined, {maximumFractionDigits: 2}) : value) + unit;
      }
      panel.append(element('h3', heading), table);
    };
    section(`OpenStreetMap · within ${camera.radius} m`, [
      ['Intersections', camera.intersections], ['Intersection density', camera.density, ' /km²'],
      ['Dead ends', camera.deadEndCount], ['Dead-end ratio', camera.deadEnds == null ? null : camera.deadEnds * 100, '%'],
      ['Mean streets per node', camera.meanStreets], ['Total road length', camera.length, ' km'],
      ['Road length density', camera.lengthDensity, ' km/km²'], ['Road classes', camera.classes],
      ['Road class entropy', camera.classEntropy], ['Road profile', roadProfileLabel(camera.intersectionCluster)]
    ]);
    section(`Landometer RoadDNA · ${camera.district || 'district'}`, [
      ['Dominant road type', camera.dnaArchetype], ['Share of dominant type', camera.dnaShare, '%'],
      ['District dead-end ratio', camera.dnaDeadEnds, '%'], ['District intersection density', camera.dnaIntersectionDensity, ' /km²'],
      ['District four-way intersections', camera.dnaFourWay, '%']
    ]);
  }

  function updateCameras() {
    const query = state.query.trim().toLocaleLowerCase();
    filteredCameras = cameras.filter((camera) => (state.cluster === 'all' || camera.cluster === state.cluster)
      && `${camera.id} ${camera.name} ${camera.location}`.toLocaleLowerCase().includes(query));
    const selected = filteredCameras.find(camera => camera.id === state.camera) || filteredCameras[0];
    if (selected) state.camera = selected.id;
    renderRoadDetails(selected);
    setText('camera-records', filteredCameras.length);
    pushRow('camera-table', filteredCameras.length ? filteredCameras.map((camera) => ({
      highlighted: camera.id === state.camera,
      cells: [tableLink(`CCTV ${camera.id}`, () => selectMapCamera(camera.id)),
        `${camera.name}${camera.district ? ` · ${camera.district}` : ''}`,
        `${camera.cluster ? `T${camera.cluster} · ${camera.peak}` : 'T—'} · ${roadProfileLabel(camera.intersectionCluster)}${camera.dnaArchetype ? ` · ${camera.dnaArchetype} ${display(camera.dnaShare)}%` : ''}`,
        camera.intersections, camera.length == null ? '—' : `${display(camera.length)} km`,
        `${camera.deadEnds == null ? '—' : `${display(camera.deadEnds * 100)}%`} · ${camera.watchScore == null ? 'index —' : `index ${display(camera.watchScore)}/100 ${camera.watchBand || ''}`}`],
    })) : [{ cells: ['No matching cameras'] }]);

    updateMap();
  }
  byId('cluster-filter').addEventListener('change', (event) => { state.cluster = event.target.value; updateCameras(); });
  byId('camera-search').addEventListener('input', (event) => { state.query = event.target.value; updateCameras(); });
  const eventChart = byId('event-chart');
  let eventGraph = [];
  let eventPlot;

  function prepareEvents(datasets) {
    const snapshots = new Map([WHOLE_DAY, ...availableHours].map((hour) => [hour, {
      byCamera: new Map(), active: new Set(), started: new Set(), locations: [],
    }]));
    const coveredHours = new Set();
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
    return { snapshots, hours: availableHours.filter((hour) => coveredHours.has(hour)) };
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

  function renderEvents({ snapshots }) {
    eventSnapshot = snapshots.get(state.hourlyHour);
    setText('event-caption', `Distinct event IDs across cameras · ${periodLabel()}`);
    eventGraph = availableHours.map((hour) => ({
      hour, active: snapshots.get(hour).active.size, started: snapshots.get(hour).started.size,
    }));
    const rows = [...eventSnapshot.byCamera.values()].sort((a, b) => b.active.size - a.active.size
      || b.started.size - a.started.size || b.density - a.density || Number(a.camera) - Number(b.camera));
    statCards('event-stats', [['Distinct active events', eventSnapshot.active.size], ['Distinct new events', eventSnapshot.started.size],
      ['Cameras with active events', rows.filter((row) => row.active.size > 0).length]]);
    pushRow('event-table', rows.length ? rows.map((row) => ({ cells: [
      tableLink(`CCTV ${row.camera}`, () => openCamera(row.camera)), row.active.size, row.started.size,
      [...row.types].sort((a, b) => Number(a) - Number(b)).join(', ') || '—', display(row.density, kdeNumber),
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
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      stopPlayback();
      stopFrameTimelapse();
    }
  });

  window.addEventListener('hashchange', () => showView(true));
  showView();
}
