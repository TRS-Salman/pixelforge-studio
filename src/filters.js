'use strict';

/**
 * PixelForge Studio - pure image-editing logic.
 *
 * This module has no DOM dependencies so it can be unit tested in Node
 * and loaded directly in the browser (as window.PixelForgeFilters).
 * It provides:
 *   - adjustment defaults, ranges and normalisation
 *   - a CSS/canvas filter-string builder
 *   - named preset filters
 *   - centre-crop rectangle calculation
 *   - an undo/redo history stack
 */

const ADJUSTMENT_RANGES = {
  brightness: { min: 0, max: 200, default: 100 },
  contrast: { min: 0, max: 200, default: 100 },
  saturation: { min: 0, max: 300, default: 100 },
  blur: { min: 0, max: 20, default: 0 },
  grayscale: { min: 0, max: 100, default: 0 },
  sepia: { min: 0, max: 100, default: 0 },
  invert: { min: 0, max: 100, default: 0 },
  hue: { min: -180, max: 180, default: 0 },
};

const DEFAULT_ADJUSTMENTS = Object.freeze(
  Object.fromEntries(
    Object.entries(ADJUSTMENT_RANGES).map(([key, range]) => [key, range.default])
  )
);

function clamp(value, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return min;
  return Math.min(max, Math.max(min, number));
}

/**
 * Return a complete adjustments object: unknown keys are dropped,
 * missing/invalid values fall back to defaults, values are clamped
 * to their allowed range.
 */
function normalizeAdjustments(input) {
  const source = input && typeof input === 'object' ? input : {};
  const result = {};
  for (const [key, range] of Object.entries(ADJUSTMENT_RANGES)) {
    const raw = source[key];
    const number = Number(raw);
    result[key] =
      raw === undefined || raw === null || !Number.isFinite(number)
        ? range.default
        : clamp(number, range.min, range.max);
  }
  return result;
}

function isDefaultAdjustments(input) {
  const normalized = normalizeAdjustments(input);
  return Object.keys(DEFAULT_ADJUSTMENTS).every(
    (key) => normalized[key] === DEFAULT_ADJUSTMENTS[key]
  );
}

/**
 * Build a canvas/CSS filter string, e.g.
 * "brightness(110%) contrast(100%) saturate(120%) blur(0px)
 *  grayscale(0%) sepia(0%) invert(0%) hue-rotate(0deg)"
 */
function buildFilterString(input) {
  const a = normalizeAdjustments(input);
  return [
    `brightness(${a.brightness}%)`,
    `contrast(${a.contrast}%)`,
    `saturate(${a.saturation}%)`,
    `blur(${a.blur}px)`,
    `grayscale(${a.grayscale}%)`,
    `sepia(${a.sepia}%)`,
    `invert(${a.invert}%)`,
    `hue-rotate(${a.hue}deg)`,
  ].join(' ');
}

function makePreset(partial) {
  return Object.freeze(normalizeAdjustments(partial));
}

const PRESETS = Object.freeze({
  Original: makePreset({}),
  Vivid: makePreset({ brightness: 105, contrast: 115, saturation: 170 }),
  Mono: makePreset({ contrast: 110, saturation: 0, grayscale: 100 }),
  'Sepia Classic': makePreset({ brightness: 105, contrast: 105, saturation: 80, sepia: 80 }),
  Cool: makePreset({ brightness: 105, contrast: 105, saturation: 90, hue: -12 }),
  Warm: makePreset({ brightness: 108, contrast: 105, saturation: 140, sepia: 30 }),
  Dramatic: makePreset({ brightness: 92, contrast: 145, saturation: 80 }),
  Soft: makePreset({ brightness: 110, contrast: 85, saturation: 110, blur: 1 }),
  Fade: makePreset({ brightness: 115, contrast: 75, saturation: 70, sepia: 20 }),
  Neon: makePreset({ brightness: 105, contrast: 120, saturation: 220, hue: 25 }),
});

/** Return a mutable copy of a preset, or null for an unknown name. */
function getPreset(name) {
  const preset = PRESETS[name];
  return preset ? { ...preset } : null;
}

