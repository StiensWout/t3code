/// <reference lib="dom" />
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { runPromise, test, WEB } from "./t3.ts";

const original =
  "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAFUlEQVR4nGNgYPhPIhrVMKph2GoAAJLb/wFh5Z4RAAAAAElFTkSuQmCC";
const replacement =
  "iVBORw0KGgoAAAANSUhEUgAAACAAAAAQCAIAAAD4YuoOAAAAHklEQVR4nGP4z8BAU0Rb00ctGLVg1IJRC0YtoBICAE7E/hC4KNCvAAAAAElFTkSuQmCC";

test(
  "Refreshing workspace files updates an open PNG",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("art", { "sample.png": Buffer.from(original, "base64") });
    const thread = await t3.thread({ project, title: "Review artwork", messages: ["Start"] });
    await t3.open(thread);
    await screen.getByRole("button", "Toggle right panel").tap();
    await screen.getByRole("button", "Files F").tap();
    await screen.getByRole("treeitem", "sample.png").tap();

    const imageWidth = () =>
      browser.evaluate(
        () => document.querySelector<HTMLImageElement>('img[alt="sample.png"]')?.naturalWidth ?? 0,
      );
    await expect.poll(imageWidth).toBe(16);

    await runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const temporaryPath = path.join(project, "replacement.png");
        yield* fs.writeFile(temporaryPath, Buffer.from(replacement, "base64"));
        yield* fs.rename(temporaryPath, path.join(project, "sample.png"));
      }),
    );
    await screen.getByRole("button", "Refresh workspace files").tap();

    await app.screenshot("image-after-refresh");
    await expect.poll(imageWidth).toBe(32);
  },
);
