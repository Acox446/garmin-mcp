import {
  App,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
  type McpUiHostContext,
} from "@modelcontextprotocol/ext-apps";
import type { ChartData } from "../src/chart-types.js";
import { render } from "./render.js";

const root = document.getElementById("chart");
if (root === null) throw new Error("charts.html has no #chart element");
const chartRoot = root;

let chart: ChartData | null = null;
let drawnWidth = 0;

function draw(): void {
  drawnWidth = chartRoot.clientWidth;
  if (chart !== null) render(chartRoot, chart, drawnWidth);
}

function showMessage(text: string): void {
  const message = document.createElement("p");
  message.className = "message";
  message.setAttribute("role", "status");
  message.textContent = text;
  chartRoot.replaceChildren(message);
}

function applyContext(context: McpUiHostContext): void {
  if (context.theme) applyDocumentTheme(context.theme);
  if (context.styles?.variables) applyHostStyleVariables(context.styles.variables);
  if (context.styles?.css?.fonts) applyHostFonts(context.styles.css.fonts);
  if (context.safeAreaInsets) {
    const { top, right, bottom, left } = context.safeAreaInsets;
    document.body.style.padding = `${String(top + 12)}px ${String(right + 16)}px ${String(bottom + 16)}px ${String(left + 16)}px`;
  }
}

const app = new App({ name: "Garmin charts", version: "0.1.0" });

app.addEventListener("toolresult", (result) => {
  if (result.isError) {
    const text = result.content.find((item) => item.type === "text");
    showMessage(text?.type === "text" ? text.text : "The chart could not be loaded.");
    return;
  }
  if (result.structuredContent === undefined) {
    showMessage("The chart could not be loaded.");
    return;
  }
  chart = result.structuredContent as ChartData;
  draw();
});
app.addEventListener("toolcancelled", () => {
  showMessage("The chart was cancelled.");
});
app.addEventListener("hostcontextchanged", applyContext);

new ResizeObserver(() => {
  if (chartRoot.clientWidth !== drawnWidth) draw();
}).observe(chartRoot);

await app.connect();
const context = app.getHostContext();
if (context) applyContext(context);
