'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  ADJUSTMENT_RANGES,
  DEFAULT_ADJUSTMENTS,
  PRESETS,
  clamp,
  normalizeAdjustments,
  isDefaultAdjustments,
  buildFilterString,
  getPreset,
  calculateCropRect,
  HistoryStack,
} = require('../src/filters.js');

describe('clamp', () => {
  it('keeps values inside the range', () => {
    assert.equal(clamp(50, 0, 100), 50);
    assert.equal(clamp(-5, 0, 100), 0);
    assert.equal(clamp(500, 0, 100), 100);
  });

  it('falls back to the minimum for non-numeric input', () => {
    assert.equal(clamp('abc', 0, 100), 0);
    assert.equal(clamp(NaN, -180, 180), -180);
  });
});

describe('normalizeAdjustments', () => {
  it('returns defaults for empty or invalid input', () => {
    assert.deepEqual(normalizeAdjustments(), { ...DEFAULT_ADJUSTMENTS });
    assert.deepEqual(normalizeAdjustments(null), { ...DEFAULT_ADJUSTMENTS });
    assert.deepEqual(normalizeAdjustments('nope'), { ...DEFAULT_ADJUSTMENTS });
  });

  it('clamps out-of-range values and drops unknown keys', () => {
    const result = normalizeAdjustments({
      brightness: 999,
      hue: -999,
      blur: -3,
      somethingElse: 42,
    });
    assert.equal(result.brightness, 200);
    assert.equal(result.hue, -180);
    assert.equal(result.blur, 0);
    assert.equal('somethingElse' in result, false);
  });

  it('replaces non-numeric values with defaults', () => {
    const result = normalizeAdjustments({ contrast: 'high', sepia: undefined });
    assert.equal(result.contrast, DEFAULT_ADJUSTMENTS.contrast);
    assert.equal(result.sepia, DEFAULT_ADJUSTMENTS.sepia);
  });
});

describe('buildFilterString', () => {
  it('builds the neutral filter for default adjustments', () => {
    assert.equal(
      buildFilterString({}),
      'brightness(100%) contrast(100%) saturate(100%) blur(0px) ' +
        'grayscale(0%) sepia(0%) invert(0%) hue-rotate(0deg)'
    );
  });

  it('includes every adjustment with the right unit', () => {
    const filter = buildFilterString({
      brightness: 110,
      contrast: 90,
      saturation: 150,
      blur: 2,
      grayscale: 25,
      sepia: 40,
      invert: 10,
      hue: 45,
    });
    assert.equal(
      filter,
      'brightness(110%) contrast(90%) saturate(150%) blur(2px) ' +
        'grayscale(25%) sepia(40%) invert(10%) hue-rotate(45deg)'
    );
  });

  it('clamps values before building the string', () => {
    assert.match(buildFilterString({ brightness: 1000 }), /brightness\(200%\)/);
    assert.match(buildFilterString({ hue: -720 }), /hue-rotate\(-180deg\)/);
  });
});

describe('presets', () => {
  it('every preset is complete and inside the allowed ranges', () => {
    for (const [name, preset] of Object.entries(PRESETS)) {
      for (const [key, range] of Object.entries(ADJUSTMENT_RANGES)) {
        assert.equal(typeof preset[key], 'number', `${name}.${key} should be a number`);
        assert.ok(
          preset[key] >= range.min && preset[key] <= range.max,
          `${name}.${key}=${preset[key]} outside ${range.min}..${range.max}`
        );
      }
    }
  });

  it('Original is the neutral preset and Mono is fully grayscale', () => {
    assert.equal(isDefaultAdjustments(PRESETS.Original), true);
    assert.equal(PRESETS.Mono.grayscale, 100);
    assert.equal(isDefaultAdjustments(PRESETS.Vivid), false);
  });

  it('getPreset returns a mutable copy, or null for unknown names', () => {
    const copy = getPreset('Vivid');
    copy.brightness = 1;
    assert.notEqual(PRESETS.Vivid.brightness, 1);
    assert.equal(getPreset('Does Not Exist'), null);
  });
});

