'use strict';

/**
 * PixelForge Studio - editor application.
 *
 * Rendering model (keeps preview and export identical):
 *   - `baseCanvas` holds the committed image pixels.
 *   - Adjustment sliders are non-destructive: the preview canvas and the
 *     PNG export both draw `baseCanvas` through ctx.filter built by
 *     PixelForgeFilters.buildFilterString().
 *   - Destructive operations (brush, eraser, text, rotate, flip, crop)
 *     first "bake" the current adjustments into a copy of the base, apply
 *     the operation to that copy, then reset the sliders. What you saw is
 *     exactly what gets committed.
 *   - Every committed step pushes a snapshot { label, dataUrl,
 *     adjustments } onto a HistoryStack, powering undo/redo and the
 *     clickable history panel.
 */
(function () {
  const F = window.PixelForgeFilters;

  const MAX_DIMENSION = 2000; // cap very large uploads for smooth editing
  const SLIDERS = [
    { key: 'brightness', label: 'Brightness', min: 0, max: 200, step: 1, unit: '%' },
    { key: 'contrast', label: 'Contrast', min: 0, max: 200, step: 1, unit: '%' },
    { key: 'saturation', label: 'Saturation', min: 0, max: 300, step: 1, unit: '%' },
    { key: 'blur', label: 'Blur', min: 0, max: 20, step: 0.5, unit: 'px' },
    { key: 'grayscale', label: 'Grayscale', min: 0, max: 100, step: 1, unit: '%' },
    { key: 'sepia', label: 'Sepia', min: 0, max: 100, step: 1, unit: '%' },
    { key: 'invert', label: 'Invert', min: 0, max: 100, step: 1, unit: '%' },
    { key: 'hue', label: 'Hue rotate', min: -180, max: 180, step: 1, unit: '°' },
  ];
  const TOOL_LABELS = {
    select: 'Move tool',
    brush: 'Brush tool',
    eraser: 'Eraser tool',
    text: 'Text tool - click the canvas to place text',
  };

  const $ = (id) => document.getElementById(id);
  const canvas = $('editorCanvas');
  const ctx = canvas.getContext('2d');
  const canvasScroll = $('canvasScroll');
  const fileInput = $('fileInput');
  const statusMessage = $('statusMessage');
  const imageInfo = $('imageInfo');
  const historyList = $('historyList');

  let baseCanvas = null; // committed pixels, without pending adjustments
  let originalCanvas = null; // as first opened, for Reset
  let imageName = 'Sample artwork';
  let adjustments = { ...F.DEFAULT_ADJUSTMENTS };
  let currentTool = 'select';
  let zoom = null; // null = fit to stage, otherwise a scale factor
  const history = new F.HistoryStack(25);

  // Transient interaction state.
  let strokeCanvas = null; // baked copy being painted on
  let lastPoint = null;
  let panStart = null;
  let textPreviewPos = null;
  let textPreviewVisible = false;
  let restoreSequence = 0;

  /* ---------------- Canvas helpers ---------------- */

  function createCanvas(width, height) {
    const element = document.createElement('canvas');
    element.width = Math.max(1, Math.round(width));
    element.height = Math.max(1, Math.round(height));
    return element;
  }

  function cloneCanvas(source) {
    const copy = createCanvas(source.width, source.height);
    copy.getContext('2d').drawImage(source, 0, 0);
    return copy;
  }

  /** Copy of the base with the current adjustments applied. */
  function bakeCanvas() {
    const baked = createCanvas(baseCanvas.width, baseCanvas.height);
    const bakedCtx = baked.getContext('2d');
    bakedCtx.filter = F.buildFilterString(adjustments);
    bakedCtx.drawImage(baseCanvas, 0, 0);
    return baked;
  }

  function drawText(targetCtx, position) {
    const text = $('textInput').value.trim();
    if (!text) return;
    const size = Number($('textSize').value);
    const lines = text.split('\n');
    targetCtx.save();
    targetCtx.font = `700 ${size}px ${$('fontFamily').value}`;
    targetCtx.fillStyle = $('textColor').value;
    targetCtx.textAlign = 'center';
    targetCtx.textBaseline = 'middle';
    targetCtx.shadowColor = 'rgba(0, 0, 0, 0.45)';
    targetCtx.shadowBlur = Math.max(2, size / 14);
    targetCtx.shadowOffsetY = Math.max(1, size / 30);
    lines.forEach((line, index) => {
      const offset = (index - (lines.length - 1) / 2) * size * 1.18;
      targetCtx.fillText(line, position.x, position.y + offset);
    });
    targetCtx.restore();
  }

  function render() {
    if (!baseCanvas) return;
    if (canvas.width !== baseCanvas.width) canvas.width = baseCanvas.width;
    if (canvas.height !== baseCanvas.height) canvas.height = baseCanvas.height;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (strokeCanvas) {
      // Painting on an already-baked copy: draw it unfiltered.
      ctx.filter = 'none';
      ctx.drawImage(strokeCanvas, 0, 0);
    } else {
      ctx.filter = F.buildFilterString(adjustments);
      ctx.drawImage(baseCanvas, 0, 0);
      ctx.filter = 'none';
      if (currentTool === 'text' && textPreviewVisible && textPreviewPos) {
        drawText(ctx, textPreviewPos);
      }
    }
    applyZoom();
    imageInfo.textContent =
      `${imageName} · ${baseCanvas.width} × ${baseCanvas.height}px`;
  }

  function applyZoom() {
    if (zoom === null) {
      canvas.classList.remove('is-zoomed');
      canvas.style.width = '';
      canvas.style.height = '';
      $('zoomLabel').textContent = 'Fit';
    } else {
      canvas.classList.add('is-zoomed');
      canvas.style.width = `${Math.round(baseCanvas.width * zoom)}px`;
      canvas.style.height = 'auto';
      $('zoomLabel').textContent = `${Math.round(zoom * 100)}%`;
    }
  }

  function displayedScale() {
    return canvas.getBoundingClientRect().width / baseCanvas.width || 1;
  }

  function setStatus(message) {
    statusMessage.textContent = message;
  }

  /* ---------------- History ---------------- */

  function pushHistory(label) {
    const snapshot = {
      label,
      dataUrl: baseCanvas.toDataURL('image/png'),
      adjustments: { ...adjustments },
    };
    const current = history.current();
    if (
      current &&
      current.dataUrl === snapshot.dataUrl &&
      JSON.stringify(current.adjustments) === JSON.stringify(snapshot.adjustments)
    ) {
      return; // nothing actually changed
    }
    history.push(snapshot);
    updateHistoryUI();
  }

  function updateHistoryUI() {
    $('undoBtn').disabled = !history.canUndo();
    $('redoBtn').disabled = !history.canRedo();
    historyList.innerHTML = '';
    history.labels().forEach((label, index) => {
      const item = document.createElement('li');
      item.textContent = `${index + 1}. ${label}`;
      if (index === history.index) item.className = 'is-current';
      else if (index > history.index) item.className = 'is-future';
      item.title = 'Jump to this step';
      item.addEventListener('click', () => {
        const entry = history.jumpTo(index);
        if (entry) restoreEntry(entry);
      });
      historyList.appendChild(item);
    });
    const currentItem = historyList.children[history.index];
    if (currentItem) currentItem.scrollIntoView({ block: 'nearest' });
  }

  function restoreEntry(entry) {
    const sequence = ++restoreSequence;
    const image = new Image();
    image.onload = () => {
      if (sequence !== restoreSequence) return; // a newer restore superseded this
      baseCanvas = createCanvas(image.naturalWidth, image.naturalHeight);
      baseCanvas.getContext('2d').drawImage(image, 0, 0);
      adjustments = F.normalizeAdjustments(entry.adjustments);
      strokeCanvas = null;
      syncAdjustmentUI();
      render();
      updateHistoryUI();
      setStatus(`History: ${entry.label}`);
    };
    image.src = entry.dataUrl;
    updateHistoryUI();
  }

  function undo() {
    if (!history.canUndo()) return;
    restoreEntry(history.undo());
  }

  function redo() {
    if (!history.canRedo()) return;
    restoreEntry(history.redo());
  }

  /** Commit a destructive operation result as the new base image. */
  function commitCanvas(newBase, label) {
    baseCanvas = newBase;
    adjustments = { ...F.DEFAULT_ADJUSTMENTS };
    strokeCanvas = null;
    syncAdjustmentUI();
    render();
    pushHistory(label);
    setStatus(label);
  }

  /* ---------------- Loading images ---------------- */

  function loadCanvasAsImage(source, name, label) {
    baseCanvas = cloneCanvas(source);
    originalCanvas = cloneCanvas(source);
    imageName = name;
    adjustments = { ...F.DEFAULT_ADJUSTMENTS };
    zoom = null;
    strokeCanvas = null;
    textPreviewPos = { x: baseCanvas.width / 2, y: baseCanvas.height / 2 };
    history.clear();
    syncAdjustmentUI();
    render();
    pushHistory(label);
    setStatus(`${name} loaded (${baseCanvas.width} × ${baseCanvas.height}px).`);
  }

  function loadImageFile(file) {
    if (!file || !file.type.startsWith('image/')) {
      setStatus('That file is not an image. Please choose a PNG, JPG or similar.');
      return;
    }
    const url = URL.createObjectURL(file);
    const image = new Image();
    image.onload = () => {
      URL.revokeObjectURL(url);
      const scale = Math.min(
        1,
        MAX_DIMENSION / Math.max(image.naturalWidth, image.naturalHeight)
      );
      const target = createCanvas(
        image.naturalWidth * scale,
        image.naturalHeight * scale
      );
      target.getContext('2d').drawImage(image, 0, 0, target.width, target.height);
      const name = file.name.replace(/\.[^.]+$/, '') || 'Untitled image';
      loadCanvasAsImage(target, name, 'Open image');
      if (scale < 1) {
        setStatus(
          `${name} loaded and scaled to ${target.width} × ${target.height}px for smooth editing.`
        );
      }
    };
    image.onerror = () => {
      URL.revokeObjectURL(url);
      setStatus('Could not read that image file.');
    };
    image.src = url;
  }

  /** Built-in sample scene, painted with canvas shapes and gradients. */
  function createSampleArtwork() {
    const width = 1200;
    const height = 800;
    const sample = createCanvas(width, height);
    const c = sample.getContext('2d');

    // Sky
    const sky = c.createLinearGradient(0, 0, 0, height * 0.62);
    sky.addColorStop(0, '#2b4c8c');
    sky.addColorStop(0.55, '#7fb2e5');
    sky.addColorStop(1, '#f6d8a8');
    c.fillStyle = sky;
    c.fillRect(0, 0, width, height);

    // Sun with glow
    const sunX = width * 0.78;
    const sunY = height * 0.24;
    const glow = c.createRadialGradient(sunX, sunY, 10, sunX, sunY, 190);
    glow.addColorStop(0, 'rgba(255, 236, 170, 0.95)');
    glow.addColorStop(0.35, 'rgba(255, 205, 110, 0.45)');
    glow.addColorStop(1, 'rgba(255, 205, 110, 0)');
    c.fillStyle = glow;
    c.fillRect(sunX - 200, sunY - 200, 400, 400);
    c.beginPath();
    c.arc(sunX, sunY, 52, 0, Math.PI * 2);
    c.fillStyle = '#ffdf8e';
    c.fill();

    // Clouds
    c.fillStyle = 'rgba(255, 255, 255, 0.88)';
    const cloud = (x, y, s) => {
      c.beginPath();
      c.ellipse(x, y, 70 * s, 24 * s, 0, 0, Math.PI * 2);
      c.ellipse(x - 45 * s, y + 8 * s, 45 * s, 18 * s, 0, 0, Math.PI * 2);
      c.ellipse(x + 48 * s, y + 8 * s, 50 * s, 19 * s, 0, 0, Math.PI * 2);
      c.fill();
    };
    cloud(220, 120, 1);
    cloud(560, 80, 0.75);
    cloud(980, 150, 0.6);

    // Birds
    c.strokeStyle = 'rgba(30, 45, 75, 0.8)';
    c.lineWidth = 3;
    c.lineCap = 'round';
    const bird = (x, y, s) => {
      c.beginPath();
      c.arc(x - 12 * s, y, 12 * s, Math.PI * 1.15, Math.PI * 1.85);
      c.arc(x + 12 * s, y, 12 * s, Math.PI * 1.15, Math.PI * 1.85);
      c.stroke();
    };
    bird(340, 190, 1);
    bird(420, 225, 0.75);
    bird(275, 240, 0.6);

    // Mountain ranges
    const ridge = (baseY, peaks, color) => {
      c.beginPath();
      c.moveTo(0, baseY);
      peaks.forEach(([x, y]) => c.lineTo(x, y));
      c.lineTo(width, baseY);
      c.closePath();
      c.fillStyle = color;
      c.fill();
    };
    ridge(height * 0.62, [[0, 430], [170, 250], [330, 400], [520, 210], [700, 390], [880, 260], [1040, 410], [1200, 300]], '#5b74a8');
    // Snow caps
    c.fillStyle = 'rgba(255,255,255,0.92)';
    [[170, 250], [520, 210], [880, 260]].forEach(([x, y]) => {
      c.beginPath();
      c.moveTo(x - 34, y + 44);
      c.lineTo(x, y);
      c.lineTo(x + 34, y + 44);
      c.lineTo(x + 12, y + 32);
      c.lineTo(x, y + 46);
      c.lineTo(x - 14, y + 30);
      c.closePath();
      c.fill();
    });
    ridge(height * 0.66, [[0, 500], [220, 380], [430, 500], [650, 360], [860, 505], [1040, 400], [1200, 490]], '#3d5a80');

    // Lake
    const lakeTop = height * 0.66;
    const lake = c.createLinearGradient(0, lakeTop, 0, height);
    lake.addColorStop(0, '#8fc3e8');
    lake.addColorStop(0.4, '#4d84b8');
    lake.addColorStop(1, '#274b73');
    c.fillStyle = lake;
    c.fillRect(0, lakeTop, width, height - lakeTop);

    // Sun reflection streaks
    c.fillStyle = 'rgba(255, 223, 142, 0.55)';
    for (let i = 0; i < 26; i += 1) {
      const y = lakeTop + 14 + i * 9.5;
      const w = 40 + Math.sin(i * 1.7) * 26 + i * 2.4;
      c.fillRect(sunX - w / 2, y, w, 3.5);
    }
    // Gentle ripples
    c.strokeStyle = 'rgba(255, 255, 255, 0.28)';
    c.lineWidth = 2;
    for (let i = 0; i < 18; i += 1) {
      const y = lakeTop + 24 + i * 14;
      const x = (i * 173) % width;
      c.beginPath();
      c.moveTo(x, y);
      c.lineTo(x + 60 + (i % 4) * 22, y);
      c.stroke();
    }

    // Pine trees on the near shore
    const pine = (x, baseY, s) => {
      c.fillStyle = '#5a4030';
      c.fillRect(x - 4 * s, baseY - 22 * s, 8 * s, 22 * s);
      c.fillStyle = '#1f4d3a';
      for (let tier = 0; tier < 3; tier += 1) {
        const tierWidth = (52 - tier * 13) * s;
        const tierBase = baseY - 18 * s - tier * 30 * s;
        c.beginPath();
        c.moveTo(x - tierWidth / 2, tierBase);
        c.lineTo(x, tierBase - 52 * s);
        c.lineTo(x + tierWidth / 2, tierBase);
        c.closePath();
        c.fill();
      }
    };
    pine(80, height - 26, 1.25);
    pine(150, height - 14, 0.9);
    pine(1085, height - 20, 1.15);
    pine(1145, height - 10, 0.8);
    pine(1015, height - 8, 0.65);

    // Foreground shore
    const shore = c.createLinearGradient(0, height - 46, 0, height);
    shore.addColorStop(0, 'rgba(46, 94, 64, 0)');
    shore.addColorStop(1, 'rgba(30, 66, 45, 0.9)');
    c.fillStyle = shore;
    c.fillRect(0, height - 46, width, 46);

    // Vignette
    const vignette = c.createRadialGradient(
      width / 2, height / 2, height * 0.42,
      width / 2, height / 2, height * 0.95
    );
    vignette.addColorStop(0, 'rgba(0,0,0,0)');
    vignette.addColorStop(1, 'rgba(10, 16, 32, 0.28)');
    c.fillStyle = vignette;
    c.fillRect(0, 0, width, height);

    return sample;
  }

  /* ---------------- Adjustments UI ---------------- */

  const sliderInputs = {};

  function buildAdjustmentControls() {
    const container = $('adjustmentControls');
    SLIDERS.forEach((config) => {
      const row = document.createElement('div');
      row.className = 'control-row';

      const label = document.createElement('label');
      label.htmlFor = `slider-${config.key}`;
      label.textContent = config.label;

      const input = document.createElement('input');
      input.type = 'range';
      input.id = `slider-${config.key}`;
      input.min = config.min;
      input.max = config.max;
      input.step = config.step;
      input.value = adjustments[config.key];

      const output = document.createElement('output');
      output.setAttribute('for', input.id);

      input.addEventListener('input', () => {
        adjustments[config.key] = Number(input.value);
        output.textContent = `${input.value}${config.unit}`;
        markActivePreset();
        render();
      });
      // Record one history step when the slider is released.
      input.addEventListener('change', () => {
        pushHistory(`Adjust ${config.label.toLowerCase()}`);
      });

      sliderInputs[config.key] = { input, output, config };
      row.append(label, input, output);
      container.appendChild(row);
    });
  }

  function buildPresetGrid() {
    const grid = $('presetGrid');
    Object.keys(F.PRESETS).forEach((name) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'preset-btn';
      button.textContent = name;
      button.dataset.preset = name;
      button.addEventListener('click', () => {
        adjustments = F.getPreset(name);
        syncAdjustmentUI();
        render();
        pushHistory(`Preset: ${name}`);
        setStatus(`Preset applied: ${name}`);
      });
      grid.appendChild(button);
    });
  }

  function markActivePreset() {
    document.querySelectorAll('.preset-btn').forEach((button) => {
      const preset = F.PRESETS[button.dataset.preset];
      const matches = Object.keys(preset).every(
        (key) => preset[key] === adjustments[key]
      );
      button.classList.toggle('is-active', matches);
    });
  }

  function syncAdjustmentUI() {
    SLIDERS.forEach(({ key, unit }) => {
      const entry = sliderInputs[key];
      if (!entry) return;
      entry.input.value = adjustments[key];
      entry.output.textContent = `${adjustments[key]}${unit}`;
    });
    markActivePreset();
  }

  /* ---------------- Tools ---------------- */

  function setTool(tool) {
    currentTool = tool;
    document.querySelectorAll('.tool-btn').forEach((button) => {
      button.classList.toggle('is-active', button.dataset.tool === tool);
    });
    canvas.className = `tool-${tool}` + (zoom !== null ? ' is-zoomed' : '');
    $('currentToolLabel').textContent = TOOL_LABELS[tool];
    if (tool === 'text') {
      textPreviewPos = textPreviewPos || {
        x: baseCanvas.width / 2,
        y: baseCanvas.height / 2,
      };
      textPreviewVisible = Boolean($('textInput').value.trim());
    } else {
      textPreviewVisible = false;
    }
    render();
  }

  function canvasPoint(event) {
    const rect = canvas.getBoundingClientRect();
    return {
      x: ((event.clientX - rect.left) / rect.width) * canvas.width,
      y: ((event.clientY - rect.top) / rect.height) * canvas.height,
    };
  }

  function paintSegment(from, to) {
    const strokeCtx = strokeCanvas.getContext('2d');
    strokeCtx.save();
    strokeCtx.lineCap = 'round';
    strokeCtx.lineJoin = 'round';
    strokeCtx.lineWidth = Number($('brushSize').value);
    if (currentTool === 'eraser') {
      strokeCtx.globalCompositeOperation = 'destination-out';
      strokeCtx.strokeStyle = 'rgba(0, 0, 0, 1)';
    } else {
      strokeCtx.globalCompositeOperation = 'source-over';
      strokeCtx.strokeStyle = $('brushColor').value;
    }
    strokeCtx.beginPath();
    strokeCtx.moveTo(from.x, from.y);
    strokeCtx.lineTo(to.x, to.y);
    strokeCtx.stroke();
    strokeCtx.restore();
  }

  function placeText(position) {
    if (!$('textInput').value.trim()) {
      setStatus('Type some text in the Text overlay panel first.');
      $('textInput').focus();
      return;
    }
    const next = bakeCanvas();
    drawText(next.getContext('2d'), position);
    textPreviewVisible = false;
    commitCanvas(next, 'Add text');
  }

  canvas.addEventListener('pointerdown', (event) => {
    if (!baseCanvas) return;
    canvas.setPointerCapture(event.pointerId);
    const point = canvasPoint(event);
    if (currentTool === 'brush' || currentTool === 'eraser') {
      strokeCanvas = bakeCanvas();
      lastPoint = point;
      paintSegment(point, { x: point.x + 0.01, y: point.y + 0.01 });
      render();
    } else if (currentTool === 'text') {
      placeText(point);
    } else {
      panStart = {
        clientX: event.clientX,
        clientY: event.clientY,
        scrollLeft: canvasScroll.scrollLeft,
        scrollTop: canvasScroll.scrollTop,
      };
      canvas.classList.add('is-panning');
    }
  });

  canvas.addEventListener('pointermove', (event) => {
    if (!baseCanvas) return;
    if (strokeCanvas && lastPoint) {
      const point = canvasPoint(event);
      paintSegment(lastPoint, point);
      lastPoint = point;
      render();
    } else if (panStart) {
      canvasScroll.scrollLeft =
        panStart.scrollLeft - (event.clientX - panStart.clientX);
      canvasScroll.scrollTop =
        panStart.scrollTop - (event.clientY - panStart.clientY);
    } else if (currentTool === 'text') {
      textPreviewPos = canvasPoint(event);
      textPreviewVisible = Boolean($('textInput').value.trim());
      render();
    }
  });

  function endPointer(event) {
    if (strokeCanvas) {
      const finished = strokeCanvas;
      strokeCanvas = null;
      lastPoint = null;
      commitCanvas(finished, currentTool === 'eraser' ? 'Erase' : 'Brush stroke');
    }
    panStart = null;
    canvas.classList.remove('is-panning');
    if (event && canvas.hasPointerCapture(event.pointerId)) {
      canvas.releasePointerCapture(event.pointerId);
    }
  }

  canvas.addEventListener('pointerup', endPointer);
  canvas.addEventListener('pointercancel', endPointer);

  /* ---------------- Transform operations ---------------- */

  function rotate(direction) {
    const baked = bakeCanvas();
    const rotated = createCanvas(baked.height, baked.width);
    const rotatedCtx = rotated.getContext('2d');
    rotatedCtx.translate(rotated.width / 2, rotated.height / 2);
    rotatedCtx.rotate((direction * Math.PI) / 2);
    rotatedCtx.drawImage(baked, -baked.width / 2, -baked.height / 2);
    commitCanvas(rotated, direction > 0 ? 'Rotate 90° clockwise' : 'Rotate 90° counter-clockwise');
  }

  function flip(horizontal) {
    const baked = bakeCanvas();
    const flipped = createCanvas(baked.width, baked.height);
    const flippedCtx = flipped.getContext('2d');
    flippedCtx.translate(horizontal ? baked.width : 0, horizontal ? 0 : baked.height);
    flippedCtx.scale(horizontal ? -1 : 1, horizontal ? 1 : -1);
    flippedCtx.drawImage(baked, 0, 0);
    commitCanvas(flipped, horizontal ? 'Flip horizontal' : 'Flip vertical');
  }

  function crop(preset) {
    if (preset === 'free') {
      setStatus('Free crop keeps the full frame - pick Square, 16:9 or 4:3 to crop.');
      return;
    }
    const rect = F.calculateCropRect(baseCanvas.width, baseCanvas.height, preset);
    if (rect.width === baseCanvas.width && rect.height === baseCanvas.height) {
      setStatus(`Image is already ${preset}; nothing to crop.`);
      return;
    }
    const baked = bakeCanvas();
    const cropped = createCanvas(rect.width, rect.height);
    cropped
      .getContext('2d')
      .drawImage(baked, rect.x, rect.y, rect.width, rect.height, 0, 0, rect.width, rect.height);
    commitCanvas(cropped, `Crop ${preset}`);
  }

  /* ---------------- Export ---------------- */

  function exportPng() {
    // Export renders exactly like the preview: base + adjustments.
    const output = bakeCanvas();
    output.toBlob((blob) => {
      if (!blob) {
        setStatus('Export failed in this browser.');
        return;
      }
      const safeName =
        imageName.replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '-').toLowerCase() ||
        'pixelforge';
      const link = document.createElement('a');
      link.href = URL.createObjectURL(blob);
      link.download = `${safeName}-pixelforge.png`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(link.href), 4000);
      setStatus(`Exported ${link.download} (${output.width} × ${output.height}px).`);
    }, 'image/png');
  }

  /* ---------------- Wiring ---------------- */

  function bindEvents() {
    $('openBtn').addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', () => {
      loadImageFile(fileInput.files[0]);
      fileInput.value = '';
    });
    $('sampleBtn').addEventListener('click', () => {
      loadCanvasAsImage(createSampleArtwork(), 'Sample artwork', 'Open sample artwork');
    });
    $('exportBtn').addEventListener('click', exportPng);
    $('undoBtn').addEventListener('click', undo);
    $('redoBtn').addEventListener('click', redo);
    $('resetBtn').addEventListener('click', () => {
      if (!originalCanvas) return;
      commitCanvas(cloneCanvas(originalCanvas), 'Reset image');
    });
    $('resetAdjustmentsBtn').addEventListener('click', () => {
      adjustments = { ...F.DEFAULT_ADJUSTMENTS };
      syncAdjustmentUI();
      render();
      pushHistory('Reset adjustments');
      setStatus('Adjustments reset.');
    });

    document.querySelectorAll('.tool-btn').forEach((button) => {
      button.addEventListener('click', () => setTool(button.dataset.tool));
    });
    document.querySelectorAll('.crop-btn').forEach((button) => {
      button.addEventListener('click', () => crop(button.dataset.crop));
    });
    $('rotateLeftBtn').addEventListener('click', () => rotate(-1));
    $('rotateRightBtn').addEventListener('click', () => rotate(1));
    $('flipHBtn').addEventListener('click', () => flip(true));
    $('flipVBtn').addEventListener('click', () => flip(false));

    $('brushSize').addEventListener('input', (event) => {
      $('brushSizeValue').textContent = `${event.target.value}px`;
    });
    $('textSize').addEventListener('input', (event) => {
      $('textSizeValue').textContent = `${event.target.value}px`;
      if (currentTool === 'text') render();
    });
    ['textInput', 'textColor', 'fontFamily'].forEach((id) => {
      $(id).addEventListener('input', () => {
        if (currentTool === 'text') {
          textPreviewVisible = Boolean($('textInput').value.trim());
          render();
        }
      });
    });
    $('addTextBtn').addEventListener('click', () => {
      placeText({ x: baseCanvas.width / 2, y: baseCanvas.height / 2 });
    });

    $('zoomFitBtn').addEventListener('click', () => {
      zoom = null;
      render();
    });
    $('zoomInBtn').addEventListener('click', () => {
      zoom = Math.min(4, (zoom === null ? displayedScale() : zoom) * 1.25);
      render();
    });
    $('zoomOutBtn').addEventListener('click', () => {
      zoom = Math.max(0.05, (zoom === null ? displayedScale() : zoom) / 1.25);
      render();
    });

    // Drag and drop an image onto the stage.
    ['dragenter', 'dragover'].forEach((type) => {
      canvasScroll.addEventListener(type, (event) => {
        event.preventDefault();
        canvasScroll.classList.add('is-dragover');
      });
    });
    ['dragleave', 'drop'].forEach((type) => {
      canvasScroll.addEventListener(type, (event) => {
        event.preventDefault();
        canvasScroll.classList.remove('is-dragover');
      });
    });
    canvasScroll.addEventListener('drop', (event) => {
      const file = event.dataTransfer && event.dataTransfer.files[0];
      if (file) loadImageFile(file);
    });
    window.addEventListener('dragover', (event) => event.preventDefault());
    window.addEventListener('drop', (event) => event.preventDefault());

    // Paste an image from the clipboard.
    window.addEventListener('paste', (event) => {
      const item = Array.from(event.clipboardData?.items || []).find((entry) =>
        entry.type.startsWith('image/')
      );
      if (item) loadImageFile(item.getAsFile());
    });

    window.addEventListener('keydown', (event) => {
      const target = event.target;
      const typing =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable);
      if (typing) return;

      const modifier = event.ctrlKey || event.metaKey;
      const key = event.key.toLowerCase();
      if (modifier && key === 'z' && !event.shiftKey) {
        event.preventDefault();
        undo();
      } else if (modifier && (key === 'y' || (key === 'z' && event.shiftKey))) {
        event.preventDefault();
        redo();
      } else if (!modifier && key === 'b') {
        setTool('brush');
      } else if (!modifier && key === 'e') {
        setTool('eraser');
      } else if (!modifier && key === 't') {
        setTool('text');
      } else if (!modifier && key === 'v') {
        setTool('select');
      }
    });
  }

  /* ---------------- Start ---------------- */

  buildAdjustmentControls();
  buildPresetGrid();
  bindEvents();
  loadCanvasAsImage(createSampleArtwork(), 'Sample artwork', 'Open sample artwork');
  setTool('select');
})();
