import { cameraPathDurationSec, cameraPathSchema, sampleCameraPath, type CameraPath } from "../src/camera-path";

const at = (timeSec: number, x: number) => ({ timeSec, eyeMm: { x, y: 0, z: 0 }, targetMm: { x, y: 100, z: 0 }, fovDeg: 45 });
const path = (keyframes: CameraPath["keyframes"], loop = false): CameraPath => ({ id: "p", name: "Tour", fps: 30, loop, keyframes });

test("a path with no keyframes is refused by the schema, not by a crash", () => {
  const result = cameraPathSchema.safeParse(path([]));
  expect(result.error?.issues).toMatchObject([{ code: "too_small", path: ["keyframes"] }]);
  expect(cameraPathDurationSec(path([]))).toBe(0);
});

test("one keyframe holds still", () => {
  expect(sampleCameraPath(path([at(2, 7)]), 5)).toMatchObject({ timeSec: 2, eyeMm: { x: 7 } });
});

test("the first and last segments repeat the end keyframe on an open path and wrap on a loop", () => {
  const keyframes = [at(0, 0), at(1, 100), at(2, 300)];
  expect(sampleCameraPath(path(keyframes), 0.5).eyeMm.x).toBe(37.5);
  expect(sampleCameraPath(path(keyframes, true), 0.5).eyeMm.x).toBe(18.75);
  expect(sampleCameraPath(path(keyframes), 1.5).eyeMm.x).toBe(206.25);
  expect(sampleCameraPath(path(keyframes, true), 1.5).eyeMm.x).toBe(225);
});