describe('calculateCropRect', () => {
  it('free / null returns the full frame', () => {
    assert.deepEqual(calculateCropRect(800, 600, 'free'), {
      x: 0, y: 0, width: 800, height: 600,
    });
    assert.deepEqual(calculateCropRect(800, 600, null), {
      x: 0, y: 0, width: 800, height: 600,
    });
  });

  it('square-crops a landscape image from the centre', () => {
    assert.deepEqual(calculateCropRect(1200, 800, 'square'), {
      x: 200, y: 0, width: 800, height: 800,
    });
  });

  it('square-crops a portrait image from the centre', () => {
    assert.deepEqual(calculateCropRect(600, 1000, 1), {
      x: 0, y: 200, width: 600, height: 600,
    });
  });

  it('crops 16:9 and 4:3 to the requested ratio', () => {
    const wide = calculateCropRect(1000, 1000, '16:9');
    assert.equal(wide.width, 1000);
    assert.equal(wide.height, 562);
    assert.equal(wide.y, 219);

    const classic = calculateCropRect(1600, 900, '4:3');
    assert.equal(classic.height, 900);
    assert.equal(classic.width, 1200);
    assert.equal(classic.x, 200);
  });

  it('never exceeds the source bounds', () => {
    for (const aspect of ['square', '16:9', '4:3', '9:16', 2.39]) {
      const rect = calculateCropRect(333, 777, aspect);
      assert.ok(rect.x >= 0 && rect.y >= 0);
      assert.ok(rect.x + rect.width <= 333);
      assert.ok(rect.y + rect.height <= 777);
      assert.ok(rect.width >= 1 && rect.height >= 1);
    }
  });

  it('rejects invalid dimensions and aspects', () => {
    assert.throws(() => calculateCropRect(0, 100, 'square'), RangeError);
    assert.throws(() => calculateCropRect(100, -5, 'square'), RangeError);
    assert.throws(() => calculateCropRect(100, 100, 'banana'), RangeError);
    assert.throws(() => calculateCropRect(100, 100, -2), RangeError);
  });
});

describe('HistoryStack', () => {
  it('starts empty and cannot undo or redo', () => {
    const history = new HistoryStack();
    assert.equal(history.size, 0);
    assert.equal(history.current(), null);
    assert.equal(history.canUndo(), false);
    assert.equal(history.canRedo(), false);
    assert.equal(history.undo(), null);
    assert.equal(history.redo(), null);
  });

  it('pushes, undoes and redoes in order', () => {
    const history = new HistoryStack();
    history.push({ label: 'Open' });
    history.push({ label: 'Brush' });
    history.push({ label: 'Crop' });
    assert.equal(history.current().label, 'Crop');
    assert.equal(history.undo().label, 'Brush');
    assert.equal(history.undo().label, 'Open');
    assert.equal(history.canUndo(), false);
    assert.equal(history.undo().label, 'Open'); // stays put at the start
    assert.equal(history.redo().label, 'Brush');
    assert.equal(history.redo().label, 'Crop');
    assert.equal(history.canRedo(), false);
  });

  it('discards the redo branch when pushing after an undo', () => {
    const history = new HistoryStack();
    history.push({ label: 'A' });
    history.push({ label: 'B' });
    history.undo();
    history.push({ label: 'C' });
    assert.deepEqual(history.labels(), ['A', 'C']);
    assert.equal(history.canRedo(), false);
  });

  it('evicts the oldest entries beyond the limit', () => {
    const history = new HistoryStack(3);
    for (const label of ['1', '2', '3', '4', '5']) history.push({ label });
    assert.deepEqual(history.labels(), ['3', '4', '5']);
    assert.equal(history.current().label, '5');
    assert.equal(history.undo().label, '4');
  });

  it('jumps to an entry by index and rejects bad indexes', () => {
    const history = new HistoryStack();
    history.push({ label: 'A' });
    history.push({ label: 'B' });
    history.push({ label: 'C' });
    assert.equal(history.jumpTo(0).label, 'A');
    assert.equal(history.canRedo(), true);
    assert.equal(history.jumpTo(99), null);
    assert.equal(history.jumpTo(-1), null);
    assert.equal(history.current().label, 'A'); // unchanged after bad jump
  });

  it('labels fall back to "Edit" and clear() resets the stack', () => {
    const history = new HistoryStack();
    history.push({});
    history.push({ label: 'Crop' });
    assert.deepEqual(history.labels(), ['Edit', 'Crop']);
    history.clear();
    assert.equal(history.size, 0);
    assert.equal(history.current(), null);
  });
});
