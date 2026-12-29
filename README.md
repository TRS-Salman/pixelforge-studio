# PixelForge Studio

A Photoshop-like image editor that runs entirely in the browser. Plain
HTML, CSS and JavaScript - no build step, no dependencies, no uploads.
Your images never leave your machine, and it works fully offline.

It opens with a built-in sample scene (painted programmatically on a
canvas: gradient sky, sun, mountains, lake and pine trees), so you can
start editing immediately, or open / drag-and-drop / paste your own image.

## Features

- **Open images** via file picker, drag-and-drop onto the canvas, or
  paste from the clipboard. Very large images are scaled to a maximum
  dimension of 2000px for smooth editing.
- **Adjustment sliders** - brightness, contrast, saturation, blur,
  grayscale, sepia, invert and hue rotate. Adjustments are
  non-destructive until you commit another operation.
- **Preset filters** - Original, Vivid, Mono, Sepia Classic, Cool, Warm,
  Dramatic, Soft, Fade and Neon.
- **Transform** - rotate 90 degrees left/right, flip horizontal/vertical,
  and centre-crop presets (Free, Square, 16:9, 4:3).
- **Brush and eraser** - adjustable size, brush colour picker; the eraser
  paints transparency (shown as a checkerboard).
- **Text overlay** - type text, choose size, colour and font, then click
  the canvas to place it (with a live preview following the pointer), or
  add it at the centre.
- **Undo / redo history** - every committed step is recorded in a history
  panel; click any step to jump straight to it.
- **Zoom** - fit-to-stage plus zoom in/out with scrolling and drag-to-pan
  with the Move tool.
- **Reset** - restore the originally opened image (undoable).
- **Export PNG** - downloads exactly what the preview shows, at full
  resolution.
- **Image info** - name and pixel dimensions in the status bar.
- **Keyboard shortcuts** - `Ctrl+Z` undo, `Ctrl+Y` (or `Ctrl+Shift+Z`)
  redo, `V` Move, `B` Brush, `E` Eraser, `T` Text.
- **Responsive dark editor layout** - tool rail, stage, adjustment panel
  and status bar that stack sensibly on small screens.

## How it works

The rendering model keeps preview and export identical:

- A committed **base canvas** holds the image pixels.
- Adjustment sliders are applied non-destructively: both the preview and
  the PNG export draw the base through `ctx.filter` using a filter string
  built by the pure logic module.
- Destructive operations (brush, eraser, text, rotate, flip, crop) first
  **bake** the current adjustments into a copy of the base, apply the
  operation to that copy, and reset the sliders - so what you saw is
  exactly what gets committed.
- Each committed step pushes a snapshot onto a history stack, which
  powers undo/redo and the clickable history panel.

All testable logic (filter-string building, preset definitions,
centre-crop maths and the history stack) lives in `src/filters.js` with
no DOM dependencies, so it runs in both the browser and Node.

## Run it

Open `index.html` directly in a browser, or serve the folder:

```bash
npm start          # python3 -m http.server 8000
# then visit http://localhost:8000
```

## Tests

```bash
npm test           # node --test tests/*.test.js
```

The suite (Node's built-in test runner, no dependencies) covers the
filter-string builder, adjustment normalisation/clamping, preset
validity, centre-crop rectangle calculation and the undo/redo history
stack.

## Project structure

```
pixelforge-studio/
├── index.html          # editor layout
├── src/
│   ├── styles.css      # dark professional editor theme
│   ├── app.js          # canvas editor application
│   └── filters.js      # pure logic: filters, presets, crop, history
├── tests/
│   └── filters.test.js # node:test unit tests
├── package.json
├── LICENSE
└── README.md
```

## Limitations

- Crop presets crop from the centre of the image (no draggable crop box).
- History snapshots are stored in memory as PNG data URLs, so the stack
  is capped at 25 steps.
- Export is PNG only.

## License

MIT - see [LICENSE](LICENSE). Copyright (c) 2026 Md Tayeafur Rahman Salman.
