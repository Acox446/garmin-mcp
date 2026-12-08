import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

export default defineConfig({
  root: "ui",
  plugins: [viteSingleFile()],
  build: {
    outDir: "../dist/ui",
    emptyOutDir: true,
    modulePreload: { polyfill: false },
    rolldownOptions: { input: fileURLToPath(new URL("ui/charts.html", import.meta.url)) },
  },
});
