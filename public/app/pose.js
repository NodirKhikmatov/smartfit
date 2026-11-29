// Body measurement in the browser with MediaPipe Pose Landmarker, self-hosted under /vendor (src/vendor.js; a test keeps these in sync).
// Only the kind and at most two ratios leave the device; the image is never uploaded, stored or logged.
export const MEDIAPIPE = '/vendor/tasks-vision@0.10.35';
export const MODEL = '/vendor/models/pose_landmarker_full-5134a3aa.task';
// Landmark ids: eyes, shoulders, hips, and ankles + heels ("feet").
const PARTS = { eyes: [2, 5], shoulders: [11, 12], hips: [23, 24], feet: [27, 28, 29, 30] };
const MID = { eyes: [2, 5], shoulders: [11, 12], hips: [23, 24], feet: [29, 30] };
// Task 29: a photo is scaled from the longest visible vertical segment whose share of stature is known, longest first.
// shortcut: anthropometric guesses (eye 0.91, shoulder 0.80 and hip joint 0.50 of stature above the heel), not fitted to
// real customers; recalibrate them in the pilot with the per-method fit answers (Talab page).
const EYE_TO_HEEL = 0.91;
const SEGMENTS = [['eyes', 'feet', 0.91], ['shoulders', 'feet', 0.80], ['eyes', 'hips', 0.41], ['shoulders', 'hips', 0.30]];

let landmarker = null;
export function loadPose() {
  landmarker ??= (async () => {
    const { FilesetResolver, PoseLandmarker } = await import(`${MEDIAPIPE}/vision_bundle.mjs`);
    const files = await FilesetResolver.forVisionTasks(`${MEDIAPIPE}/wasm`);
    return PoseLandmarker.createFromOptions(files, { baseOptions: { modelAssetPath: MODEL, delegate: 'CPU' }, runningMode: 'IMAGE', numPoses: 1 });
  })().catch((err) => {
    landmarker = null; // let the next try download again
    throw err;
  });
  return landmarker;
}

// source: a canvas or ImageBitmap of width w and height h. Returns { kind, shoulder, hip? } or null (see poseRatios).
export async function measure(source, w, h) {
  return poseRatios((await loadPose()).detect(source).landmarks[0], w, h);
}

// Live framing hint (task 29): which parts of the body a video frame shows. Same model, run on the <video> itself.
export async function framing(video) {
  return poseParts((await loadPose()).detect(video).landmarks[0]);
}

const ok = (p) => p && p.visibility > 0.5 && p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1;
// Pure: { eyes, shoulders, hips, feet } → true when every landmark of that part is clearly inside the frame.
export function poseParts(lm) {
  return Object.fromEntries(Object.entries(PARTS).map(([k, ids]) => [k, !!lm && ids.every((i) => ok(lm[i]))]));
}
// Pure: the hint key for what is missing. The face may be hidden (a mirror selfie): it is never asked for.
export function framingHint(parts) {
  if (!parts.shoulders) return 'kiosk.camera.hint_none';
  if (!parts.hips) return 'kiosk.camera.hint_hips';
  return parts.feet ? 'kiosk.camera.hint_ok' : 'kiosk.camera.hint_feet';
}

// Pure: landmark widths in pixels, divided by the eye-to-heel span, so the server can scale by height. A partial photo
// stands its segment in for that span. Kinds: full (shoulders, hips and feet: top + bottom), torso (shoulders and hips:
// top + bottom), upper (shoulders, hips just out of frame and only guessed for the scale: top only, no hip).
// null = nothing usable: no shoulders, lying, upside down, too far away, or legs spread.
export function poseRatios(lm, w, h) {
  if (!lm) return null;
  const seen = poseParts(lm);
  // shortcut: in a waist-up crop the model still places the hips a little below the frame; that guess only sets the scale.
  const guessed = PARTS.hips.every((i) => lm[i] && lm[i].x >= 0 && lm[i].x <= 1 && lm[i].y >= 0 && lm[i].y <= 1.5);
  const kind = !seen.shoulders ? null : seen.hips ? (seen.feet ? 'full' : 'torso') : guessed ? 'upper' : null;
  if (!kind) return null;
  const [top, bottom, share] = SEGMENTS.find(([a, b]) => seen[a] && (b === 'hips' || kind === 'full'));
  const px = (i) => ({ x: lm[i].x * w, y: lm[i].y * h });
  const mid = ([a, b]) => ({ x: (px(a).x + px(b).x) / 2, y: (px(a).y + px(b).y) / 2 });
  const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  const from = mid(MID[top]), to = mid(MID[bottom]), dy = to.y - from.y;
  if (dy < (bottom === 'feet' ? 0.3 : 0.12) * h) return null; // lying down, upside down or too far away
  if (bottom === 'hips' && dy < Math.abs(to.x - from.x)) return null; // the body is tipped over
  const shoulders = dist(px(11), px(12));
  if (kind === 'full' && dist(px(29), px(30)) > 1.5 * shoulders) return null; // legs spread: the span shrinks and sizes come out too big
  const span = dist(from, to) * (EYE_TO_HEEL / share);
  const r = (v) => Math.round((v / span) * 1000) / 1000;
  return kind === 'upper' ? { kind, shoulder: r(shoulders) } : { kind, shoulder: r(shoulders), hip: r(dist(px(23), px(24))) };
}

