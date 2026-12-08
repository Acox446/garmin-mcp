const SVG_NS = "http://www.w3.org/2000/svg";
const MARGIN = { top: 8, right: 8, bottom: 22, left: 40 };
const MIN_LABEL_SPACING_PX = 64;
const MAX_BAR_WIDTH = 24;
const BAR_GAP = 2;
const CORNER = 4;
const MIN_TICK_STEP = 1;

type Attrs = Record<string, string | number>;

export function svg<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Attrs, parent: Element): SVGElementTagNameMap[K] {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, String(value));
  parent.append(node);
  return node;
}

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  parent: Element,
  text = "",
  className = "",
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.textContent = text;
  if (className) node.className = className;
  parent.append(node);
  return node;
}

const shortDate = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", timeZone: "UTC" });
const longDate = new Intl.DateTimeFormat(undefined, { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });

export function formatDate(date: string, long = false): string {
  return (long ? longDate : shortDate).format(new Date(`${date}T00:00:00Z`));
}

export function formatRange(start: string, end: string): string {
  return `${formatDate(start)} – ${formatDate(end)}`;
}

export function formatNumber(value: number | null, unit = ""): string {
  return value === null ? "–" : `${value.toLocaleString(undefined, { maximumFractionDigits: 1 })}${unit}`;
}

export function header(root: HTMLElement, title: string, subtitle: string): void {
  el("h1", root, title);
  el("p", root, subtitle, "subtitle");
}

type Key = { label: string; mark: string };

export function legend(root: HTMLElement, keys: Key[]): void {
  const list = el("ul", root, "", "legend");
  for (const key of keys) {
    const item = el("li", list);
    el("span", item, "", `key ${key.mark}`);
    item.append(key.label);
  }
}

export function dataTable(root: HTMLElement, headings: string[], rows: string[][]): void {
  const details = el("details", root);
  el("summary", details, "Show data");
  const table = el("table", details);
  const head = el("tr", el("thead", table));
  for (const heading of headings) el("th", head, heading);
  const body = el("tbody", table);
  for (const row of rows) {
    const line = el("tr", body);
    for (const cell of row) el("td", line, cell);
  }
}

function niceStep(span: number, count: number): number {
  const raw = span / count;
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  return ([1, 2, 5].find((factor) => factor * magnitude >= raw) ?? 10) * magnitude;
}

export function niceDomain(values: number[], { includeZero = false, symmetric = false } = {}): number[] {
  let min = Math.min(...values, ...(includeZero ? [0] : []));
  let max = Math.max(...values, ...(includeZero ? [0] : []));
  if (symmetric) {
    max = Math.max(Math.abs(min), Math.abs(max));
    min = -max;
  }
  if (max === min) {
    min -= MIN_TICK_STEP;
    max += MIN_TICK_STEP;
  }
  const step = Math.max(MIN_TICK_STEP, niceStep(max - min, 4));
  const ticks: number[] = [];
  for (let tick = Math.floor(min / step) * step; tick < max + step; tick += step) ticks.push(roundToStep(tick, step));
  return ticks;
}

function roundToStep(value: number, step: number): number {
  const decimals = Math.max(0, -Math.floor(Math.log10(step)));
  return Number(value.toFixed(decimals));
}

type Panel = {
  svg: SVGSVGElement;
  x: (index: number) => number;
  y: (value: number) => number;
  band: number;
  barWidth: number;
  top: number;
  bottom: number;
};

