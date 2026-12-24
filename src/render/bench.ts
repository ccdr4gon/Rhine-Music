import type { ArchiveScene } from "../scene.ts";

/**
 * Times the music scenes' renderer against the effect composer's chain it replaced, on the
 * machine and browser it runs in: `npm run bench:render` opens the page with `?bench`. The
 * demonstration's covers only; no library, player or preference is read.
 *
 * Two numbers per scene and theme. `ms`: one whole redraw, waiting for the GPU after each, so
 * no display rate caps it. `fps`: what the page's own loop reaches when every frame redraws;
 * the browser caps that one (Safari and WKWebView near 60, whatever the display).
 */
type Shelf = { phase: string; menu: string; cameraReady?: boolean; archiveReady?: boolean };
type Timing = { ms: number[]; fps: number[] };
const ROUNDS = 4;
const RENDERERS = ["classic", "new"] as const;
type Timings = Record<(typeof RENDERERS)[number], Timing>;
const SCENES = [["shelf", "back"], ["details", "open"], ["songs", "songs"]] as const;

const frames = (count: number) => new Promise<void>((done) => {
  const step = () => (count-- > 0 ? requestAnimationFrame(step) : done());
  step();
});
const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b), half = sorted.length >> 1;
  return sorted.length % 2 ? sorted[half] : (sorted[half - 1] + sorted[half]) / 2;
};
/** The page's own controls, by their action; some of them are hidden or not there just now. */
function act(data: Record<string, string>) {
  const button = document.createElement("button");
  Object.assign(button.dataset, data);
  document.body.append(button);
  button.click();
  button.remove();
}
const shelf = () => (window as unknown as { rhineMusic: { presentation: Shelf } }).rhineMusic.presentation;
async function until(ready: () => boolean, what: string) {
  const end = performance.now() + 20_000;
  while (!ready()) {
    if (performance.now() > end) throw new Error(`${what}: ${JSON.stringify(shelf())}`);
    await frames(2);
  }
}

async function framesPerSecond(scene: ArchiveScene, seconds: number) {
  const stamps: number[] = [];
  const end = performance.now() + seconds * 1000;
  while (performance.now() < end) {
    scene.redraw();
    stamps.push(await new Promise<number>((done) => requestAnimationFrame(done)));
  }
  return ((stamps.length - 1) * 1000) / (stamps[stamps.length - 1] - stamps[0]);
}

export async function benchRender(scene: ArchiveScene) {
  const report = document.createElement("pre");
  Object.assign(report.style, { position: "fixed", zIndex: "9999", left: "24px", top: "64px", margin: "0", padding: "16px 20px",
    font: "13px/1.6 ui-monospace, Menlo, Consolas, monospace", color: "#fff", background: "rgba(0,0,0,.82)", userSelect: "text", whiteSpace: "pre-wrap" });
  const say = (text: string) => { report.textContent = text; };
  const results: Record<string, Timings> = {};
  try {
    act({ action: "demo" });
    await until(() => shelf().phase === "archive" && !!shelf().archiveReady, "demo");
    document.body.append(report);
    await frames(120);
    const gl = scene.renderer.getContext(), canvas = scene.renderer.domElement;
    const debug = gl.getExtension("WEBGL_debug_renderer_info");
    const machine = {
      browser: navigator.userAgent,
      gpu: debug ? String(gl.getParameter(debug.UNMASKED_RENDERER_WEBGL)) : "",
      window: `${innerWidth}x${innerHeight} @${devicePixelRatio}`,
      canvas: `${canvas.width}x${canvas.height}`,
      quality: JSON.parse(document.querySelector<HTMLElement>("#three-scene")!.dataset.renderQuality ?? "{}") as unknown,
    };
    for (const theme of ["day", "night"]) {
      act({ theme });
      await frames(90);
      for (const [name, action] of SCENES) {
        say(`正在测量 ${theme} / ${name} …\n请保持这个窗口在最前面，不要操作。`);
        if (name !== "shelf") act({ action });
        await until(() => name === "shelf" ? shelf().phase === "archive" && !!shelf().archiveReady : shelf().phase === "detail" && !!shelf().cameraReady, name);
        await frames(150);
        const timing: Timings = (results[`${theme} ${name}`] = { classic: { ms: [], fps: [] }, new: { ms: [], fps: [] } });
        // Taking turns, so that heat and other programs weigh on both alike.
        for (let round = 0; round < ROUNDS; round++) for (const renderer of round % 2 ? [...RENDERERS].reverse() : RENDERERS) {
          scene.useClassicRender(renderer === "classic");
          await frames(4);
          scene.timeRedraws(4);
          timing[renderer].ms.push(scene.timeRedraws(16));
          timing[renderer].fps.push(await framesPerSecond(scene, 1));
        }
        scene.useClassicRender(false);
      }
      act({ action: "back" });
      await until(() => shelf().phase === "archive" && !!shelf().archiveReady, "back");
    }
    act({ theme: "day" });
    const row = (cells: string[]) => cells.map((cell, i) => (i ? cell.padStart(11) : cell.padEnd(14))).join("");
    const lines = Object.entries(results).map(([name, timing]) => {
      const [before, after] = RENDERERS.map((renderer) => median(timing[renderer].ms));
      const [was, is] = RENDERERS.map((renderer) => median(timing[renderer].fps));
      return row([name, before.toFixed(1), after.toFixed(1), `${(before / after).toFixed(1)}x`, was.toFixed(0), is.toFixed(0)]);
    });
    say([row(["", "classic ms", "new ms", "faster", "classic fps", "new fps"]), ...lines, "", machine.canvas, machine.gpu, machine.browser].join("\n"));
    await fetch("/bench", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: report.textContent, machine, results }) });
  } catch (error) {
    document.body.append(report);
    say(`测量没有完成：${(error as Error).message}`);
    void fetch("/bench", { method: "POST", body: JSON.stringify({ text: report.textContent, failed: true }) }).catch(() => {});
  }
}