// Task 61, the live AR mirror: the landmarks of one video frame, the same model run on the <video> itself.
export async function track(video) {
  return (await loadPose()).detect(video).landmarks[0] ?? null;
}

// Pure, task 61: how to draw a garment picture over a w × h frame so its own shoulder (or waist) line sits on the body's:
// { x, y, w, h, ox, oy, angle } — translate to (x, y) (the body's shoulder or hip centre), rotate by angle (that line's
// tilt), then draw the whole picture w × h with its anchor point (ox, oy, as shares of the picture) at the origin.
// null when that part of the body isn't in view (or for roles the mirror doesn't draw).
// The anchors are the demo drawings' layout (demo/make-images.js, 400 × 400: tops' shoulders 122–278 at y 90, hem ~320;
// trousers' waistband 138–262 at y 70, hem 342). Task 64: a product's own cut-out brings its own box of the same shape.
export const GARMENT_ART = {
  top: { ox: 0.5, oy: 0.225, width: 0.39, hem: 0.8 },
  outerwear: { ox: 0.5, oy: 0.225, width: 0.39, hem: 0.8 },
  bottom: { ox: 0.5, oy: 0.175, width: 0.31, hem: 0.855 },
};
export function garmentBox(lm, role, w, h, own = null) {
  const art = GARMENT_ART[role] && (own ?? GARMENT_ART[role]);
  if (!lm || !art) return null;
  const P = (i) => ({ x: lm[i].x * w, y: lm[i].y * h, v: lm[i].visibility ?? 1 });
  const mid = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
  const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  const tilt = (a, b) => { const [l, r] = a.x <= b.x ? [a, b] : [b, a]; return Math.atan2(r.y - l.y, r.x - l.x); };
  const seen = (...ps) => ps.every((p) => p.v > 0.5);
  const [s1, s2, h1, h2, a1, a2, k1, k2] = [11, 12, 23, 24, 27, 28, 25, 26].map(P);
  // to: the body's anchor; across: the garment's shoulder (waist) width on the body; down: anchor to hem on the body.
  let to, across, down, angle;
  if (role === 'bottom') {
    if (!seen(h1, h2)) return null;
    const hm = mid(h1, h2);
    const foot = seen(a1, a2) ? mid(a1, a2) : seen(k1, k2) ? { x: mid(k1, k2).x, y: hm.y + (mid(k1, k2).y - hm.y) * 2 } : null;
    if (!foot) return null;
    const leg = dist(hm, foot);
    to = { x: hm.x, y: hm.y - leg * 0.08 }; // the waistband sits above the hip joints
    across = dist(h1, h2) * 1.9;
    down = leg * 1.1;
    angle = tilt(h1, h2);
  } else {
    if (!seen(s1, s2)) return null;
    const sw = dist(s1, s2), sm = mid(s1, s2);
    const torso = seen(h1, h2) ? dist(sm, mid(h1, h2)) : sw * 1.25;
    to = { x: sm.x, y: sm.y - torso * 0.06 };
    across = sw * 1.2; // the garment's shoulder seams sit a little outside the joints
    down = torso * (role === 'outerwear' ? 1.3 : 1.15);
    angle = tilt(s1, s2);
  }
  return { x: to.x, y: to.y, w: across / art.width, h: down / (art.hem - art.oy), ox: art.ox, oy: art.oy, angle };
}

// Task 64: a product's fit box { ox, oy, width, hem }, as shares (0–1) of its cut-out picture: the centre, the shoulder
// (trousers: waist) line, that line's width around the centre, and the hem. → null when usable, else what is wrong.
// The line must lie inside the picture, above the hem, and not be a sliver (≥ 5 % wide, ≥ 10 % above the hem).
export const FIT_KEYS = ['ox', 'oy', 'width', 'hem'];
export function fitBoxProblem(b) {
  if (!b || typeof b !== 'object' || Array.isArray(b) || Object.keys(b).some((k) => !FIT_KEYS.includes(k))) return 'shape';
  if (!FIT_KEYS.every((k) => typeof b[k] === 'number' && Number.isFinite(b[k]) && b[k] >= 0 && b[k] <= 1)) return 'range';
  if (b.hem - b.oy < 0.1) return 'order'; // the shoulder (waist) line above the hem
  if (b.width < 0.05 || b.ox - b.width / 2 < 0 || b.ox + b.width / 2 > 1) return 'centre'; // the line, centred, inside the picture
  return null;
}

// Task 64: what the live mirror draws for an item: its own cut-out and box, else a demo drawing (with GARMENT_ART's box),
// else nothing (a plain photo's background would cover the body; it can still go to the AI picture).
// → { url, box, demo } or null. Adults' tops, outerwear and trousers only.
const OWN = /^\/uploads\/products\/[\w-]+\.png$/, DEMO = /^\/uploads\/products\/[\w-]+\.svg$/;
export function liveArt(p) {
  if ((p?.audience ?? 'adult') !== 'adult' || !GARMENT_ART[p?.category]) return null;
  if (OWN.test(p.mirror?.url ?? '') && !fitBoxProblem(p.mirror.box)) return { url: p.mirror.url, box: p.mirror.box, demo: false };
  return DEMO.test(p.image_url ?? '') ? { url: p.image_url, box: GARMENT_ART[p.category], demo: true } : null;
}
