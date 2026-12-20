# Finger Run

A mixed-reality side-scroller you play by walking two fingers in front of your phone camera, like we did as kids. Jump bricks and puddles, duck under wires and crows, grab chai, and keep walking or the street dog catches you.

Runs in the mobile browser. Hand tracking is MediaPipe Hand Landmarker (21 points per hand), all on-device.

## How it plays

| You do | Game does |
|---|---|
| Walk index + middle finger on the treadmill belt | Keep pace with the belt (faster cadence = faster walk) |
| Lift both fingers | Clear bricks and puddles |
| Curl fingers (knuckles drop) | Duck under wires and crows |
| Stand still / walk slower than the belt / get hit | The belt carries you back to the dog. It catches you, game over |

Collisions are real: the obstacles sit on the line where your fingertips touch the surface, and hits are tested against your actual fingertip and knuckle positions. There are no gesture buttons.

## Hand zone + treadmill

A box shows where your hand goes, with a ghost hand and hints (move left/right, closer/back, lower to the belt). Steps only count toward calibration once the hand is in the box. The belt locks to your fingertip height when the countdown starts. Like a real treadmill it runs on its own, ramping up over time; road and obstacles come at you at belt speed whether you walk or not. The readout shows belt speed vs your walking speed.

## Desktop → phone handoff

Desktop visitors get a QR code that opens the game on their phone (`?src=qr` is tagged so you can count scans). They can also play with a webcam.

## URL flags

- `?sim`: a simulated hand plays by itself. Use it for testing without a camera, and as a demo/attract loop.
- `?debug`: shows the landmarks, the duck line and live tracking numbers. There's also a Debug button in-game.
- `?play`: skips the desktop QR screen.

## Run locally

The camera needs https or localhost.

```
npx serve .
```

Then open http://localhost:3000. To test on a phone, deploy (below), or tunnel with `npx localtunnel --port 3000`.

## Deploy

Static files, no build step. Vercel: import the repo, framework "Other", no build command. GitHub Pages and Netlify work too.

Tracking: `game.js` calls `track(name, data)` for visit (device: mobile/desktop, src), start, retry and game_over. It forwards to `window.va` if Vercel Web Analytics is on (custom events need a paid Vercel plan); swap in any analytics you like.

## Tuning

Everything lives in `TUNE` at the top of `game.js`. Open Debug while you play:

- `step` / `thr`: the fingertip swing on its main axis (in finger lengths) and the adaptive threshold it must cross. The detector learns your camera angle in about a second. If steps don't register, lower `stepSens` or `stepMin`; if jitter counts as steps, raise `stepMin`.
- `knuckle h` / `stand`: knuckle height while walking, calibrated during the first steps. The duck line is `stand × duckRatio`.

## Files

- `index.html`, `style.css`, `game.js`: the game
- `vendor/qrcode.js`: qrcode-generator 2.0.4, MIT, (c) Kazuhiko Arase