export function panel(parent: Element, label: string, size: { width: number; height: number }, ticks: number[], dates: string[]): Panel {
  const { width, height } = size;
  const chart = svg("svg", { width, height, viewBox: `0 0 ${String(width)} ${String(height)}`, role: "img", "aria-label": label }, parent);
  const top = MARGIN.top;
  const bottom = height - MARGIN.bottom;
  const band = (width - MARGIN.left - MARGIN.right) / dates.length;
  const low = ticks[0] ?? 0;
  const high = ticks[ticks.length - 1] ?? 1;
  const y = (value: number) => bottom - ((value - low) / (high - low)) * (bottom - top);
  const x = (index: number) => MARGIN.left + band * (index + 0.5);
  for (const tick of ticks) {
    const line = { x1: MARGIN.left, x2: width - MARGIN.right, y1: y(tick), y2: y(tick) };
    svg("line", { ...line, class: tick === 0 ? "baseline" : "gridline" }, chart);
    svg("text", { x: MARGIN.left - 6, y: y(tick), "text-anchor": "end", "dominant-baseline": "middle" }, chart).textContent =
      tick.toLocaleString();
  }
  const every = Math.ceil(MIN_LABEL_SPACING_PX / band);
  dates.forEach((date, index) => {
    if ((dates.length - 1 - index) % every !== 0) return;
    svg("text", { x: x(index), y: height - 6, "text-anchor": "middle" }, chart).textContent = formatDate(date);
  });
  return { svg: chart, x, y, band, barWidth: Math.max(1, Math.min(MAX_BAR_WIDTH, band - BAR_GAP)), top, bottom };
}

export function linePath(panel: Panel, values: (number | null)[]): string {
  let path = "";
  let drawing = false;
  values.forEach((value, index) => {
    if (value === null) {
      drawing = false;
      return;
    }
    path += `${drawing ? "L" : "M"}${String(panel.x(index))},${String(panel.y(value))}`;
    drawing = true;
  });
  return path;
}

export function column(panel: Panel, index: number, from: number, to: number, { roundEnd = true, gap = 0 } = {}): string {
  const left = panel.x(index) - panel.barWidth / 2;
  const right = left + panel.barWidth;
  const end = panel.y(to);
  const direction = end < panel.y(from) ? 1 : -1;
  const base = panel.y(from) - direction * gap;
  const radius = roundEnd ? Math.min(CORNER, panel.barWidth / 2, Math.abs(base - end)) : 0;
  const shoulder = end + direction * radius;
  return [
    `M${String(left)},${String(base)}`,
    `V${String(shoulder)}`,
    `Q${String(left)},${String(end)} ${String(left + radius)},${String(end)}`,
    `H${String(right - radius)}`,
    `Q${String(right)},${String(end)} ${String(right)},${String(shoulder)}`,
    `V${String(base)}Z`,
  ].join("");
}

type TooltipRow = { mark: string; label: string; value: string };

export function hover<T>(
  plot: HTMLElement,
  panels: Panel[],
  items: T[],
  describe: (item: T) => { title: string; rows: TooltipRow[] },
): void {
  const tooltip = el("div", plot, "", "tooltip");
  tooltip.hidden = true;
  const crosshairs = panels.map((target) =>
    svg("line", { y1: target.top, y2: target.bottom, class: "crosshair", visibility: "hidden" }, target.svg),
  );
  const hide = () => {
    tooltip.hidden = true;
    for (const line of crosshairs) line.setAttribute("visibility", "hidden");
  };
  const show = (index: number) => {
    const item = items[index];
    if (item === undefined) return;
    const { title, rows } = describe(item);
    tooltip.replaceChildren();
    el("strong", tooltip, title);
    const list = el("dl", tooltip);
    for (const row of rows) {
      const term = el("dt", list);
      el("span", term, "", `key ${row.mark}`);
      term.append(row.label);
      el("dd", list, row.value);
    }
    tooltip.hidden = false;
    const x = panels[0]?.x(index) ?? 0;
    const room = plot.clientWidth - tooltip.offsetWidth;
    tooltip.style.left = `${String(Math.max(0, x + 12 > room ? x - tooltip.offsetWidth - 12 : x + 12))}px`;
    crosshairs.forEach((line, panelIndex) => {
      const position = panels[panelIndex]?.x(index) ?? 0;
      line.setAttribute("x1", String(position));
      line.setAttribute("x2", String(position));
      line.setAttribute("visibility", "visible");
    });
  };
  for (const target of panels) {
    const area = svg(
      "rect",
      { x: MARGIN.left, y: 0, width: target.band * items.length, height: target.bottom, class: "hit" },
      target.svg,
    );
    area.addEventListener("pointermove", (event) => {
      const offset = event.clientX - target.svg.getBoundingClientRect().left - MARGIN.left;
      show(Math.min(items.length - 1, Math.max(0, Math.floor(offset / target.band))));
    });
    area.addEventListener("pointerleave", hide);
  }
}
