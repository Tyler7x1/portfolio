let started = false;

export const loadStage = () => import("@/components/three/Stage3D");

// Start downloading the 3D code (safe to call many times)
export function preload3D() {
  if (started) return;
  started = true;
  loadStage().catch(() => {
    started = false; // let a later attempt try again
  });
}

type SlowConnection = {
  connection?: { saveData?: boolean; effectiveType?: string };
};

// Download the 3D code in the background once the browser is idle, so it is
// already there by the time anyone scrolls down and flips a chart to 3D.
// Skipped on data-saver mode and very slow connections.
export function preload3DWhenIdle() {
  const conn = (navigator as Navigator & SlowConnection).connection;
  const slow =
    conn?.saveData === true ||
    conn?.effectiveType === "slow-2g" ||
    conn?.effectiveType === "2g";
  if (slow) return () => {};

  if (typeof window.requestIdleCallback === "function") {
    const id = window.requestIdleCallback(preload3D, { timeout: 3000 });
    return () => window.cancelIdleCallback(id);
  }
  // Safari has no requestIdleCallback
  const id = window.setTimeout(preload3D, 1500);
  return () => window.clearTimeout(id);
}