const CROP_ASPECTS = Object.freeze({
  free: null,
  square: 1,
  '16:9': 16 / 9,
  '4:3': 4 / 3,
  '3:2': 3 / 2,
  '9:16': 9 / 16,
});

/**
 * Calculate the largest centred crop rectangle for an aspect ratio.
 *
 * @param {number} width   source width in pixels (> 0)
 * @param {number} height  source height in pixels (> 0)
 * @param {number|string|null} aspect  width/height ratio, a named
 *        preset ('free', 'square', '16:9', '4:3', '3:2', '9:16'),
 *        or null/undefined for no crop.
 * @returns {{x:number, y:number, width:number, height:number}}
 */
function calculateCropRect(width, height, aspect) {
  const w = Math.floor(Number(width));
  const h = Math.floor(Number(height));
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
    throw new RangeError('Image dimensions must be positive numbers.');
  }

  let ratio = aspect;
  if (typeof aspect === 'string') {
    if (!(aspect in CROP_ASPECTS)) {
      throw new RangeError(`Unknown crop preset: ${aspect}`);
    }
    ratio = CROP_ASPECTS[aspect];
  }
  if (ratio === null || ratio === undefined) {
    return { x: 0, y: 0, width: w, height: h };
  }
  ratio = Number(ratio);
  if (!Number.isFinite(ratio) || ratio <= 0) {
    throw new RangeError('Aspect ratio must be a positive number.');
  }

  let cropWidth;
  let cropHeight;
  if (w / h > ratio) {
    // Source is wider than the target: height is the limiting side.
    cropHeight = h;
    cropWidth = Math.floor(h * ratio);
  } else {
    cropWidth = w;
    cropHeight = Math.floor(w / ratio);
  }
  cropWidth = Math.max(1, Math.min(w, cropWidth));
  cropHeight = Math.max(1, Math.min(h, cropHeight));

  return {
    x: Math.floor((w - cropWidth) / 2),
    y: Math.floor((h - cropHeight) / 2),
    width: cropWidth,
    height: cropHeight,
  };
}

/**
 * Undo/redo history stack.
 *
 * Entries are opaque to the stack (the editor stores
 * { label, dataUrl, adjustments }); only `label` is read, for listing.
 * Pushing after an undo discards the redo branch, as in most editors.
 */
class HistoryStack {
  constructor(limit = 30) {
    const parsed = Math.floor(Number(limit));
    this.limit = Number.isFinite(parsed) && parsed > 0 ? parsed : 30;
    this.entries = [];
    this.index = -1;
  }

  get size() {
    return this.entries.length;
  }

  current() {
    return this.index >= 0 ? this.entries[this.index] : null;
  }

  canUndo() {
    return this.index > 0;
  }

  canRedo() {
    return this.index >= 0 && this.index < this.entries.length - 1;
  }

  push(entry) {
    // Drop any redo branch before appending the new state.
    this.entries = this.entries.slice(0, this.index + 1);
    this.entries.push(entry);
    if (this.entries.length > this.limit) {
      this.entries.splice(0, this.entries.length - this.limit);
    }
    this.index = this.entries.length - 1;
    return entry;
  }

  undo() {
    if (this.canUndo()) this.index -= 1;
    return this.current();
  }

  redo() {
    if (this.canRedo()) this.index += 1;
    return this.current();
  }

  /** Jump straight to an entry (used by the clickable history panel). */
  jumpTo(index) {
    const target = Math.floor(Number(index));
    if (!Number.isFinite(target) || target < 0 || target >= this.entries.length) {
      return null;
    }
    this.index = target;
    return this.current();
  }

  labels() {
    return this.entries.map((entry) =>
      entry && typeof entry.label === 'string' && entry.label ? entry.label : 'Edit'
    );
  }

  clear() {
    this.entries = [];
    this.index = -1;
  }
}

const api = {
  ADJUSTMENT_RANGES,
  DEFAULT_ADJUSTMENTS,
  PRESETS,
  CROP_ASPECTS,
  clamp,
  normalizeAdjustments,
  isDefaultAdjustments,
  buildFilterString,
  getPreset,
  calculateCropRect,
  HistoryStack,
};

if (typeof module !== 'undefined' && module.exports) {
  module.exports = api;
}
if (typeof window !== 'undefined') {
  window.PixelForgeFilters = api;
}
