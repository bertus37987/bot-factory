/** Canvas widths offered by the toolbar. `null` means "fill the stage". */
export interface ViewportPreset {
  id: string;
  label: string;
  width: number | null;
}

export const VIEWPORTS: ViewportPreset[] = [
  { id: "fluid", label: "Fluid", width: null },
  { id: "mobile", label: "Mobile 390", width: 390 },
  { id: "tablet", label: "Tablet 834", width: 834 },
  { id: "laptop", label: "Laptop 1280", width: 1280 },
  { id: "desktop", label: "Desktop 1512", width: 1512 },
];

export function viewportById(id: string | null | undefined): ViewportPreset {
  return VIEWPORTS.find((preset) => preset.id === id) ?? VIEWPORTS[0];
}

export const ZOOM_STEPS = [0.5, 0.75, 1, 1.25, 1.5, 2] as const;

/** Steps through ZOOM_STEPS and clamps at both ends. */
export function stepZoom(current: number, delta: number): number {
  const index = ZOOM_STEPS.findIndex((step) => Math.abs(step - current) < 0.001);
  if (index === -1) return 1;
  const next = Math.min(Math.max(index + delta, 0), ZOOM_STEPS.length - 1);
  return ZOOM_STEPS[next];
}
